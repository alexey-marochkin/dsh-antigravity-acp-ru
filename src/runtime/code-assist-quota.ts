import { type QuotaAccessRequest, type QuotaCredential, quotaAccess } from '../auth/quota-access.js'
import { AGY_CLIENT_INFO } from '../protocol/acp-types.js'
import { asRecord, isRecord } from '../shared/guards.js'
import type { QuotaBucket, QuotaGroup, QuotaSnapshot } from '../shared/rpc-contract.js'
import { isRegionUnavailable } from './agy-usage.js'

const CODE_ASSIST = 'https://daily-cloudcode-pa.googleapis.com/v1internal'
const TIMEOUT_MS = 20_000
const errors = {
  acpOwner: ['token-missing', 'Google не подтвердил владельца браузерного входа ACP этой карточки.'],
  acpExpired: ['token-missing', 'Не удалось продлить браузерный вход ACP для квот. Вход чата не изменён.'],
  httpMissing: ['token-missing', 'В изолированном профиле нет действующего входа для чтения квот.'],
  httpExpired: ['token-missing', 'Срок действия входа истёк. После подключения к ACP обновите квоту.'],
  httpFailed: ['request-failed', 'Не удалось получить квоту Google Code Assist.'],
  httpForbidden: ['request-failed', 'Google отклонил запрос квоты этого аккаунта.'],
  httpInvalid: ['bad-response', 'Google Code Assist вернул неполные данные о квоте.'],
  regionUnavailable: ['region-unavailable', 'Google сообщил, что запрос квоты недоступен в текущем регионе.'],
} as const
type Failure = keyof typeof errors

// В ответах RPC нет данных из файла входа, текста HTTP-ошибки или заголовков транспорта.
function failure(reason: Failure): QuotaSnapshot {
  const [code, message] = errors[reason]
  return {
    status: 'error',
    groups: [],
    updatedAt: new Date().toISOString(),
    error: { code, message, messageKey: `rpc.quota.${reason}` },
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

// Поля API Code Assist отличаются от snake_case команды usage. Неизвестный остаток не равен нулю.
function parseBucket(bucket: Record<string, unknown>): QuotaBucket {
  const fraction = bucket.remainingFraction
  const amount =
    typeof bucket.remainingAmount === 'string' && /^\d+$/.test(bucket.remainingAmount)
      ? Number(bucket.remainingAmount)
      : bucket.remainingAmount
  const result: QuotaBucket = {
    name: text(bucket.displayName) ?? text(bucket.name) ?? text(bucket.bucketId) ?? '',
    disabled: bucket.disabled === true,
  }
  const window = text(bucket.window)
  const reset = text(bucket.resetTime)
  const detail = text(bucket.description)
  if (window) result.window = window
  if (reset) result.resetTime = reset
  if (detail) result.description = detail
  if (typeof fraction === 'number' && fraction >= 0 && fraction <= 1) {
    result.remainingFraction = fraction
    result.remainingPct = Math.round(fraction * 10000) / 100
  }
  if (typeof amount === 'number' && Number.isFinite(amount) && amount >= 0) result.remainingAmount = amount
  return result
}

function parseGroup(group: Record<string, unknown>): QuotaGroup {
  const id = text(group.groupId) ?? text(group.id)
  const description = text(group.description)
  const refs = Array.isArray(group.models) ? group.models : group.modelIds
  const models = Array.isArray(refs) ? [...new Set(refs.map(text).filter((value): value is string => !!value))] : []
  if (!Array.isArray(group.buckets) || !group.buckets.every(isRecord)) throw new TypeError('buckets')
  return {
    name: text(group.displayName) ?? text(group.name) ?? '',
    ...(id ? { id } : {}),
    ...(description ? { description } : {}),
    ...(models.length ? { models } : {}),
    buckets: group.buckets.map(parseBucket),
  }
}

// Одна попытка продления браузерного входа при 401. Не повторяем запросы при отказе по региону или через CLI.
export async function fetchCodeAssistQuota(request: QuotaAccessRequest): Promise<QuotaSnapshot> {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)])
  try {
    signal.throwIfAborted()
    const credential = await quotaAccess({ ...request, signal })
    if (typeof credential === 'string') return failure(credential)
    const result = await queryQuota(credential, request.fetchImpl, signal)
    if (result !== 'httpExpired' || !credential.renew) return typeof result === 'string' ? failure(result) : result
    const renewed = await credential.renew()
    if (typeof renewed === 'string') return failure(renewed)
    const retry = await queryQuota(renewed, request.fetchImpl, signal)
    return typeof retry === 'string' ? failure(retry) : retry
  } catch {
    return failure('httpFailed')
  }
}

// Получаем проект и его квоты под одним входом. После продления не используем прежний идентификатор проекта.
async function queryQuota(
  credential: QuotaCredential,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<QuotaSnapshot | Failure> {
  const post = async (
    method: 'loadCodeAssist' | 'retrieveUserQuotaSummary',
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown> | Failure> => {
    signal.throwIfAborted()
    if (!credential.current()) return 'httpMissing'
    const response = await fetchImpl(`${CODE_ASSIST}:${method}`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'User-Agent': `dsh-antigravity-acp-ru/${AGY_CLIENT_INFO.version}`,
        Authorization: `Bearer ${credential.access}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Accept-Encoding': 'gzip',
      },
      body: JSON.stringify(payload),
    })
    if (response.status === 401) {
      await response.body?.cancel()
      return 'httpExpired'
    }
    if (!response.ok) {
      if (response.status === 403) {
        const detail = await response.text()
        return isRegionUnavailable(detail) ? 'regionUnavailable' : 'httpForbidden'
      }
      await response.body?.cancel()
      return 'httpFailed'
    }
    const data: unknown = await response.json().catch(() => undefined)
    return isRecord(data) && !data.error ? data : 'httpInvalid'
  }
  const project = await post('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } })
  if (typeof project === 'string') return project
  const projectId = text(project.cloudaicompanionProject)
  if (!projectId) return 'httpInvalid'
  const summary = await post('retrieveUserQuotaSummary', { project: projectId })
  if (typeof summary === 'string') return summary
  signal.throwIfAborted()
  if (!credential.current()) return 'httpMissing'
  if (!Array.isArray(summary.groups) || !summary.groups.every(isRecord)) return 'httpInvalid'
  const plan = text(asRecord(project.paidTier)?.name) ?? text(asRecord(project.currentTier)?.name)
  try {
    return {
      status: 'ok',
      groups: summary.groups.map(parseGroup),
      updatedAt: new Date().toISOString(),
      ...(plan ? { plan } : {}),
    }
  } catch {
    return 'httpInvalid'
  }
}
