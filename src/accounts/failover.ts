/**
 * Координатор автоматического переключения аккаунта при исчерпании квоты (HTTP 429 / RESOURCE_EXHAUSTED).
 *
 * Последовательность работы:
 * - Сериализует параллельные запросы фейловера мьютексом (учитывая AbortSignal);
 * - Коалесцирует одновременные 429 на одном и том же аккаунте без повторного опроса квот;
 * - Запрашивает свежие снимки квот остальных готовых карточек и выбирает аккаунт
 *   с максимальным остатком квоты для целевой модели.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME, CLI_TOKEN_SUBPATH } from '../auth/token-store.js'
import { withAbort } from '../runtime/abort.js'
import { compareQuotaCandidates, evaluateModelQuota, isQuotaCandidateUsable } from '../shared/model-groups.js'
import type { ModelQuotaAssessment } from '../shared/model-groups.js'
import type { AccountView, QuotaSnapshot } from '../shared/rpc-contract.js'
import { resolveNativeCliHome } from './credential-commit.js'
import type { AccountsManager } from './manager.js'

const CLI_SCOPE_SUFFIX = '::cli'

/** Убирает скоуп-суффикс `::cli` у идентификатора аккаунта перед обращением к AccountsManager. */
export function baseAccountId(scopedId: string | undefined): string | undefined {
  if (!scopedId) return undefined
  return scopedId.endsWith(CLI_SCOPE_SUFFIX)
    ? scopedId.slice(0, -CLI_SCOPE_SUFFIX.length)
    : scopedId
}

/** Определяет профиль, содержащий только авторизацию официального CLI без standalone OAuth-токенов. */
export function isNativeCliOnlyAccount(home: string): boolean {
  const hasAcp = existsSync(join(home, ...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME))
  const hasCli = existsSync(join(home, ...CLI_TOKEN_SUBPATH))
  if (hasAcp || hasCli) return false
  try {
    return resolveNativeCliHome(home) !== undefined
  } catch {
    return false
  }
}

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
  accounts: Pick<AccountsManager, 'snapshot' | 'resolve' | 'activate'>
  fetchQuota: (accountId: string, options?: { force?: boolean }) => Promise<QuotaSnapshot>
  invalidateQuotaCache?: (accountId?: string) => void
  isNativeCliOnly?: (home: string) => boolean
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

export class AccountQuotaFailover {
  readonly #accounts: AccountQuotaFailoverOptions['accounts']
  readonly #fetchQuota: AccountQuotaFailoverOptions['fetchQuota']
  readonly #invalidateQuotaCache: AccountQuotaFailoverOptions['invalidateQuotaCache']
  readonly #isNativeCliOnly: (home: string) => boolean
  readonly #log: AccountQuotaFailoverOptions['log']
  #tail: Promise<void> = Promise.resolve()

  constructor(options: AccountQuotaFailoverOptions) {
    this.#accounts = options.accounts
    this.#fetchQuota = options.fetchQuota
    this.#invalidateQuotaCache = options.invalidateQuotaCache
    this.#isNativeCliOnly = options.isNativeCliOnly ?? isNativeCliOnlyAccount
    this.#log = options.log
  }

  /** Выбирает лучший доступный аккаунт с максимальной квотой для модели и активирует его. */
  async failover(request: QuotaFailoverRequest): Promise<QuotaFailoverResult | undefined> {
    if (request.signal?.aborted) return undefined
    const previous = this.#tail
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    this.#tail = previous.then(() => current, () => current)

    try {
      await withAbort(previous, request.signal, 'Ожидание переключения аккаунта отменено')
      return await this.#runExclusive(request)
    } catch (error) {
      if (request.signal?.aborted) return undefined
      throw error
    } finally {
      release()
    }
  }

  async #runExclusive(request: QuotaFailoverRequest): Promise<QuotaFailoverResult | undefined> {
    if (request.signal?.aborted) return undefined

    const failedId = baseAccountId(request.failedAccountId)
    const excluded = new Set<string>()
    if (failedId) excluded.add(failedId)
    if (request.excludeAccountIds) {
      for (const rawId of request.excludeAccountIds) {
        const normalized = baseAccountId(rawId)
        if (normalized) excluded.add(normalized)
      }
    }

    if (failedId) this.#invalidateQuotaCache?.(failedId)

    const snap = this.#accounts.snapshot()
    // Коалесцирование параллельных 429: если другой запрос уже переключил активный аккаунт, используем его.
    if (failedId && snap.activeAccountId && snap.activeAccountId !== failedId && !excluded.has(snap.activeAccountId)) {
      const activeRow = snap.accounts.find((row) => row.id === snap.activeAccountId && !row.system && row.ready)
      if (activeRow) {
        this.#log?.info(
          `antigravity-acp: квота модели ${request.model} исчерпана на ${failedId}; `
          + `используем уже переключённый активный аккаунт «${activeRow.alias}» (${activeRow.id})`,
        )
        return {
          fromAccountId: failedId,
          toAccountId: activeRow.id,
          toAlias: activeRow.alias,
          ...(activeRow.email ? { toEmail: activeRow.email } : {}),
          coalesced: true,
        }
      }
    }

    const candidates = snap.accounts.filter((row) => !row.system && row.ready && !excluded.has(row.id))
    if (candidates.length === 0) {
      this.#log?.info(
        `antigravity-acp: квота модели ${request.model} исчерпана (аккаунт ${failedId ?? 'unknown'}); `
        + 'подходящих резервных аккаунтов не найдено',
      )
      return undefined
    }

    const activeBeforeFetch = snap.activeAccountId
    const fetched = await Promise.all(
      candidates.map(async (account, index) => {
        let snapshot: QuotaSnapshot
        try {
          snapshot = await withAbort(
            this.#fetchQuota(account.id, { force: true }),
            request.signal,
            'Запрос квоты при автопереключении отменён',
          )
        } catch (error) {
          snapshot = {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            error: {
              code: 'request-failed',
              message: error instanceof Error ? error.message : String(error),
            },
          }
        }
        return { account, index, snapshot }
      }),
    )

    if (request.signal?.aborted) return undefined

    // Если за время опроса квот пользователь вручную активировал другой подходящий аккаунт — уважаем его выбор.
    const latestSnap = this.#accounts.snapshot()
    if (latestSnap.activeAccountId && latestSnap.activeAccountId !== activeBeforeFetch && !excluded.has(latestSnap.activeAccountId)) {
      const latestRow = latestSnap.accounts.find((row) => row.id === latestSnap.activeAccountId && !row.system && row.ready)
      if (latestRow) {
        this.#log?.info(
          `antigravity-acp: во время опроса квот активный аккаунт уже сменён на «${latestRow.alias}» (${latestRow.id}); используем его`,
        )
        return {
          ...(failedId ? { fromAccountId: failedId } : {}),
          toAccountId: latestRow.id,
          toAlias: latestRow.alias,
          ...(latestRow.email ? { toEmail: latestRow.email } : {}),
          coalesced: true,
        }
      }
    }

    const liveAccounts = new Set(
      latestSnap.accounts.filter((row) => !row.system && row.ready).map((row) => row.id),
    )

    const usable: Array<{ account: AccountView; assessment: ModelQuotaAssessment; index: number }> = []
    for (const item of fetched) {
      if (!liveAccounts.has(item.account.id)) continue
      const resolved = this.#accounts.resolve(item.account.id)
      const treatExpiredAsUnknown = resolved ? this.#isNativeCliOnly(resolved.home) : false
      const assessment = evaluateModelQuota(item.snapshot, request.model, { treatExpiredAsUnknown })
      if (isQuotaCandidateUsable(assessment)) {
        usable.push({ account: item.account, assessment, index: item.index })
      }
    }

    if (usable.length === 0) {
      this.#log?.info(
        `antigravity-acp: квота модели ${request.model} исчерпана (аккаунт ${failedId ?? 'unknown'}); `
        + `среди ${candidates.length} резервных аккаунтов нет доступной квоты`,
      )
      return undefined
    }

    usable.sort(compareQuotaCandidates)
    const best = usable[0]!
    this.#accounts.activate(best.account.id)
    const pctText = best.assessment.remainingPct !== undefined
      ? `, остаток ${Math.round(best.assessment.remainingPct)}%`
      : ', точный остаток неизвестен (резервный перебор)'
    this.#log?.info(
      `antigravity-acp: квота модели ${request.model} исчерпана (аккаунт ${failedId ?? 'unknown'}); `
      + `выполнено автопереключение на «${best.account.alias}» (${best.account.id}${pctText})`,
    )

    return {
      ...(failedId ? { fromAccountId: failedId } : {}),
      toAccountId: best.account.id,
      toAlias: best.account.alias,
      ...(best.account.email ? { toEmail: best.account.email } : {}),
      ...(best.assessment.remainingPct !== undefined ? { remainingPct: best.assessment.remainingPct } : {}),
      coalesced: false,
    }
  }
}
