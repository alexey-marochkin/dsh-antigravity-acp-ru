/** Источник квоты фиксируется выбором пользователя. SWR сразу отдаёт кэш и обновляет его
 * в фоне; синхронное чтение используется в том числе для проверки перед автосменой аккаунта. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AccountsManager } from '../accounts/manager.js'
import { isValidAccountId } from '../accounts/store.js'
import type { ResolvedAccount } from '../accounts/types.js'
import { withAbort } from '../core/abort.js'
import { errorMessage, isRecord } from '../core/guards.js'
import { type CliRun, fetchAgyUsage, QUOTA_CACHE_MS } from '../runtime/agy-cli.js'
import { redactSensitiveText } from '../runtime/redact.js'
import {
  type ModelQuotaMode,
  parseQuotaSnapshot,
  parseReadQuotaRequest,
  type QuotaSnapshot,
  quotaAccessLost,
  type ReadQuotaRequest,
} from '../shared/rpc-contract.js'
import { writeAtomicJson } from '../storage/atomic-fs.js'

const QUOTA_CACHE_FILE = 'quota-snapshots.json'
const QUOTA_CACHE_SCHEMA_VERSION = 2
/** В режиме HTTP Code Assist (ACP) используем короткий TTL 30 с для оперативного обновления плашки. */
export const ACP_QUOTA_CACHE_MS = 30_000
const POST_TURN_DEBOUNCE_ACP_MS = 1_500
const POST_TURN_MIN_INTERVAL_CLI_MS = 15_000
/** 磁盘持久化快照最长保留 7 天，避免过老数据误导展示。 */
const MAX_DISK_SNAPSHOT_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** 非强制刷新遇到错误后的最短重试冷却（防止高频抖动雪崩拉起子进程）。 */
const ERROR_RETRY_COOLDOWN_MS = 15_000

interface ResolvedAccountRef {
  readonly id: string
  readonly home: string
  readonly quotaProfile?: ResolvedAccount['quotaProfile']
  readonly revision: number
  readonly authKind?: 'oauth' | 'gateway'
}

/** Не переносим запрос с предыдущего профиля на изменившийся каталог или тип авторизации. */
function sameAccount(current: ResolvedAccountRef | undefined, previous: ResolvedAccountRef): boolean {
  return (
    current?.id === previous.id &&
    current.revision === previous.revision &&
    current.home === previous.home &&
    current.quotaProfile?.root === previous.quotaProfile?.root &&
    current.quotaProfile?.email === previous.quotaProfile?.email &&
    current.authKind === previous.authKind
  )
}

interface QuotaCacheEntry {
  readonly account: ResolvedAccountRef
  quota?: QuotaSnapshot
  quotaAt?: number
  lastError?: QuotaSnapshot
  lastErrorAt?: number
  hydratedFromDisk?: boolean
  inflight?: Promise<QuotaSnapshot>
  inflightForced?: boolean
  inflightAbort?: AbortController
}

interface PersistedQuotaEntry {
  readonly savedAt: number
  readonly snapshot: QuotaSnapshot
}

interface PersistedQuotaFile {
  readonly version: number
  readonly modelQuotaMode: ModelQuotaMode
  readonly entries: Record<string, PersistedQuotaEntry>
}

type QuotaLoader = (
  home: string,
  signal: AbortSignal,
  profile?: ResolvedAccount['quotaProfile'],
) => Promise<QuotaSnapshot>

export interface QuotaStoreOptions {
  readonly accounts: Pick<AccountsManager, 'active' | 'resolve'>
  readonly modelQuotaMode?: ModelQuotaMode
  readonly loadHttpQuota?: QuotaLoader
  readonly resolveCli?: () => { run: CliRun; cliPath: string } | undefined
  readonly readPlanName?: (accountId: string) => string | undefined
  readonly cacheDir?: string
  readonly onQuotaUpdated?: (accountId: string, snapshot: QuotaSnapshot) => void
  readonly now?: () => number
  readonly log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

/** Не переносим текст или показатели из отменённого запроса в новый режим. */
function failedSnapshot(now: number, message: string): QuotaSnapshot {
  return {
    status: 'error',
    updatedAt: new Date(now).toISOString(),
    groups: [],
    error: { code: 'request-failed', message },
  }
}

/** Только для отображения: не выдаём предыдущие показатели за успешный ответ источника. */
function withPreviousQuota(failure: QuotaSnapshot, previous?: QuotaSnapshot): QuotaSnapshot {
  if (!previous?.groups.length || quotaAccessLost(failure)) return failure
  return { ...failure, groups: previous.groups, ...(previous.plan ? { plan: previous.plan } : {}), stale: true }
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
  readonly #refreshTimers = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #cacheFilePath: string | undefined
  readonly #now: () => number
  #modelQuotaMode: ModelQuotaMode
  #modeGeneration = 0
  #persistChain: Promise<void> = Promise.resolve()

  constructor(options: QuotaStoreOptions) {
    this.#options = options
    this.#modelQuotaMode = options.modelQuotaMode ?? 'cli'
    this.#now = options.now ?? (() => Date.now())
    this.#cacheFilePath = options.cacheDir ? join(options.cacheDir, QUOTA_CACHE_FILE) : undefined
    this.#loadFromDisk()
  }

  get modelQuotaMode(): ModelQuotaMode {
    return this.#modelQuotaMode
  }

  /** Смена источника отменяет чтения и сбрасывает кэш всех аккаунтов, в том числе на диске. */
  setModelQuotaMode(mode: ModelQuotaMode): void {
    if (mode === this.#modelQuotaMode || this.#disposeController.signal.aborted) return
    this.#modelQuotaMode = mode
    this.#modeGeneration++
    this.invalidate()
  }

  /** Проверяем поколение и при возврате из кэша: за время ожидания режим мог смениться дважды. */
  async read(request?: ReadQuotaRequest): Promise<QuotaSnapshot> {
    const parsed = parseReadQuotaRequest(request)
    const generation = this.#modeGeneration
    if (!this.#disposeController.signal.aborted) {
      const result = await (parsed?.mode === 'swr' ? this.#readSwr(parsed) : this.#readSync(parsed, 0))
      if (generation === this.#modeGeneration && !this.#disposeController.signal.aborted) return result
    }
    return { ...failedSnapshot(this.#now(), 'Чтение квоты отменено.'), stale: true, refreshing: false }
  }

  #cacheTtlMs(): number {
    return this.#modelQuotaMode === 'acp' ? ACP_QUOTA_CACHE_MS : QUOTA_CACHE_MS
  }

  /**
   * Запускает отложенное фоновое обновление квоты после завершения шага/хода модели (с защитой от спама).
   * Результат рассылается подписчикам через `onQuotaUpdated` → `watchEvents`.
   */
  scheduleRefresh(accountId?: string, delayMs?: number): void {
    if (this.#disposeController.signal.aborted) return
    const account = this.#resolveAccount(accountId, false)
    if (!account || account.authKind === 'gateway') return
    const prev = this.#refreshTimers.get(account.id)
    if (prev !== undefined) clearTimeout(prev)

    const entry = this.#entries.get(account.id)
    let waitMs = delayMs ?? POST_TURN_DEBOUNCE_ACP_MS
    if (this.#modelQuotaMode === 'cli' && entry?.quotaAt !== undefined) {
      const elapsed = this.#now() - entry.quotaAt
      waitMs = Math.max(waitMs, POST_TURN_MIN_INTERVAL_CLI_MS - elapsed)
    }

    const timer = setTimeout(
      () => {
        this.#refreshTimers.delete(account.id)
        if (this.#disposeController.signal.aborted) return
        void this.read({ accountId: account.id, force: true, mode: 'swr' }).catch(() => undefined)
      },
      Math.max(0, waitMs),
    )
    timer.unref?.()
    this.#refreshTimers.set(account.id, timer)
  }

  /** Сначала отвязываем кэш: обработчики отмены могут синхронно инициировать новое чтение. */
  invalidate(accountId?: string): void {
    if (accountId === undefined) {
      for (const timer of this.#refreshTimers.values()) clearTimeout(timer)
      this.#refreshTimers.clear()
      const entries = [...this.#entries.values()]
      this.#entries.clear()
      for (const entry of entries) entry.inflightAbort?.abort()
      this.#schedulePersist()
      return
    }
    const timer = this.#refreshTimers.get(accountId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.#refreshTimers.delete(accountId)
    }
    const existing = this.#entries.get(accountId)
    if (existing) {
      this.#entries.delete(accountId)
      existing.inflightAbort?.abort()
      this.#schedulePersist()
    }
  }

  /** Останавливаем и HTTP-запросы, и чтения через дочерний процесс CLI. */
  dispose(): void {
    this.#disposeController.abort()
    for (const timer of this.#refreshTimers.values()) clearTimeout(timer)
    this.#refreshTimers.clear()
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
    const force = parsed.force === true
    const entry = this.#entryFor(account)
    const cached = entry.lastError ?? entry.quota
    const source = this.#resolveSource()
    if (typeof source !== 'function') {
      const failure = withPreviousQuota(source, entry.quota)
      return this.#decorate(failure, account.id, parsed.model, { stale: !!failure.stale, refreshing: false })
    }
    const hasOkCache = cached?.status === 'ok'
    const isFreshOk =
      hasOkCache && !entry.hydratedFromDisk && entry.quotaAt !== undefined && now - entry.quotaAt < this.#cacheTtlMs()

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
        stale: !!cached?.stale,
        refreshing: false,
      })
    }

    // 后台异步启动/复用单飞刷新，绝不阻塞当前 HTTP 请求。
    void this.#startBackgroundRefresh(entry, force, 0, source)

    if (cached && (hasOkCache || cached.groups.length > 0)) {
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
    const entry = this.#entryFor(account)
    const generation = this.#modeGeneration
    let result: QuotaSnapshot | undefined

    while (entry.inflight) {
      const reuse = !force || entry.inflightForced
      const previous = await entry.inflight
      if (this.#disposeController.signal.aborted || generation !== this.#modeGeneration) return previous
      if (
        reuse ||
        this.#entries.get(account.id) !== entry ||
        !sameAccount(this.#resolveAccount(requestedId), account)
      ) {
        result = previous
        break
      }
    }

    result ??= await this.#runSingleFlight(entry, force, this.#resolveSource())
    if (generation !== this.#modeGeneration) return result
    return this.#finalizeSync(result, parsed, account, entry, depth)
  }

  /** Даже если запрос завершился успешно после сброса кэша, выгрузки или смены ревизии,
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
    if (current.authKind === 'gateway') {
      return gatewayUnsupportedSnapshot(new Date(this.#now()).toISOString(), current.id, request?.model)
    }
    const changed = !sameAccount(current, account)
    const disposed = this.#disposeController.signal.aborted
    if (!disposed && changed && depth < 2) {
      return this.#readSync(request, depth + 1)
    }
    const stale = disposed || changed || this.#entries.get(account.id) !== entry
    return this.#decorate(result, account.id, request?.model, { stale, refreshing: false })
  }

  /* ── 后台单飞执行引擎 ────────────────────────────────────────────── */

  async #startBackgroundRefresh(
    entry: QuotaCacheEntry,
    force: boolean,
    depth: number,
    source: QuotaLoader,
  ): Promise<void> {
    if (this.#disposeController.signal.aborted) return
    const { account } = entry
    while (entry.inflight) {
      if (!force || entry.inflightForced) return
      await entry.inflight.catch(() => undefined)
      if (this.#disposeController.signal.aborted || this.#entries.get(account.id) !== entry) return
    }

    const latest = this.#resolveAccount(account.id, false)
    if (!latest || latest.authKind === 'gateway' || this.#entries.get(account.id) !== entry) return
    await this.#runSingleFlight(this.#entryFor(latest), force, source, depth)
  }

  /** Выбираем только один источник. Отсутствие клиента не разрешает обращение к другому. */
  #resolveSource(): QuotaLoader | QuotaSnapshot {
    if (this.#modelQuotaMode === 'acp') {
      return this.#options.loadHttpQuota ?? failedSnapshot(this.#now(), 'HTTP-клиент квот не настроен.')
    }
    const cli = this.#options.resolveCli?.()
    if (!cli) return cliMissingSnapshot(new Date(this.#now()).toISOString())
    return (home, signal) => fetchAgyUsage(cli.run, cli.cliPath, home, signal)
  }

  /** Одно чтение на ревизию. Результат попадает в кэш и события только после проверки владельца. */
  async #runSingleFlight(
    entry: QuotaCacheEntry,
    force: boolean,
    source: QuotaLoader | QuotaSnapshot,
    backgroundDepth?: number,
  ): Promise<QuotaSnapshot> {
    const { account } = entry
    const cached =
      !force &&
      !entry.lastError &&
      !entry.hydratedFromDisk &&
      entry.quotaAt !== undefined &&
      this.#now() - entry.quotaAt < this.#cacheTtlMs()
        ? entry.quota
        : undefined
    const abort = new AbortController()
    entry.inflightAbort = abort
    const pending =
      typeof source !== 'function'
        ? Promise.resolve(source)
        : cached
          ? Promise.resolve(cached)
          : this.#fetchQuotaForAccount(account, source, abort.signal)
    const run = pending.finally(() => {
      if (entry.inflight === run) {
        entry.inflight = undefined
        entry.inflightForced = false
        entry.inflightAbort = undefined
      }
    })
    entry.inflight = run
    entry.inflightForced = force

    const result = await run
    if (this.#disposeController.signal.aborted || abort.signal.aborted || this.#entries.get(account.id) !== entry) {
      return result
    }

    const current = this.#resolveAccount(account.id, false)
    if (!current || current.authKind === 'gateway' || this.#entries.get(account.id) !== entry) return result
    if (!sameAccount(current, account)) {
      if (backgroundDepth !== undefined && backgroundDepth < 2 && typeof source === 'function') {
        void this.#startBackgroundRefresh(this.#entryFor(current), true, backgroundDepth + 1, source)
      }
      return result
    }

    if (result.status === 'ok' && !cached) {
      entry.quota = result
      entry.quotaAt = this.#now()
      entry.hydratedFromDisk = false
      delete entry.lastError
      delete entry.lastErrorAt
      this.#schedulePersist()
    } else if (result.status === 'error') {
      if (quotaAccessLost(result) && entry.quota) {
        delete entry.quota
        delete entry.quotaAt
        delete entry.hydratedFromDisk
        this.#schedulePersist()
      }
      entry.lastErrorAt = this.#now()
      entry.lastError = withPreviousQuota(result, entry.quota)
    }

    const visible = entry.lastError ?? result
    const decorated = this.#decorate(visible, account.id, undefined, { stale: !!visible.stale, refreshing: false })
    this.#options.onQuotaUpdated?.(account.id, decorated)
    // Синхронный опрос перед автосменой не должен получать устаревшие группы из представления SWR.
    return result
  }

  /** Прерываем ожидание даже тогда, когда источник проигнорировал AbortSignal. */
  async #fetchQuotaForAccount(
    account: ResolvedAccountRef,
    source: QuotaLoader,
    abortSignal: AbortSignal,
  ): Promise<QuotaSnapshot> {
    const signal = AbortSignal.any([this.#disposeController.signal, abortSignal])
    try {
      signal.throwIfAborted()
      return await withAbort(source(account.home, signal, account.quotaProfile), signal, 'Чтение квоты отменено.')
    } catch (error) {
      if (signal.aborted) return failedSnapshot(this.#now(), 'Чтение квоты отменено.')
      const message = redactSensitiveText(errorMessage(error))
      this.#options.log?.warn(`antigravity-acp: 额度取数失败（账号=${account.id}）：${message}`)
      return failedSnapshot(this.#now(), message)
    }
  }

  /* ── 辅助与磁盘快照持久化 ────────────────────────────────────────── */

  /** Менеджер проверяет изолированный вход и возвращает его рабочий HOME. Признаки шлюза
   * приоритетнее старой метки OAuth. Удалённая карточка при фоновом чтении просто пропускается. */
  #resolveAccount(id?: string, required = id !== undefined): ResolvedAccountRef | undefined {
    const found = id === undefined ? this.#options.accounts.active() : this.#options.accounts.resolve(id)
    if (
      !found?.home?.trim() ||
      !isValidAccountId(found.id) ||
      (id !== undefined && found.id !== id) ||
      ('system' in found && found.system)
    ) {
      if (required) throw new Error('账号不存在或已删除')
      return undefined
    }
    const authKind = found.gatewayDigest || found.gatewayHost ? 'gateway' : found.authKind
    const quotaProfile = this.#modelQuotaMode === 'acp' ? found.quotaProfile : undefined
    return { id: found.id, home: found.home, revision: found.revision, authKind, quotaProfile }
  }

  /** Смена рабочего HOME изолированной карточки тоже меняет владельца данных и активного чтения. */
  #entryFor(account: ResolvedAccountRef): QuotaCacheEntry {
    const current = this.#entries.get(account.id)
    if (current && sameAccount(current.account, account)) return current
    const entry = { account }
    this.#entries.set(account.id, entry)
    if (current) {
      current.inflightAbort?.abort()
      this.#schedulePersist()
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
      if (
        !isRecord(parsed) ||
        parsed.version !== QUOTA_CACHE_SCHEMA_VERSION ||
        parsed.modelQuotaMode !== this.#modelQuotaMode ||
        !isRecord(parsed.entries)
      )
        return
      const now = this.#now()
      for (const [accountId, item] of Object.entries(parsed.entries)) {
        if (!isRecord(item) || typeof item.savedAt !== 'number' || !Number.isFinite(item.savedAt)) continue
        if (now - item.savedAt > MAX_DISK_SNAPSHOT_AGE_MS) continue
        try {
          const snapshot = parseQuotaSnapshot(item.snapshot)
          if (snapshot.status !== 'ok' || snapshot.error || (snapshot.accountId && snapshot.accountId !== accountId))
            continue
          const resolved = this.#resolveAccount(accountId, false)
          if (!resolved || resolved.authKind === 'gateway') continue
          this.#entries.set(accountId, {
            account: resolved,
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
    const payload: PersistedQuotaFile = {
      version: QUOTA_CACHE_SCHEMA_VERSION,
      modelQuotaMode: this.#modelQuotaMode,
      entries,
    }
    this.#persistChain = this.#persistChain
      .then(() => writeAtomicJson(filePath, payload, { fsync: false }))
      .catch((error) => {
        this.#options.log?.warn('antigravity-acp: 持久化额度缓存失败', error)
      })
  }
}
