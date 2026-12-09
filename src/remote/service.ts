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
  CreditsSnapshot,
  ImportRefreshTokenRequest,
  InstallCliResult,
  ListModelsRequest,
  ModelsResult,
  QuotaSnapshot,
  ReadQuotaRequest,
  StartLoginRequest,
  SubmitCallbackRequest,
} from '../shared/rpc-contract.js'
import { fetchManagedQuotaSnapshot, QUOTA_CACHE_MS, QuotaError } from '../auth/code-assist.js'
import type { CodeAssistDeps } from '../auth/code-assist.js'
import { fetchAgyCredits, fetchAgyUsage } from '../runtime/agy-cli.js'
import type { CliRun } from '../runtime/agy-cli.js'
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
  cliQuotaEnabled?: () => boolean
  resolveCli?: () => { run: CliRun; cliPath: string } | undefined
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

interface QuotaCacheEntry {
  revision?: number
  quota?: QuotaSnapshot
  quotaAt?: number
  credits?: CreditsSnapshot
  creditsAt?: number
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
      }
    })
    ctx.effect(() => unsub)
  }

  /** 清理指定账号（或全部）额度缓存，防止重登后返回旧快照或已删账号常驻内存。 */
  invalidateQuotaCache(accountId?: string): void {
    if (accountId === undefined) {
      this._entries.clear()
      return
    }
    this._entries.delete(`${accountId}:http`)
    this._entries.delete(`${accountId}:cli`)
  }

  /* ── 账号管理 RPC ────────────────────────────────────────────────── */

  async listAccounts(): Promise<AccountsResult> {
    return this.buildAccountsResult()
  }

  async startAccountLogin(request?: StartLoginRequest): Promise<AccountsResult> {
    const parsed = parseStartLoginRequest(request)
    const outcome = await this._options.accounts.startLogin(parsed)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async importAccountRefreshToken(request?: ImportRefreshTokenRequest): Promise<AccountsResult> {
    const parsed = parseImportRefreshTokenRequest(request)
    const outcome = await this._options.accounts.importRefreshToken(parsed)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async submitAccountCallback(request?: SubmitCallbackRequest): Promise<AccountsResult> {
    const parsed = parseSubmitCallbackRequest(request)
    const outcome = this._options.accounts.submitCallback(parsed.callbackUrl)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async cancelAccountLogin(): Promise<AccountsResult> {
    const outcome = await this._options.accounts.cancelLogin()
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async activateAccount(request?: AccountIdRequest): Promise<AccountsResult> {
    const parsed = parseAccountIdRequest(request)
    const outcome = this._options.accounts.activate(parsed.id)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
  }

  async removeAccount(request?: AccountIdRequest): Promise<AccountsResult> {
    const parsed = parseAccountIdRequest(request)
    const outcome = await this._options.accounts.remove(parsed.id)
    this.invalidateQuotaCache(parsed.id)
    return { ...outcome.snapshot, cliInstalled: this.hasCli(), message: outcome.message }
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
    const cliOn = this._options.cliQuotaEnabled?.() === true
    const force = parsed?.force === true
    const key = `${account.id}:${cliOn ? 'cli' : 'http'}`
    const entry = this.entryFor(key)

    while (entry.inflight) {
      const existing = entry.inflight
      if (!force || entry.inflightForced) {
        const result = await existing
        return this.finalizeQuota(result, parsed, requestedId, account)
      }
      await existing.catch(() => undefined)
    }

    if (force) {
      delete entry.quotaAt
      delete entry.creditsAt
    }

    const run = this.fetchQuotaForAccount(account, cliOn, entry, force)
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

  private buildAccountsResult(message?: string): AccountsResult {
    const snap = this._options.accounts.snapshot()
    return { ...snap, cliInstalled: this.hasCli(), ...(message ? { message } : {}) }
  }

  private hasCli(): boolean {
    return this._options.resolveCli?.() !== undefined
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
    cliOn: boolean,
    entry: QuotaCacheEntry,
    force: boolean,
  ): Promise<QuotaSnapshot> {
    const cli = cliOn ? this._options.resolveCli?.() : undefined
    this._options.log?.info(
      `antigravity-acp: запрос квоты (аккаунт=${account.id}, force=${force}, способ=${cliOn ? (cli ? 'cli' : 'cli-missing') : 'http'})`,
    )
    try {
      if (cliOn && !cli) {
        throw new Error('Параметр cliQuotaEnabled включён, но agy CLI не найден: укажите agyCliPath или выключите этот параметр (перехода на HTTP нет)')
      }
      const now = Date.now()
      const sameRevision = entry.revision === account.revision
      const quotaCached = !force && sameRevision && entry.quota !== undefined && entry.quotaAt !== undefined
        && now - entry.quotaAt < QUOTA_CACHE_MS && entry.quota.status === 'ok'
      const creditsCached = !force && sameRevision && entry.credits !== undefined && entry.creditsAt !== undefined
        && now - entry.creditsAt < QUOTA_CACHE_MS && entry.credits.status !== 'error'

      if (quotaCached && creditsCached) {
        return { ...entry.quota!, credits: entry.credits }
      }

      const [freshQuota, freshCredits] = await Promise.all([
        quotaCached
          ? Promise.resolve(entry.quota!)
          : cli
            ? fetchAgyUsage(cli.run, cli.cliPath, account.home)
            : fetchManagedQuotaSnapshot(account.home, this._options.deps),
        creditsCached
          ? Promise.resolve(entry.credits!)
          : cli
            ? fetchAgyCredits(cli.run, cli.cliPath, account.home)
            : Promise.resolve<CreditsSnapshot>({
                status: 'unavailable',
                updatedAt: new Date(now).toISOString(),
                error: { code: 'cli-disabled', message: 'Параметр cliQuotaEnabled выключен, AI Credits не запрашиваются' },
              }),
      ])

      entry.revision = account.revision
      entry.quota = freshQuota
      if (freshQuota.status === 'error') delete entry.quotaAt
      else if (!quotaCached) entry.quotaAt = now

      entry.credits = freshCredits
      if (freshCredits.status === 'error') delete entry.creditsAt
      else if (!creditsCached) entry.creditsAt = now

      return { ...freshQuota, credits: freshCredits }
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
