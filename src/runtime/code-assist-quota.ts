import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isIsolationUnverified, NATIVE_CLI_SUBDIR } from '../accounts/isolation.js'
import { isContainedDir } from '../accounts/store.js'
import { AGY_CLIENT_INFO } from '../protocol/acp-types.js'
import { asRecord, isRecord } from '../shared/guards.js'
import type { QuotaBucket, QuotaGroup, QuotaSnapshot } from '../shared/rpc-contract.js'
import { CLI_TOKEN_SUBPATH, isSafeCliHome } from './agy-paths.js'
import { isRegionUnavailable } from './agy-usage.js'

const CODE_ASSIST = 'https://daily-cloudcode-pa.googleapis.com/v1internal'
const TIMEOUT_MS = 20_000
const MAX_FILE_BYTES = 64 * 1024
const errors = {
  httpMissing: ['token-missing', 'В изолированном профиле нет действующего входа для чтения квот.'],
  httpExpired: ['token-missing', 'Срок действия входа истёк. После подключения к ACP обновите квоту.'],
  httpFailed: ['request-failed', 'Не удалось получить квоту Google Code Assist.'],
  httpForbidden: ['request-failed', 'Google отклонил запрос квоты этого аккаунта.'],
  httpInvalid: ['bad-response', 'Google Code Assist вернул неполные данные о квоте.'],
  regionUnavailable: ['region-unavailable', 'Google сообщил, что запрос квоты недоступен в текущем регионе.'],
} as const
type Failure = keyof typeof errors

interface CodeAssistRequest {
  accountsDir: string
  home: string
  signal: AbortSignal
  fetchImpl: typeof fetch
}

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

// Используем только действующий access token выбранного CLI-профиля. Обновление входа — задача самого agy.
function readAccess(accountsDir: string, home: string): { access: string } | { error: Failure } {
  if (
    !isContainedDir(accountsDir, home) ||
    !isSafeCliHome(home) ||
    isIsolationUnverified(home) ||
    (basename(home) === NATIVE_CLI_SUBDIR && isIsolationUnverified(dirname(home)))
  )
    return { error: 'httpMissing' }
  const path = join(home, ...CLI_TOKEN_SUBPATH)
  const before = lstatSync(path, { throwIfNoEntry: false })
  if (!before?.isFile() || before.nlink !== 1 || !before.size || before.size > MAX_FILE_BYTES)
    return { error: 'httpMissing' }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.dev !== before.dev ||
      stat.ino !== before.ino ||
      stat.size !== before.size
    )
      return { error: 'httpMissing' }
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes) !== stat.size || !isContainedDir(accountsDir, home) || !isSafeCliHome(home))
      return { error: 'httpMissing' }
    const current = lstatSync(path, { throwIfNoEntry: false })
    if (
      !current?.isFile() ||
      current.ino !== stat.ino ||
      current.dev !== stat.dev ||
      current.ctimeMs !== stat.ctimeMs ||
      current.size !== stat.size
    )
      return { error: 'httpMissing' }
    const data: unknown = JSON.parse(bytes.toString('utf8'))
    if (!isRecord(data)) return { error: 'httpMissing' }
    const token = asRecord(data.token) ?? data
    const access = text(token.access_token) ?? text(token.token) ?? text(data.access_token)
    if (!access || /\s/.test(access)) return { error: 'httpMissing' }
    const expiry = token.expiry ?? token.expiry_date ?? data.expiry ?? data.expiry_date
    if (expiry !== undefined) {
      const expiresAt =
        typeof expiry === 'number' ? expiry : typeof expiry === 'string' ? Date.parse(expiry) : Number.NaN
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() + TIMEOUT_MS) return { error: 'httpExpired' }
    }
    return { access }
  } finally {
    closeSync(fd)
  }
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

// Два фиксированных адреса прежнего канала DevOS. Не следуем за перенаправлениями и не повторяем отказы через CLI.
export async function fetchCodeAssistQuota({
  accountsDir,
  home,
  signal,
  fetchImpl,
}: CodeAssistRequest): Promise<QuotaSnapshot> {
  if (signal.aborted) return failure('httpFailed')
  let credential: ReturnType<typeof readAccess>
  try {
    credential = readAccess(accountsDir, home)
  } catch {
    return failure('httpMissing')
  }
  if ('error' in credential) return failure(credential.error)
  const access = credential.access
  const limit = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
  const post = async (
    method: 'loadCodeAssist' | 'retrieveUserQuotaSummary',
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown> | Failure> => {
    limit.throwIfAborted()
    const response = await fetchImpl(`${CODE_ASSIST}:${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: limit,
      headers: {
        'User-Agent': `dsh-antigravity-acp-ru/${AGY_CLIENT_INFO.version}`,
        Authorization: `Bearer ${access}`,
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
  try {
    const project = await post('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } })
    if (typeof project === 'string') return failure(project)
    const projectId = text(project.cloudaicompanionProject)
    if (!projectId) return failure('httpInvalid')
    const summary = await post('retrieveUserQuotaSummary', { project: projectId })
    if (typeof summary === 'string') return failure(summary)
    if (limit.aborted) return failure('httpFailed')
    if (!Array.isArray(summary.groups) || !summary.groups.every(isRecord)) return failure('httpInvalid')
    const plan = text(asRecord(project.paidTier)?.name) ?? text(asRecord(project.currentTier)?.name)
    try {
      return {
        status: 'ok',
        groups: summary.groups.map(parseGroup),
        updatedAt: new Date().toISOString(),
        ...(plan ? { plan } : {}),
      }
    } catch {
      return failure('httpInvalid')
    }
  } catch {
    return failure('httpFailed')
  }
}
