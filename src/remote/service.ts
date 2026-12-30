/**
 * `remote:antigravity` 宿主 Typert RPC 服务。
 *
 * - 复用 `src/shared/rpc-contract.ts` 单一声明式契约（15 个一元方法 + `watchEvents` 实时事件流）；
 * - 复用 `src/shared/retry.ts` 的 HMR 冲突重试与 `src/storage/dir-lock.ts` 的按目录存储锁；
 * - 注意：Cordis Service 方法经 Proxy 调度，实例字段必须使用 TS `private` 而非 ES `#private`。
 */
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import type { AccountsManager } from '../accounts/manager.js'
import { errorMessage } from '../core/guards.js'
import { type CliRun, fetchAgyConversationsSummary, maintainAgyConversations } from '../runtime/agy-cli.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { startConflictRetry } from '../shared/retry.js'
import {
  type AccountIdRequest,
  type AccountsResult,
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  type AntigravityEvent,
  type CliInstallProgress,
  type ImportGatewayConfigRequest,
  type ImportRefreshTokenRequest,
  type InstallCliResult,
  type ListModelsRequest,
  type MaintainStorageRequest,
  type ModelQuotaMode,
  type ModelsResult,
  PACKAGE_NAME,
  parseAccountIdRequest,
  parseImportGatewayConfigRequest,
  parseImportRefreshTokenRequest,
  parseListModelsRequest,
  parseMaintainStorageRequest,
  parseSetAccountAutoSyncRequest,
  parseStartLoginRequest,
  parseSubmitCallbackRequest,
  type QuotaSnapshot,
  REMOTE_SERVICE_NAME,
  type ReadQuotaRequest,
  type SetAccountAutoSyncRequest,
  type StartLoginRequest,
  type StorageStatsResult,
  type SubmitCallbackRequest,
} from '../shared/rpc-contract.js'
import {
  createStorageDirLock,
  defaultStorageDirLock,
  type StorageDirLock,
  withStorageDirLock,
} from '../storage/dir-lock.js'
import { QuotaStore, type QuotaStoreOptions } from './quota-store.js'

export { createStorageDirLock, type StorageDirLock, withStorageDirLock }

const REGISTER_RETRY_MS = 100
const REGISTER_RETRY_LIMIT = 300
const EVENT_QUEUE_MAX_BUFFERED = 64

export function registerAntigravityRemote(ctx: Context): void {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      return startConflictRetry({
        intervalMs: REGISTER_RETRY_MS,
        maxAttempts: REGISTER_RETRY_LIMIT,
        unrefTimer: true,
        attempt: () => {
          const dispose = scope.typert.register({
            package: PACKAGE_NAME,
            face: 'host',
            schemas: [],
            model: { services: [], events: [], objects: [] },
            invocations: [...ANTIGRAVITY_REMOTE_INVOCATIONS],
          })
          ctx.logger?.info?.(
            `antigravity-acp: 已注册 remote:${REMOTE_SERVICE_NAME}（${ANTIGRAVITY_REMOTE_INVOCATIONS.length} 个方法）`,
          )
          return dispose
        },
        release: (dispose) => dispose(),
        onFirstConflict: () => {
          ctx.logger?.info?.('antigravity-acp: remote:antigravity 暂被上一实例占用（HMR 重载中），等待其释放后补注册')
        },
        onExhausted: (error) => {
          ctx.logger?.warn?.('antigravity-acp: remote:antigravity 注册失败（重试次数已耗尽）', error)
        },
        onFatal: (error) => {
          ctx.logger?.warn?.('antigravity-acp: remote:antigravity 注册失败', error)
        },
      })
    }, 'antigravity-acp: remote registration')
  })
}

export interface AntigravityRemoteOptions {
  bindQuota?: (store: QuotaStore) => () => void
  bindModelQuotaMode?: (change: (mode: ModelQuotaMode) => void) => () => void
  modelQuotaMode?: ModelQuotaMode
  loadHttpQuota?: QuotaStoreOptions['loadHttpQuota']
  accounts: AccountsManager
  listModels: (force: boolean) => Promise<ModelsResult>
  installCli: (onProgress?: (progress: CliInstallProgress, stage: string) => void) => Promise<InstallCliResult>
  resolveCli?: () => { run: CliRun; cliPath: string } | undefined
  /** 从活跃 ACP `session/new` 的 `_meta.antigravity.tier.name` 补齐 `agy usage --json` 缺失的套餐名。 */
  readPlanName?: (accountId: string) => string | undefined
  /** 持久化额度快照缓存目录（`<cacheDir>/quota-snapshots.json`）；省略时仅内存缓存。 */
  cacheDir?: string
  /** 可选自定义按目录存储互斥锁；默认使用模块共享锁，与后台一次性会话清理串行互斥。 */
  storageLock?: StorageDirLock
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

function storageError(message: string, messageKey?: string): StorageStatsResult {
  return {
    status: 'error',
    count: 0,
    totalSize: '0 B',
    message,
    ...(messageKey ? { messageKey } : {}),
  }
}

export class AntigravityRemoteService extends TypertRemoteService {
  private readonly _quotaStore: QuotaStore
  private readonly _storageLock: StorageDirLock
  private readonly _eventListeners = new Set<(event: AntigravityEvent) => void>()
  private readonly _disposeController = new AbortController()
  private _installInflight: Promise<InstallCliResult> | undefined
  private _lastInstallProgressEvent: AntigravityEvent | undefined
  private readonly _options: AntigravityRemoteOptions

  constructor(ctx: Context, options: AntigravityRemoteOptions) {
    super(ctx, REMOTE_SERVICE_NAME)
    this._options = options
    this._storageLock = options.storageLock ?? defaultStorageDirLock
    this._quotaStore = new QuotaStore({
      accounts: options.accounts,
      modelQuotaMode: options.modelQuotaMode,
      loadHttpQuota: options.loadHttpQuota,
      resolveCli: options.resolveCli,
      readPlanName: options.readPlanName,
      cacheDir: options.cacheDir,
      log: options.log,
      onQuotaUpdated: (accountId, snapshot) => {
        this.emitEvent({
          kind: 'quota-updated',
          accountId,
          snapshot,
          timestamp: Date.now(),
        })
      },
    })
    const releaseQuota = options.bindQuota?.(this._quotaStore)
    const releaseMode = options.bindModelQuotaMode?.((mode) => {
      if (this._disposeController.signal.aborted || this._quotaStore.modelQuotaMode === mode) return
      this._quotaStore.setModelQuotaMode(mode)
      this.emitEvent({ kind: 'quota-invalidated', timestamp: Date.now() })
      this.emitEvent({ kind: 'models-changed', timestamp: Date.now() })
    })
    const unsub = options.accounts.subscribe((event) => {
      if (event.kind === 'remove' || event.kind === 'login') {
        this.invalidateQuotaCache(event.accountId)
        this.emitEvent({ kind: 'quota-invalidated', accountId: event.accountId, timestamp: Date.now() })
      }
      this.emitEvent({ kind: 'accounts-changed', accountId: event.accountId, timestamp: Date.now() })
    })
    const unsubAuth = options.accounts.subscribeAuth?.((accountId) => {
      this.emitEvent({ kind: 'auth-changed', ...(accountId ? { accountId } : {}), timestamp: Date.now() })
    })
    ctx.effect(() => () => {
      unsubAuth?.()
      unsub()
      releaseMode?.()
      releaseQuota?.()
      this._quotaStore.dispose()
      this._disposeController.abort()
      this._eventListeners.clear()
    })
  }

  /** 向所有已连接的 `watchEvents` 客户端广播状态变化事件。 */
  emitEvent(event: AntigravityEvent): void {
    for (const listener of this._eventListeners) {
      try {
        listener(event)
      } catch {
        // 隔离单订阅方异常，不影响其他客户端
      }
    }
  }

  /** 清理指定账号（或全部）额度缓存，防止重登后返回旧快照或已删账号常驻内存。 */
  invalidateQuotaCache(accountId?: string): void {
    this._quotaStore.invalidate(accountId)
  }

  /* ── 实时事件流 RPC（Typert mode: 'stream'） ─────────────────────── */

  async *watchEvents(signal?: AbortSignal): AsyncGenerator<AntigravityEvent, void, void> {
    const lifecycleSignal = signal
      ? AbortSignal.any([signal, this._disposeController.signal])
      : this._disposeController.signal
    if (lifecycleSignal.aborted) return
    const queue: AntigravityEvent[] = []
    let wake: (() => void) | undefined

    const push = (event: AntigravityEvent): void => {
      if (queue.length >= EVENT_QUEUE_MAX_BUFFERED) queue.shift()
      queue.push(event)
      const notify = wake
      wake = undefined
      notify?.()
    }

    const onAbort = (): void => {
      const notify = wake
      wake = undefined
      notify?.()
    }

    this._eventListeners.add(push)
    if (this._lastInstallProgressEvent) {
      push(this._lastInstallProgressEvent)
    }
    lifecycleSignal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!lifecycleSignal.aborted) {
        if (queue.length > 0) {
          const next = queue.shift()
          if (next) yield next
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
    } finally {
      lifecycleSignal.removeEventListener('abort', onAbort)
      this._eventListeners.delete(push)
    }
  }

  /* ── 账号管理 RPC ────────────────────────────────────────────────── */

  private buildAccountActionResult(outcome: {
    snapshot: ReturnType<AccountsManager['snapshot']>
    message: string
    messageKey?: string
    messageParams?: Record<string, string | number>
  }): AccountsResult {
    return {
      ...outcome.snapshot,
      cliInstalled: this.hasCli(),
      message: outcome.message,
      ...(outcome.messageKey ? { messageKey: outcome.messageKey } : {}),
      ...(outcome.messageParams ? { messageParams: outcome.messageParams } : {}),
    }
  }

  async listAccounts(): Promise<AccountsResult> {
    await this._options.accounts.syncHostGatewayIfNeeded().catch(() => undefined)
    return this.buildAccountsResult()
  }

  async startAccountLogin(request?: StartLoginRequest): Promise<AccountsResult> {
    const parsed = parseStartLoginRequest(request)
    const outcome = await this._options.accounts.startLogin(parsed)
    this.emitEvent({ kind: 'auth-changed', accountId: outcome.snapshot.auth.accountId, timestamp: Date.now() })
    return this.buildAccountActionResult(outcome)
  }

  async importAccountRefreshToken(request?: ImportRefreshTokenRequest): Promise<AccountsResult> {
    const parsed = parseImportRefreshTokenRequest(request)
    const outcome = await this._options.accounts.importRefreshToken(parsed)
    this.emitEvent({ kind: 'auth-changed', accountId: outcome.snapshot.auth.accountId, timestamp: Date.now() })
    return this.buildAccountActionResult(outcome)
  }

  async importAccountGateway(request?: ImportGatewayConfigRequest): Promise<AccountsResult> {
    const parsed = parseImportGatewayConfigRequest(request)
    const outcome = await this._options.accounts.importGatewayConfig(parsed)
    this.emitEvent({ kind: 'auth-changed', accountId: outcome.snapshot.auth.accountId, timestamp: Date.now() })
    this.emitEvent({ kind: 'models-changed', timestamp: Date.now() })
    return this.buildAccountActionResult(outcome)
  }

  async syncAccountHostGateway(request?: AccountIdRequest): Promise<AccountsResult> {
    const parsed = parseAccountIdRequest(request)
    const outcome = await this._options.accounts.syncHostGateway(parsed.id)
    this.emitEvent({ kind: 'models-changed', timestamp: Date.now() })
    return this.buildAccountActionResult(outcome)
  }

  async setAccountAutoSync(request?: SetAccountAutoSyncRequest): Promise<AccountsResult> {
    const parsed = parseSetAccountAutoSyncRequest(request)
    const outcome = await this._options.accounts.setAutoSyncHostConfig(parsed.id, parsed.enabled)
    return this.buildAccountActionResult(outcome)
  }

  async submitAccountCallback(request?: SubmitCallbackRequest): Promise<AccountsResult> {
    const parsed = parseSubmitCallbackRequest(request)
    const outcome = this._options.accounts.submitCallback(parsed.callbackUrl)
    this.emitEvent({ kind: 'auth-changed', accountId: outcome.snapshot.auth.accountId, timestamp: Date.now() })
    return this.buildAccountActionResult(outcome)
  }

  async cancelAccountLogin(): Promise<AccountsResult> {
    const outcome = await this._options.accounts.cancelLogin()
    this.emitEvent({ kind: 'auth-changed', timestamp: Date.now() })
    return this.buildAccountActionResult(outcome)
  }

  async activateAccount(request?: AccountIdRequest): Promise<AccountsResult> {
    const parsed = parseAccountIdRequest(request)
    const outcome = this._options.accounts.activate(parsed.id)
    return this.buildAccountActionResult(outcome)
  }

  async removeAccount(request?: AccountIdRequest): Promise<AccountsResult> {
    const parsed = parseAccountIdRequest(request)
    const outcome = await this._options.accounts.remove(parsed.id)
    return this.buildAccountActionResult(outcome)
  }

  /* ── 模型与 CLI 安装 RPC ─────────────────────────────────────────── */

  async listModels(request?: ListModelsRequest): Promise<ModelsResult> {
    const parsed = parseListModelsRequest(request)
    return this._options.listModels(parsed?.force === true)
  }

  async installCli(): Promise<InstallCliResult> {
    if (this._installInflight) return this._installInflight
    const run = this._options.installCli((progress, stage) => {
      const event: AntigravityEvent = {
        kind: 'cli-install-progress',
        message: stage,
        installProgress: progress,
        timestamp: Date.now(),
      }
      this._lastInstallProgressEvent = event
      this.emitEvent(event)
    })
    this._installInflight = run
    let installed = false
    try {
      const result = await run
      installed = result.installed
      if (result.installed) {
        this._lastInstallProgressEvent = undefined
        this.emitEvent({ kind: 'accounts-changed', timestamp: Date.now() })
        this.emitEvent({ kind: 'models-changed', timestamp: Date.now() })
      }
      return result
    } finally {
      if (this._installInflight === run) {
        this._installInflight = undefined
        const hadProgress = this._lastInstallProgressEvent !== undefined
        this._lastInstallProgressEvent = undefined
        if (!installed && hadProgress) {
          this.emitEvent({ kind: 'cli-install-progress', timestamp: Date.now() })
        }
      }
    }
  }

  /* ── CLI 会话磁盘存储统计与维护 RPC ──────────────────────────────── */

  async getStorageStats(): Promise<StorageStatsResult> {
    return this.getStorageStatsInternal(0)
  }

  private resolveStorageTarget():
    | {
        ok: true
        cli: { run: CliRun; cliPath: string }
        account: { id: string; home: string; revision: number }
        cliHome: string
      }
    | { ok: false; result: StorageStatsResult } {
    const cli = this._options.resolveCli?.()
    if (!cli) return { ok: false, result: storageError('未找到官方 agy CLI', 'rpc.storage.cliMissing') }
    const account = this.resolveAccount()
    if (!account) {
      return { ok: false, result: storageError('尚未登录 Antigravity 账号', 'rpc.storage.accountMissing') }
    }
    return { ok: true, cli, account, cliHome: account.home }
  }

  // Метка владельца должна соответствовать каталогу операции, а не аккаунту, выбранному после неё.
  private storageOwner(accountId: string) {
    const alias = this._options.accounts.snapshot().accounts.find((row) => row.id === accountId)?.alias
    return { accountId, ...(alias ? { alias } : {}) }
  }

  private async getStorageStatsInternal(depth: number): Promise<StorageStatsResult> {
    const target = this.resolveStorageTarget()
    if (!target.ok) return target.result
    const { cli, account, cliHome } = target
    let lock = this._storageLock.lockFor(cliHome)
    while (lock.maintenanceCount > 0) {
      await lock.maintenanceTail
      const current = this.resolveAccount()
      if (!current) {
        return storageError('尚未登录 Antigravity 账号', 'rpc.storage.accountMissing')
      }
      if (current.id !== account.id) {
        if (depth < 1) return this.getStorageStatsInternal(depth + 1)
        return storageError(
          'Аккаунт изменился. Обновите статистику и подтвердите действие заново.',
          'rpc.storage.accountChanged',
        )
      }
      lock = this._storageLock.lockFor(cliHome)
    }
    if (lock.statsInflight) return lock.statsInflight as Promise<StorageStatsResult>
    const run = (async (): Promise<StorageStatsResult> => {
      try {
        const summary = await fetchAgyConversationsSummary(cli.run, cli.cliPath, cliHome)
        return {
          status: 'ok',
          ...this.storageOwner(account.id),
          count: summary.count,
          totalSize: summary.totalSize,
          ...(summary.backupsSize ? { backupsSize: summary.backupsSize } : {}),
        }
      } catch (error) {
        return storageError(redactSensitiveText(errorMessage(error)))
      }
    })()
    lock.statsInflight = run
    try {
      return await run
    } finally {
      if (lock.statsInflight === run) lock.statsInflight = undefined
      this._storageLock.prune(cliHome, lock)
    }
  }

  async maintainStorage(request?: MaintainStorageRequest): Promise<StorageStatsResult> {
    const parsed = parseMaintainStorageRequest(request)
    const target = this.resolveStorageTarget()
    if (!target.ok) return target.result
    const { cli, account, cliHome } = target
    try {
      return await this._storageLock.runExclusive(cliHome, async () => {
        // Пока ждали блокировку, пользователь мог переключить аккаунт или повторно войти.
        const current = this.resolveAccount()
        if (
          current?.id !== account.id ||
          current.revision !== account.revision ||
          current.home !== cliHome ||
          ((parsed.action === 'clean-old' || parsed.expectedAccountId !== undefined) &&
            parsed.expectedAccountId !== account.id)
        ) {
          return storageError(
            'Аккаунт изменился. Обновите статистику и подтвердите действие заново.',
            'rpc.storage.accountChanged',
          )
        }
        const outcome = await maintainAgyConversations(cli.run, cli.cliPath, parsed.action, cliHome)
        this._options.log?.info(
          `antigravity-acp: завершено обслуживание хранилища (${parsed.action}), сессий: ${outcome.summary.count}`,
        )
        return {
          status: 'ok',
          ...this.storageOwner(account.id),
          count: outcome.summary.count,
          totalSize: outcome.summary.totalSize,
          ...(outcome.summary.backupsSize ? { backupsSize: outcome.summary.backupsSize } : {}),
          messageKey: parsed.action === 'compact' ? 'rpc.storage.compacted' : 'rpc.storage.cleaned',
          message: parsed.action === 'compact' ? 'Неактивные сессии сжаты.' : 'Старые сессии удалены.',
        }
      })
    } catch (error) {
      return storageError(redactSensitiveText(errorMessage(error)))
    }
  }

  /* ── 套餐额度 RPC ────────────────────────────────────────────────── */

  async readQuota(request?: ReadQuotaRequest): Promise<QuotaSnapshot> {
    return this._quotaStore.read(request)
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  private buildAccountsResult(message?: string): AccountsResult {
    const snap = this._options.accounts.snapshot()
    return { ...snap, cliInstalled: this.hasCli(), ...(message ? { message } : {}) }
  }

  private hasCli(): boolean {
    return this._options.resolveCli?.() !== undefined
  }

  private resolveAccount(id?: string): { id: string; home: string; revision: number } | undefined {
    const found = id ? this._options.accounts.resolve(id) : this._options.accounts.active()
    if (!found) return undefined
    return { id: found.id, home: found.home, revision: found.revision }
  }
}
