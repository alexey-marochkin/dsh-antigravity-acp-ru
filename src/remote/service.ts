/**
 * `remote.antigravity` 宿主 RPC 服务（v1.0 规范化接口）。
 *
 * 注意：Cordis Service 方法经 Proxy 调度，成员字段必须使用 TS `private` 而非 ES `#private`。
 */
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import {
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  PACKAGE_NAME,
  REMOTE_SERVICE_NAME,
  parseAccountIdRequest,
  parseImportRefreshTokenRequest,
  parseListModelsRequest,
  parseReadQuotaRequest,
  parseStartLoginRequest,
  parseSubmitCallbackRequest,
} from '../shared/rpc-contract.js'
import type {
  AccountIdRequest,
  AccountsResult,
  ImportRefreshTokenRequest,
  InstallCliResult,
  ListModelsRequest,
  ModelsResult,
  QuotaSnapshot,
  ReadQuotaRequest,
  ResolvedAcpBackend,
  StartLoginRequest,
  SubmitCallbackRequest,
} from '../shared/rpc-contract.js'
import { fetchManagedQuotaSnapshot, QUOTA_CACHE_MS, QuotaError } from '../auth/code-assist.js'
import type { CodeAssistDeps } from '../auth/code-assist.js'
import { redactSensitiveText } from '../runtime/redact.js'
import type { AccountsManager } from '../accounts/manager.js'

interface TypertContribution {
  readonly package: string
  readonly face: 'host' | 'client'
  readonly schemas: readonly unknown[]
  readonly model: { readonly services: readonly unknown[]; readonly events: readonly unknown[]; readonly objects: readonly unknown[] }
  readonly invocations: readonly InvocationDescriptor[]
}

interface HostTypertRegistrar {
  register(contribution: TypertContribution): () => void | Promise<void>
}

function isRegistrar(value: unknown): value is HostTypertRegistrar {
  return typeof value === 'object' && value !== null && typeof (value as { register?: unknown }).register === 'function'
}

export function registerAntigravityRemote(ctx: Context): void {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      const candidate: unknown = scope.get('typert')
      if (!isRegistrar(candidate)) {
        ctx.logger?.warn?.('antigravity-acp: сервис typert недоступен, remote.antigravity не зарегистрирован')
        return () => undefined
      }
      try {
        const dispose = candidate.register({
          package: PACKAGE_NAME,
          face: 'host',
          schemas: [],
          model: { services: [], events: [], objects: [] },
          invocations: [...ANTIGRAVITY_REMOTE_INVOCATIONS],
        })
        ctx.logger?.info?.(`antigravity-acp: зарегистрирован remote.${REMOTE_SERVICE_NAME} (${ANTIGRAVITY_REMOTE_INVOCATIONS.length} методов)`)
        return dispose
      } catch (error) {
        ctx.logger?.warn?.('antigravity-acp: не удалось зарегистрировать remote.antigravity', error)
        return () => undefined
      }
    }, 'antigravity-acp: remote registration')
  })
}

export interface AntigravityRemoteOptions {
  accounts: AccountsManager
  listModels: (force: boolean) => Promise<ModelsResult>
  installCli: () => Promise<InstallCliResult>
  deps?: CodeAssistDeps
  isCliInstalled?: () => boolean
  isCliAutoInstallAvailable?: () => boolean
  cliDownloadUrl?: string
  resolveRuntimeBackend?: () => Promise<ResolvedAcpBackend> | ResolvedAcpBackend
  isRuntimeAvailable?: () => Promise<boolean> | boolean
  isTerminalLoginAvailable?: () => Promise<boolean> | boolean
  isNoBrowserLoginAvailable?: () => Promise<boolean> | boolean
  onReady?: (service: AntigravityRemoteService) => void
  onDispose?: (service: AntigravityRemoteService) => void
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

interface QuotaCacheEntry {
  revision?: number
  quota?: QuotaSnapshot
  quotaAt?: number
  inflight?: Promise<QuotaSnapshot>
  inflightForced?: boolean
}

export class AntigravityRemoteService extends TypertRemoteService {
  private readonly _entries = new Map<string, QuotaCacheEntry>()
  private readonly _options: AntigravityRemoteOptions

  constructor(ctx: Context, options: AntigravityRemoteOptions) {
    super(ctx, REMOTE_SERVICE_NAME)
    this._options = options
    const unsub = options.accounts.subscribe((event) => {
      if (event.kind === 'remove' || event.kind === 'login') {
        this.invalidateQuotaCache(event.accountId)
      } else if (event.kind === 'activate' && event.previousAccountId) {
        this.invalidateQuotaCache(event.previousAccountId)
      }
    })
    options.onReady?.(this)
    ctx.effect(() => () => {
      unsub()
      options.onDispose?.(this)
    })
  }

  /** 清理指定账号（或全部）额度缓存，防止重登后返回旧快照或已删账号常驻内存。 */
  invalidateQuotaCache(accountId?: string): void {
    if (accountId === undefined) {
      this._entries.clear()
      return
    }
    this._entries.delete(accountId)
  }

  /* ── 账号管理 RPC ────────────────────────────────────────────────── */

  async listAccounts(): Promise<AccountsResult> {
    return this.buildAccountsResult()
  }

  async startAccountLogin(request?: StartLoginRequest): Promise<AccountsResult> {
    const parsed = parseStartLoginRequest(request)
    if (parsed.terminal && !(await this._options.isTerminalLoginAvailable?.())) throw new Error('Вход через терминал недоступен. Убедитесь, что активен официальный CLI (agy) на хосте Windows с доступной интерактивной консолью.')
    if (parsed.noBrowser && !(await this._options.isNoBrowserLoginAvailable?.())) throw new Error('Вход по коду CLI недоступен. Убедитесь, что активен и установлен официальный CLI (agy).')
    const outcome = await this._options.accounts.startLogin(parsed)
    return { ...outcome.snapshot, ...(await this.loginCapabilities()), message: outcome.message }
  }

  async importAccountRefreshToken(request?: ImportRefreshTokenRequest): Promise<AccountsResult> {
    const parsed = parseImportRefreshTokenRequest(request)
    const outcome = await this._options.accounts.importRefreshToken(parsed)
    return { ...outcome.snapshot, ...(await this.loginCapabilities()), message: outcome.message }
  }

  async submitAccountCallback(request?: SubmitCallbackRequest): Promise<AccountsResult> {
    const parsed = parseSubmitCallbackRequest(request)
    const outcome = this._options.accounts.submitCallback(parsed.callbackUrl)
    return { ...outcome.snapshot, ...(await this.loginCapabilities()), message: outcome.message }
  }

  async cancelAccountLogin(): Promise<AccountsResult> {
    const outcome = await this._options.accounts.cancelLogin()
    return { ...outcome.snapshot, ...(await this.loginCapabilities()), message: outcome.message }
  }

  async activateAccount(request?: AccountIdRequest): Promise<AccountsResult> {
    const parsed = parseAccountIdRequest(request)
    const outcome = this._options.accounts.activate(parsed.id)
    return { ...outcome.snapshot, ...(await this.loginCapabilities()), message: outcome.message }
  }

  async removeAccount(request?: AccountIdRequest): Promise<AccountsResult> {
    const parsed = parseAccountIdRequest(request)
    const outcome = await this._options.accounts.remove(parsed.id)
    this.invalidateQuotaCache(parsed.id)
    return { ...outcome.snapshot, ...(await this.loginCapabilities()), message: outcome.message }
  }

  /* ── 模型与 CLI 安装 RPC ─────────────────────────────────────────── */

  async listModels(request?: ListModelsRequest): Promise<ModelsResult> {
    const parsed = parseListModelsRequest(request)
    return this._options.listModels(parsed?.force === true)
  }

  async installCli(): Promise<InstallCliResult> {
    return this._options.installCli()
  }

  /* ── 套餐额度与 AI Credits RPC ───────────────────────────────────── */

  async readQuota(request?: ReadQuotaRequest): Promise<QuotaSnapshot> {
    const parsed = parseReadQuotaRequest(request)
    const requestedId = parsed?.accountId
    const account = requestedId ? this._options.accounts.resolve(requestedId) : this._options.accounts.active()
    if (!account) return {
      status: 'error', updatedAt: new Date().toISOString(), groups: [],
      error: { code: 'token-missing', message: requestedId ? 'Аккаунт не найден.' : 'Добавьте аккаунт на вкладке «Аккаунты».' },
    }
    const force = parsed?.force === true
    const entry = this.entryFor(account.id)

    while (entry.inflight) {
      const existing = entry.inflight
      if (!force || entry.inflightForced) {
        const result = await existing
        return this.finalizeQuota(result, parsed, requestedId, account)
      }
      await existing.catch(() => undefined)
    }

    if (force) delete entry.quotaAt

    const run = this.fetchQuotaForAccount(account, entry, force)
    entry.inflight = run
    entry.inflightForced = force
    try {
      const result = await run
      return await this.finalizeQuota(result, parsed, requestedId, account)
    } finally {
      if (entry.inflight === run) {
        entry.inflight = undefined
        entry.inflightForced = false
      }
    }
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  private async buildAccountsResult(message?: string): Promise<AccountsResult> {
    const snap = this._options.accounts.snapshot()
    return { ...snap, ...(await this.loginCapabilities()), ...(message ? { message } : {}) }
  }

  /** Возвращает флаги доступности CLI, автоустановки, ссылки скачивания и исполняемого ACP-бэкенда. */
  private async loginCapabilities() {
    const cliAutoInstallAvailable = this._options.isCliAutoInstallAvailable?.()
    const resolvedBackend = this._options.resolveRuntimeBackend
      ? await this._options.resolveRuntimeBackend()
      : undefined
    const runtimeAvailable = this._options.isRuntimeAvailable
      ? await this._options.isRuntimeAvailable()
      : (resolvedBackend === undefined ? undefined : resolvedBackend !== 'none')
    return {
      cliInstalled: this._options.isCliInstalled?.() === true,
      ...(cliAutoInstallAvailable === undefined ? {} : { cliAutoInstallAvailable }),
      ...(this._options.cliDownloadUrl ? { cliDownloadUrl: this._options.cliDownloadUrl } : {}),
      ...(runtimeAvailable === undefined ? {} : { runtimeAvailable }),
      ...(resolvedBackend === undefined ? {} : { resolvedBackend }),
      terminalLoginAvailable: (await this._options.isTerminalLoginAvailable?.()) === true,
      noBrowserLoginAvailable: (await this._options.isNoBrowserLoginAvailable?.()) === true,
    }
  }

  private entryFor(key: string): QuotaCacheEntry {
    let entry = this._entries.get(key)
    if (!entry) {
      entry = {}
      this._entries.set(key, entry)
    }
    return entry
  }

  private async finalizeQuota(
    result: QuotaSnapshot,
    request: ReadQuotaRequest | undefined,
    requestedId: string | undefined,
    account: { id: string; revision: number },
  ): Promise<QuotaSnapshot> {
    const latest = requestedId ? this._options.accounts.resolve(requestedId) : this._options.accounts.active()
    if (latest?.id !== account.id || latest.revision !== account.revision) {
      return { status: 'error', groups: [], updatedAt: new Date().toISOString(),
        error: { code: 'request-failed', message: 'Аккаунт изменился. Обновите квоту.' } }
    }
    return request?.model ? { ...result, requestedModel: request.model } : result
  }

  private async fetchQuotaForAccount(
    account: { id: string; home: string; revision: number },
    entry: QuotaCacheEntry,
    force: boolean,
  ): Promise<QuotaSnapshot> {
    this._options.log?.info(`antigravity-acp: запрос квоты по HTTP (аккаунт=${account.id}, force=${force})`)
    try {
      const now = Date.now()
      if (!force && entry.revision === account.revision && entry.quota?.status === 'ok'
        && entry.quotaAt !== undefined && now - entry.quotaAt < QUOTA_CACHE_MS) return entry.quota

      const quota = await fetchManagedQuotaSnapshot(account.home, this._options.deps)
      entry.revision = account.revision
      entry.quota = { ...quota, credits: { status: 'unavailable', updatedAt: quota.updatedAt,
        error: { code: 'cli-disabled', message: 'Баланс AI Credits недоступен: фоновый CLI не запускается.' } } }
      if (quota.status === 'ok') entry.quotaAt = now
      else delete entry.quotaAt
      return entry.quota
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      this._options.log?.warn(`antigravity-acp: ошибка получения квоты (аккаунт=${account.id}): ${message}`)
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: [],
        error: { code: error instanceof QuotaError ? error.code : 'request-failed', message },
      }
    }
  }
}
