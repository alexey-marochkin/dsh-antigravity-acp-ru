/**
 * Host 侧现代化额度快照状态机与持久化缓存（`QuotaStore`）：
 *
 * - 支持 `mode: 'swr'` 毫秒级非阻塞读数（直接返回内存/磁盘缓存或 `loading`，后台异步执行 `agy usage --json`
 *   并通过 `onQuotaUpdated` 经 `watchEvents` 流实时推送给所有浏览器标签页），彻底消除慢子进程长时间占用
 *   HTTP `/api/antigravity/readQuota` 触发反向代理 HTTP 502；
 * - 保留默认 `mode: 'sync'` 兼容语义（供直调/脚本/单测使用），同步刷新同样落盘并广播；
 * - 磁盘快照原子持久化到 `<cacheDir>/quota-snapshots.json`，Host 重启后零冷启白屏；
 * - 严格按 `(accountId, revision)` 隔离单飞任务，账号重登/删除/插件卸载时立刻中止在途子进程并丢弃陈旧结果。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AccountsManager } from '../accounts/manager.js'
import { errorMessage, isRecord } from '../core/guards.js'
import { type CliRun, fetchAgyUsage, QUOTA_CACHE_MS } from '../runtime/agy-cli.js'
import { redactSensitiveText } from '../runtime/redact.js'
import {
  parseQuotaSnapshot,
  parseReadQuotaRequest,
  type QuotaSnapshot,
  type ReadQuotaRequest,
} from '../shared/rpc-contract.js'
import { writeAtomicJson } from '../storage/atomic-fs.js'

const QUOTA_CACHE_FILE = 'quota-snapshots.json'
const QUOTA_CACHE_SCHEMA_VERSION = 1
/** 磁盘持久化快照最长保留 7 天，避免过老数据误导展示。 */
const MAX_DISK_SNAPSHOT_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** 非强制刷新遇到错误后的最短重试冷却（防止高频抖动雪崩拉起子进程）。 */
const ERROR_RETRY_COOLDOWN_MS = 15_000

interface ResolvedAccountRef {
  readonly id: string
  readonly home: string
  readonly revision: number
  readonly authKind?: 'oauth' | 'gateway'
}

interface QuotaCacheEntry {
  revision?: number
  quota?: QuotaSnapshot
  quotaAt?: number
  lastErrorAt?: number
  hydratedFromDisk?: boolean
  inflight?: Promise<QuotaSnapshot>
  inflightForced?: boolean
  inflightRevision?: number
  inflightAbort?: AbortController
}

interface PersistedQuotaEntry {
  readonly savedAt: number
  readonly snapshot: QuotaSnapshot
}

interface PersistedQuotaFile {
  readonly version: number
  readonly entries: Record<string, PersistedQuotaEntry>
}

export interface QuotaStoreOptions {
  readonly accounts: Pick<AccountsManager, 'active' | 'resolve'>
  readonly resolveCli?: () => { run: CliRun; cliPath: string } | undefined
  readonly readPlanName?: (accountId: string) => string | undefined
  readonly cacheDir?: string
  readonly onQuotaUpdated?: (accountId: string, snapshot: QuotaSnapshot) => void
  readonly now?: () => number
  readonly log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

function cliMissingSnapshot(updatedAt: string): QuotaSnapshot {
  return {
    status: 'error',
    updatedAt,
    groups: [],
    error: {
      code: 'cli-missing',
      message: '未找到官方 agy CLI：请先安装 agy CLI 或在「连接与高级」中配置 agyCliPath',
      messageKey: 'rpc.quota.cliMissing',
    },
  }
}

function accountMissingSnapshot(updatedAt: string, requestedModel?: string): QuotaSnapshot {
  return {
    status: 'error',
    updatedAt,
    groups: [],
    ...(requestedModel ? { requestedModel } : {}),
    stale: false,
    refreshing: false,
    error: {
      code: 'account-missing',
      message: '尚未登录 Antigravity 账号：请前往设置 → 账号页添加并登录账号',
      messageKey: 'rpc.quota.accountMissing',
    },
  }
}

function gatewayUnsupportedSnapshot(updatedAt: string, accountId: string, requestedModel?: string): QuotaSnapshot {
  return {
    status: 'error',
    updatedAt,
    accountId,
    groups: [],
    ...(requestedModel ? { requestedModel } : {}),
    stale: false,
    refreshing: false,
    error: {
      code: 'gateway-unsupported',
      message: 'Enterprise LLM Gateway 账号不支持官方额度查询（额度由网关侧管理）',
      messageKey: 'rpc.quota.gatewayUnsupported',
    },
  }
}

export class QuotaStore {
  readonly #options: QuotaStoreOptions
  readonly #entries = new Map<string, QuotaCacheEntry>()
  readonly #disposeController = new AbortController()
  readonly #cacheFilePath: string | undefined
  readonly #now: () => number
  #persistChain: Promise<void> = Promise.resolve()

  constructor(options: QuotaStoreOptions) {
    this.#options = options
    this.#now = options.now ?? (() => Date.now())
    this.#cacheFilePath = options.cacheDir ? join(options.cacheDir, QUOTA_CACHE_FILE) : undefined
    this.#loadFromDisk()
  }

  /** 读取指定或当前活跃账号额度（`mode: 'swr'` 毫秒级非阻塞返回 + 后台刷新推送；默认 `'sync'`）。 */
  async read(request?: ReadQuotaRequest): Promise<QuotaSnapshot> {
    const parsed = parseReadQuotaRequest(request)
    if (parsed?.mode === 'swr') {
      return this.#readSwr(parsed)
    }
    return this.#readSync(parsed, 0)
  }

  /** 清理指定账号（或全部）缓存并中止其在途后台刷新，防止重登/删除后回写旧快照。 */
  invalidate(accountId?: string): void {
    if (accountId === undefined) {
      for (const entry of this.#entries.values()) {
        entry.inflightAbort?.abort()
      }
      this.#entries.clear()
      this.#schedulePersist()
      return
    }
    const existing = this.#entries.get(accountId)
    if (existing) {
      existing.inflightAbort?.abort()
      this.#entries.delete(accountId)
      this.#schedulePersist()
    }
  }

  /** 卸载清理：立即中止所有在途 `agy usage --json` 子进程。 */
  dispose(): void {
    this.#disposeController.abort()
    for (const entry of this.#entries.values()) {
      entry.inflightAbort?.abort()
    }
  }

  /* ── 非阻塞 SWR 读数（Web UI 现代化主路径） ─────────────────────── */

  #readSwr(parsed: ReadQuotaRequest): QuotaSnapshot {
    const now = this.#now()
    const account = this.#resolveAccount(parsed.accountId)
    if (!account) {
      return accountMissingSnapshot(new Date(now).toISOString(), parsed.model)
    }
    if (account.authKind === 'gateway') {
      return gatewayUnsupportedSnapshot(new Date(now).toISOString(), account.id, parsed.model)
    }
    const cli = this.#options.resolveCli?.()
    if (!cli) {
      return this.#decorate(cliMissingSnapshot(new Date(now).toISOString()), account.id, parsed.model, {
        stale: false,
        refreshing: false,
      })
    }

    const force = parsed.force === true
    const entry = this.#entryFor(account.id)
    const sameRevision = entry.revision === undefined || entry.revision === account.revision
    const cached = sameRevision ? entry.quota : undefined
    const hasOkCache = cached?.status === 'ok'
    const isFreshOk =
      hasOkCache && !entry.hydratedFromDisk && entry.quotaAt !== undefined && now - entry.quotaAt < QUOTA_CACHE_MS

    if (!force && isFreshOk) {
      return this.#decorate(cached!, account.id, parsed.model, {
        stale: false,
        refreshing: entry.inflight !== undefined,
      })
    }

    const inErrorCooldown =
      !force &&
      cached?.status === 'error' &&
      entry.lastErrorAt !== undefined &&
      now - entry.lastErrorAt < ERROR_RETRY_COOLDOWN_MS &&
      entry.inflight === undefined

    if (inErrorCooldown) {
      return this.#decorate(cached!, account.id, parsed.model, {
        stale: false,
        refreshing: false,
      })
    }

    // 后台异步启动/复用单飞刷新，绝不阻塞当前 HTTP 请求。
    void this.#startBackgroundRefresh(account, entry, force, 0)

    if (hasOkCache) {
      return this.#decorate(cached!, account.id, parsed.model, {
        stale: true,
        refreshing: true,
      })
    }

    if (cached && cached.status === 'error' && cached.groups.length > 0) {
      return this.#decorate(cached, account.id, parsed.model, {
        stale: true,
        refreshing: true,
      })
    }

    return this.#decorate(
      {
        status: 'loading',
        updatedAt: new Date(now).toISOString(),
        groups: [],
      },
      account.id,
      parsed.model,
      { refreshing: true },
    )
  }

  /* ── 兼容同步读数（供直调 / 脚本 / 单测使用） ────────────────────── */

  async #readSync(parsed: ReadQuotaRequest | undefined, depth: number): Promise<QuotaSnapshot> {
    const requestedId = parsed?.accountId
    const account = this.#resolveAccount(requestedId)
    if (!account) {
      return accountMissingSnapshot(new Date(this.#now()).toISOString(), parsed?.model)
    }
    if (account.authKind === 'gateway') {
      return gatewayUnsupportedSnapshot(new Date(this.#now()).toISOString(), account.id, parsed?.model)
    }
    const force = parsed?.force === true
    const entry = this.#entryFor(account.id)

    while (entry.inflight) {
      const existing = entry.inflight
      if ((!force || entry.inflightForced) && entry.inflightRevision === account.revision) {
        const result = await existing
        return this.#finalizeSync(result, parsed, account, entry, depth)
      }
      const previous = await existing.catch(() => undefined)
      if (previous && (this.#disposeController.signal.aborted || this.#entries.get(account.id) !== entry)) {
        return this.#finalizeSync(previous, parsed, account, entry, depth)
      }
    }

    const result = await this.#runSingleFlight(account, entry, force, { broadcast: true })
    return this.#finalizeSync(result, parsed, account, entry, depth)
  }

  /** Даже если CLI завершился успешно после сброса кэша, выгрузки или смены ревизии,
   * запоздавший ответ не должен разрешать автоматическое переключение. */
  async #finalizeSync(
    result: QuotaSnapshot,
    request: ReadQuotaRequest | undefined,
    account: ResolvedAccountRef,
    entry: QuotaCacheEntry,
    depth: number,
  ): Promise<QuotaSnapshot> {
    const current = this.#resolveAccount(request?.accountId)
    if (!current) return accountMissingSnapshot(new Date(this.#now()).toISOString(), request?.model)
    const changed =
      current.id !== account.id || current.revision !== account.revision || current.authKind !== account.authKind
    const disposed = this.#disposeController.signal.aborted
    if (!disposed && changed && depth < 2) {
      return this.#readSync(request, depth + 1)
    }
    const stale = disposed || changed || this.#entries.get(account.id) !== entry
    return this.#decorate(result, account.id, request?.model, { stale, refreshing: false })
  }

  /* ── 后台单飞执行引擎 ────────────────────────────────────────────── */

  async #startBackgroundRefresh(
    account: ResolvedAccountRef,
    entry: QuotaCacheEntry,
    force: boolean,
    depth: number,
  ): Promise<void> {
    if (this.#disposeController.signal.aborted) return
    if (entry.inflight) {
      if ((!force || entry.inflightForced) && entry.inflightRevision === account.revision) {
        return
      }
      if (entry.inflightRevision !== account.revision) {
        entry.inflightAbort?.abort()
      }
      await entry.inflight.catch(() => undefined)
      if (this.#disposeController.signal.aborted) return
    }

    const latest = this.#options.accounts.resolve(account.id)
    if (!latest || latest.authKind === 'gateway') return
    const target: ResolvedAccountRef = {
      id: latest.id,
      home: latest.home,
      revision: latest.revision,
    }
    const targetEntry = this.#entryFor(target.id)
    await this.#runSingleFlight(target, targetEntry, force, { broadcast: true, backgroundDepth: depth })
  }

  async #runSingleFlight(
    account: ResolvedAccountRef,
    entry: QuotaCacheEntry,
    force: boolean,
    opts: { readonly broadcast: boolean; readonly backgroundDepth?: number },
  ): Promise<QuotaSnapshot> {
    const abort = new AbortController()
    const run = this.#fetchQuotaForAccount(account, entry, force, abort.signal).finally(() => {
      if (entry.inflight === run) {
        entry.inflight = undefined
        entry.inflightForced = false
        entry.inflightRevision = undefined
        entry.inflightAbort = undefined
      }
    })
    entry.inflight = run
    entry.inflightForced = force
    entry.inflightRevision = account.revision
    entry.inflightAbort = abort

    const result = await run
    if (this.#disposeController.signal.aborted || abort.signal.aborted) {
      return result
    }

    const current = this.#options.accounts.resolve(account.id)
    if (!current) return result
    if (current.revision !== account.revision) {
      const depth = opts.backgroundDepth ?? 0
      if (opts.backgroundDepth !== undefined && depth < 2) {
        void this.#startBackgroundRefresh(
          { id: current.id, home: current.home, revision: current.revision },
          this.#entryFor(current.id),
          true,
          depth + 1,
        )
      }
      return result
    }

    if (opts.broadcast) {
      const decorated = this.#decorate(result, account.id, undefined, { stale: false, refreshing: false })
      this.#options.onQuotaUpdated?.(account.id, decorated)
    }
    return result
  }

  async #fetchQuotaForAccount(
    account: ResolvedAccountRef,
    entry: QuotaCacheEntry,
    force: boolean,
    abortSignal: AbortSignal,
  ): Promise<QuotaSnapshot> {
    const cli = this.#options.resolveCli?.()
    this.#options.log?.info(
      `antigravity-acp: 额度取数（账号=${account.id}，force=${force}，cli=${cli ? 'ready' : 'missing'}）`,
    )
    const now = this.#now()
    try {
      if (!cli) {
        return cliMissingSnapshot(new Date(now).toISOString())
      }
      const sameRevision = entry.revision === account.revision
      const quotaCached =
        !force &&
        sameRevision &&
        !entry.hydratedFromDisk &&
        entry.quota !== undefined &&
        entry.quotaAt !== undefined &&
        now - entry.quotaAt < QUOTA_CACHE_MS &&
        entry.quota.status === 'ok'

      if (quotaCached) return entry.quota!

      const signal = AbortSignal.any([this.#disposeController.signal, abortSignal])
      const freshQuota = await fetchAgyUsage(cli.run, cli.cliPath, account.home, signal)

      if (signal.aborted) return freshQuota

      // 仅在仍属有效条目且未发生更晚的账号重登/清理时提交结果。
      if (
        this.#entries.get(account.id) === entry &&
        (entry.revision === undefined || account.revision >= entry.revision)
      ) {
        entry.revision = account.revision
        if (freshQuota.status === 'ok') {
          entry.quota = freshQuota
          entry.quotaAt = this.#now()
          entry.hydratedFromDisk = false
          delete entry.lastErrorAt
          this.#schedulePersist()
        } else {
          entry.lastErrorAt = this.#now()
          if (!sameRevision || !entry.quota || entry.quota.status !== 'ok') {
            entry.quota = freshQuota
            entry.hydratedFromDisk = false
            delete entry.quotaAt
          }
        }
      }

      return freshQuota
    } catch (error) {
      const message = redactSensitiveText(errorMessage(error))
      this.#options.log?.warn(`antigravity-acp: 额度取数失败（账号=${account.id}）：${message}`)
      if (this.#entries.get(account.id) === entry) {
        entry.lastErrorAt = this.#now()
      }
      return {
        status: 'error',
        updatedAt: new Date(this.#now()).toISOString(),
        groups: [],
        error: { code: 'request-failed', message },
      }
    }
  }

  /* ── 辅助与磁盘快照持久化 ────────────────────────────────────────── */

  #resolveAccount(id?: string): ResolvedAccountRef | undefined {
    if (id !== undefined) {
      const found = this.#options.accounts.resolve(id)
      if (!found) throw new Error('账号不存在或已删除')
      return { id: found.id, home: found.home, revision: found.revision, authKind: found.authKind }
    }
    const found = this.#options.accounts.active()
    if (!found) return undefined
    return { id: found.id, home: found.home, revision: found.revision, authKind: found.authKind }
  }

  #entryFor(key: string): QuotaCacheEntry {
    let entry = this.#entries.get(key)
    if (!entry) {
      entry = {}
      this.#entries.set(key, entry)
    }
    return entry
  }

  #decorate(
    snapshot: QuotaSnapshot,
    accountId: string,
    requestedModel: string | undefined,
    flags: { stale?: boolean; refreshing?: boolean },
  ): QuotaSnapshot {
    const plan = snapshot.status === 'ok' && !snapshot.plan ? this.#options.readPlanName?.(accountId) : undefined
    const next: QuotaSnapshot = {
      ...snapshot,
      accountId,
      ...(plan ? { plan } : {}),
      ...(requestedModel ? { requestedModel } : {}),
      ...(flags.stale !== undefined ? { stale: flags.stale } : {}),
      ...(flags.refreshing !== undefined ? { refreshing: flags.refreshing } : {}),
    }
    return next
  }

  #loadFromDisk(): void {
    if (!this.#cacheFilePath) return
    try {
      const raw = readFileSync(this.#cacheFilePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed) || parsed.version !== QUOTA_CACHE_SCHEMA_VERSION || !isRecord(parsed.entries)) return
      const now = this.#now()
      for (const [accountId, item] of Object.entries(parsed.entries)) {
        if (!isRecord(item) || typeof item.savedAt !== 'number' || !Number.isFinite(item.savedAt)) continue
        if (now - item.savedAt > MAX_DISK_SNAPSHOT_AGE_MS) continue
        try {
          const snapshot = parseQuotaSnapshot(item.snapshot)
          if (snapshot.status !== 'ok') continue
          const resolved = this.#options.accounts.resolve(accountId)
          if (!resolved) continue
          this.#entries.set(accountId, {
            revision: resolved.revision,
            quota: snapshot,
            quotaAt: item.savedAt,
            hydratedFromDisk: true,
          })
        } catch {
          // 跳过畸形单条快照
        }
      }
    } catch {
      // 首次启动无缓存文件或文件损坏时静默忽略
    }
  }

  #schedulePersist(): void {
    if (!this.#cacheFilePath || this.#disposeController.signal.aborted) return
    const filePath = this.#cacheFilePath
    const entries: Record<string, PersistedQuotaEntry> = {}
    for (const [accountId, entry] of this.#entries) {
      if (entry.quota?.status === 'ok' && entry.quotaAt !== undefined) {
        const { stale: _s, refreshing: _r, requestedModel: _m, ...clean } = entry.quota
        entries[accountId] = { savedAt: entry.quotaAt, snapshot: clean }
      }
    }
    const payload: PersistedQuotaFile = { version: QUOTA_CACHE_SCHEMA_VERSION, entries }
    this.#persistChain = this.#persistChain
      .then(() => writeAtomicJson(filePath, payload, { fsync: false }))
      .catch((error) => {
        this.#options.log?.warn('antigravity-acp: 持久化额度缓存失败', error)
      })
  }
}
