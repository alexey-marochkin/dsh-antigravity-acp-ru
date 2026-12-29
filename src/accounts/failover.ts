import { withAbort } from '../core/abort.js'
import { accountKeyOf } from '../core/guards.js'
import { QUOTA_CACHE_MS } from '../runtime/agy-usage.js'
import { compareQuotaCandidates, evaluateModelQuota, type ModelQuotaAssessment } from '../shared/model-groups.js'
import type { AccountView, QuotaSnapshot } from '../shared/rpc-contract.js'
import type { AccountsManager } from './manager.js'
import { isValidAccountId } from './store.js'

export interface QuotaFailoverRequest {
  readonly failedAccountId?: string
  readonly model: string
  readonly excludeAccountIds?: ReadonlySet<string>
  readonly signal?: AbortSignal
}

export interface QuotaFailoverResult {
  readonly fromAccountId?: string
  readonly toAccountId: string
  readonly toAlias: string
  readonly toEmail?: string
  readonly remainingPct?: number
  readonly coalesced: boolean
}

export interface AccountQuotaFailoverOptions {
  readonly accounts: Pick<AccountsManager, 'snapshot' | 'resolve' | 'activate'>
  readonly fetchQuota: (accountId: string, options: { force: true }) => Promise<QuotaSnapshot>
  readonly invalidateQuotaCache?: (accountId: string) => void
  readonly log?: { info(message: string): void }
}

/** Старые сессии могут сохранять суффикс маршрута CLI, не входящий в идентификатор профиля. */
export function baseAccountId(id: string | undefined): string | undefined {
  return id?.replace(/::cli$/, '') || undefined
}

/** Проверяет тип авторизации и готовность изолированной карточки до обращения к квотам. */
function isReadyOAuth(row: AccountView): boolean {
  return (
    row.ready &&
    row.authKind === 'oauth' &&
    !row.gatewayHost &&
    !row.gatewayUrl &&
    isValidAccountId(row.id) &&
    !('system' in row && row.system)
  )
}

export class AccountQuotaFailover {
  readonly #options: AccountQuotaFailoverOptions
  readonly #pending = new Map<string, Promise<QuotaSnapshot | undefined>>()

  constructor(options: AccountQuotaFailoverOptions) {
    this.#options = options
  }

  /** Объединяет одновременные принудительные запросы только для одной ревизии профиля.
   * Отмена ожидания в одном чате не отменяет проверку, нужную другому чату. */
  #read(accountId: string, revision: number): Promise<QuotaSnapshot | undefined> {
    const key = accountKeyOf({ id: accountId, revision })
    const pending = this.#pending.get(key)
    if (pending) return pending
    const read = Promise.resolve()
      .then(() => this.#options.fetchQuota(accountId, { force: true }))
      .catch(() => undefined)
      .finally(() => this.#pending.delete(key))
    this.#pending.set(key, read)
    return read
  }

  /** Ревизия позволяет исключить повторную авторизацию и подмену профиля в процессе опроса. */
  #revision(row: AccountView | undefined): number | undefined {
    if (!row || !isReadyOAuth(row)) return undefined
    const account = this.#options.accounts.resolve(row.id)
    if (!account?.home || account.authKind !== 'oauth' || account.gatewayDigest || account.gatewayHost) return undefined
    return account.revision
  }

  /** Выбирает максимум по свежим квотам целевой модели. Не исполняет запросы модели и инструменты. */
  async failover(request: QuotaFailoverRequest): Promise<QuotaFailoverResult | undefined> {
    const { model, signal } = request
    const failed = baseAccountId(request.failedAccountId)
    if (!failed || signal?.aborted || !model.trim()) return undefined
    const { accounts, invalidateQuotaCache, log } = this.#options
    const before = accounts.snapshot()
    if (before.activeAccountId !== failed) return undefined
    const sourceRevision = this.#revision(before.accounts.find((row) => row.id === failed))
    if (sourceRevision === undefined) return undefined
    invalidateQuotaCache?.(failed)

    const excluded = new Set([failed])
    for (const id of request.excludeAccountIds ?? []) excluded.add(baseAccountId(id) ?? id)
    const candidates = before.accounts.flatMap((row) => {
      if (excluded.has(row.id)) return []
      const revision = this.#revision(row)
      return revision === undefined ? [] : [{ id: row.id, revision }]
    })
    if (!candidates.length) return undefined

    const readings = Promise.all(
      candidates.map(async ({ id, revision }) => ({
        id,
        revision,
        quota: await this.#read(id, revision),
      })),
    )
    const results = await withAbort(readings, signal).catch((error) => {
      if (signal?.aborted) return undefined
      throw error
    })
    if (!results || signal?.aborted) return undefined

    // Проверка актуальности и активация синхронны: второй чат не перезапишет уже сделанный выбор.
    const latest = accounts.snapshot()
    const rows = new Map(latest.accounts.map((row) => [row.id, row]))
    if (this.#revision(rows.get(failed)) !== sourceRevision) return undefined
    const now = Date.now()
    let best: { row: AccountView; assessment: ModelQuotaAssessment } | undefined
    for (const { id, revision, quota } of results) {
      const row = rows.get(id)
      if (!row || this.#revision(row) !== revision || !quota) continue
      if (quota.accountId !== undefined && quota.accountId !== id) continue
      const age = now - Date.parse(quota.updatedAt)
      if (!(age >= 0 && age < QUOTA_CACHE_MS)) continue
      const assessment = evaluateModelQuota(quota, model)
      if (assessment && (!best || compareQuotaCandidates(assessment, best.assessment) < 0)) {
        best = { row, assessment }
      }
    }
    if (!best) return undefined
    const { row, assessment } = best
    const coalesced = latest.activeAccountId === row.id
    if (!coalesced) {
      if (latest.activeAccountId !== failed) return undefined
      accounts.activate(row.id)
      log?.info('antigravity-acp: выбран другой изолированный аккаунт с доступной квотой модели')
    }
    return {
      fromAccountId: failed,
      toAccountId: row.id,
      toAlias: row.alias,
      ...(row.email ? { toEmail: row.email } : {}),
      ...(assessment.remainingPct !== undefined ? { remainingPct: assessment.remainingPct } : {}),
      coalesced,
    }
  }
}
