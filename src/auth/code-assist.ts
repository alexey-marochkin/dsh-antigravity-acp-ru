/**
 * Cloud Code Assist HTTP 套餐额度取数（`loadCodeAssist` → `retrieveUserQuotaSummary`）。
 *
 * Квота профиля использует его ACP credentials; при ротации refresh_token сохраняется новый ключ.
 * 线身份头复用 `@cortexkit/antigravity-auth-core` 的 `buildAntigravityHarnessBootstrapHeaders`。
 */
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { buildAntigravityHarnessBootstrapHeaders } from '@cortexkit/antigravity-auth-core'
import { resolveNativeCliHome } from '../accounts/credential-commit.js'
import type { QuotaErrorCode, QuotaGroup, QuotaSnapshot } from '../shared/rpc-contract.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { refreshAccessToken } from './oauth-client.js'
import { assertRefreshAllowed, AuthFailure, checkGeneration } from './refresh-guard.js'
import { cliTokenPathFor, isTokenUsable, managedRefreshClient, parseTokenState, readCliTokenDetail, readManagedCredentials, refreshManaged } from './token-store.js'
import type { KeyringReader, ManagedCredentials } from './token-store.js'

export const CODE_ASSIST_BASE_URL = 'https://daily-cloudcode-pa.googleapis.com/v1internal'
export const QUOTA_CACHE_MS = 300_000
export const QUOTA_HTTP_TIMEOUT_MS = 20_000

export class QuotaError extends Error {
  constructor(
    readonly code: QuotaErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message)
    this.name = 'QuotaError'
  }
}

export interface CodeAssistProject {
  projectId: string
  plan?: string
}

export interface CodeAssistDeps {
  fetchImpl?: typeof fetch
  readFileImpl?: (path: string) => Promise<string>
  /** 仅系统账号传入：在 CLI token 文件缺失时只读回退系统钥匙串。 */
  readKeyring?: KeyringReader
  env?: Readonly<Record<string, string | undefined>>
  now?: () => number
  homedir?: () => string
  baseUrl?: string
  tokenUrl?: string
  httpTimeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function firstString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out.length > 0 ? out : undefined
}

function normalizeFraction(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return undefined
  return value
}

function effectiveTimeoutMs(deps: CodeAssistDeps): number {
  return deps.httpTimeoutMs !== undefined && deps.httpTimeoutMs > 0 ? deps.httpTimeoutMs : QUOTA_HTTP_TIMEOUT_MS
}

function describeRequestError(method: string, error: unknown, deps: CodeAssistDeps): string {
  const timeoutMs = effectiveTimeoutMs(deps)
  if (error instanceof Error && error.name === 'TimeoutError') {
    const label = timeoutMs >= 1_000 ? `${Math.round(timeoutMs / 1_000)} с` : `${timeoutMs} мс`
    return `Запрос ${method} не завершился за ${label}; проверьте сеть или настройки прокси`
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return `Запрос ${method} был прерван до завершения`
  }
  return `Ошибка запроса ${method}: ${redactSensitiveText(error instanceof Error ? error.message : String(error))}`
}

async function postCodeAssist(
  method: string,
  payload: Record<string, unknown>,
  accessToken: string,
  deps: CodeAssistDeps,
): Promise<Record<string, unknown>> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch
  const base = (deps.baseUrl ?? CODE_ASSIST_BASE_URL).replace(/\/+$/, '')
  const headers: Record<string, string> = {
    ...buildAntigravityHarnessBootstrapHeaders(accessToken),
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  let response: Response
  try {
    response = await fetchImpl(`${base}:${method}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(effectiveTimeoutMs(deps)),
    })
  } catch (error) {
    throw new QuotaError('request-failed', describeRequestError(method, error, deps))
  }
  if (!response.ok) {
    throw new QuotaError('request-failed', `Ошибка ${method} (HTTP ${response.status})`, response.status)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new QuotaError('bad-response', 'Ответ не является корректным JSON')
  }
  return isRecord(body) ? body : {}
}

export async function loadCodeAssist(accessToken: string, deps: CodeAssistDeps = {}): Promise<CodeAssistProject> {
  const payload = await postCodeAssist('loadCodeAssist', { metadata: { ideType: 'ANTIGRAVITY' } }, accessToken, deps)
  const projectId = typeof payload.cloudaicompanionProject === 'string' ? payload.cloudaicompanionProject : ''
  if (!projectId) {
    throw new QuotaError('bad-response', 'loadCodeAssist не вернул cloudaicompanionProject')
  }
  const plan = [payload.paidTier, payload.currentTier]
    .map((tier) => (isRecord(tier) && typeof tier.name === 'string' ? tier.name : undefined))
    .find((name) => name)
  return { projectId, ...(plan ? { plan } : {}) }
}

export function parseQuotaSummary(raw: unknown): QuotaGroup[] {
  const root = isRecord(raw) ? raw : {}
  const rawGroups = Array.isArray(root.groups) ? root.groups : []
  return rawGroups.filter(isRecord).map((group) => {
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : []
    const id = firstString(group.groupId) ?? firstString(group.id)
    const desc = firstString(group.description)
    const models = stringArray(group.models) ?? stringArray(group.modelIds)
    return {
      ...(id ? { id } : {}),
      name: firstString(group.displayName) ?? 'Квота',
      ...(desc ? { description: desc } : {}),
      ...(models ? { models } : {}),
      buckets: rawBuckets.filter(isRecord).map((bucket) => {
        const fraction = normalizeFraction(bucket.remainingFraction)
        const bDesc = firstString(bucket.description)
        const win = firstString(bucket.window)
        const reset = firstString(bucket.resetTime)
        return {
          name: firstString(bucket.displayName) ?? firstString(bucket.bucketId) ?? 'Квота',
          ...(bDesc ? { description: bDesc } : {}),
          ...(win ? { window: win } : {}),
          ...(fraction === undefined ? {} : { remainingFraction: fraction, remainingPct: Math.round(fraction * 10000) / 100 }),
          ...(reset ? { resetTime: reset } : {}),
          disabled: bucket.disabled === true,
        }
      }),
    }
  })
}

function failure(updatedAt: string, code: QuotaErrorCode, message: string): QuotaSnapshot {
  return { status: 'error', updatedAt, groups: [], error: { code, message: redactSensitiveText(message) } }
}

// Использует клиент того же источника credentials и не записывает ответ на диск.
async function refreshInMemory(credentials: ManagedCredentials, deps: CodeAssistDeps): Promise<string> {
  const { state } = credentials
  if (!state.refreshToken) {
    throw new QuotaError('token-expired', 'Срок действия access token истёк, а в сессии отсутствует refresh_token — войдите заново')
  }
  try {
    const refreshed = await refreshAccessToken({
      refreshToken: state.refreshToken,
      client: managedRefreshClient(credentials, deps.env),
      fetchImpl: deps.fetchImpl,
      tokenUrl: deps.tokenUrl,
      timeoutMs: effectiveTimeoutMs(deps),
      now: deps.now,
    })
    return refreshed.accessToken
  } catch (error) {
    throw new QuotaError('refresh-failed', error instanceof Error ? error.message : String(error))
  }
}

async function queryQuotaWithToken(accessToken: string, updatedAt: string, deps: CodeAssistDeps): Promise<QuotaSnapshot> {
  const project = await loadCodeAssist(accessToken, deps)
  const summary = await postCodeAssist('retrieveUserQuotaSummary', { project: project.projectId }, accessToken, deps)
  return {
    status: 'ok',
    updatedAt,
    ...(project.plan ? { plan: project.plan } : {}),
    groups: parseQuotaSummary(summary),
  }
}

// Читает квоту переданного профиля; системные HOME и keyring не входят в поиск.
export function fetchManagedQuotaSnapshot(home: string, deps: CodeAssistDeps = {}): Promise<QuotaSnapshot> {
  let generation: string
  let nativeCliOnly = false
  return quotaSnapshot(deps, async () => {
    generation = assertRefreshAllowed(home, (deps.now ?? Date.now)())
    const credentials = await readManagedCredentials(home, deps.readFileImpl)
    checkGeneration(home, generation)
    if (credentials) return credentials
    if (!isAbsolute(home)) return undefined
    let nativeHome: string | undefined
    try {
      nativeHome = resolveNativeCliHome(home)
    } catch {
      throw new AuthFailure('storage')
    }
    if (!nativeHome) return undefined
    nativeCliOnly = true
    const readText = deps.readFileImpl ?? (async (file: string) => readFileSync(file, 'utf8'))
    try {
      const raw = await readText(cliTokenPathFor(nativeHome))
      const state = parseTokenState(JSON.parse(raw))
      if (!state.accessToken && !state.refreshToken) throw new AuthFailure('storage')
      return { source: 'cli', state }
    } catch (error) {
      if (error instanceof AuthFailure) throw error
      throw new AuthFailure('storage')
    }
  }, async credentials => {
    if (nativeCliOnly) {
      throw new QuotaError('token-expired', 'Срок действия токена официального CLI для просмотра квоты истёк; выполните запрос в чате или войдите заново через официальный CLI.')
    }
    return (await refreshManaged(home, generation, credentials, { ...deps, timeoutMs: effectiveTimeoutMs(deps) })).accessToken
  })
}

// Старый интерфейс чтения CLI; изолированные профили его не вызывают.
export function fetchQuotaSnapshot(deps: CodeAssistDeps = {}): Promise<QuotaSnapshot> {
  return quotaSnapshot(deps, async () => {
    const home = deps.homedir?.()
    if (!home) return undefined
    const detail = await readCliTokenDetail(home, deps)
    if (detail.keyringStatus === 'denied' && !detail.state) {
      throw new QuotaError('token-missing', 'Не удалось прочитать сессию официального CLI из системной связки ключей (она заблокирована или нет разрешения). Разблокируйте её или используйте «Добавить аккаунт»')
    }
    return detail.state && { source: 'cli', state: detail.state }
  })
}

// И при истечении срока, и после отказа HTTP запрашивает refresh у того же OAuth-клиента.
async function quotaSnapshot(
  deps: CodeAssistDeps,
  readCredentials: () => Promise<ManagedCredentials | undefined>,
  refresh = (credentials: ManagedCredentials) => refreshInMemory(credentials, deps),
): Promise<QuotaSnapshot> {
  const now = deps.now ?? Date.now
  const updatedAt = new Date(now()).toISOString()
  try {
    const credentials = await readCredentials()
    if (!credentials || (!credentials.state.accessToken && !credentials.state.refreshToken)) {
      return failure(updatedAt, 'token-missing', 'Данные входа профиля недоступны. Войдите в профиль заново.')
    }
    const { state } = credentials
    const accessToken = isTokenUsable(state, now())
      ? (state.accessToken as string)
      : await refresh(credentials)

    try {
      return await queryQuotaWithToken(accessToken, updatedAt, deps)
    } catch (error) {
      if (error instanceof QuotaError && error.code === 'request-failed' && (error.status === 401 || error.status === 403)) {
        const freshToken = await refresh(credentials)
        return await queryQuotaWithToken(freshToken, updatedAt, deps)
      }
      throw error
    }
  } catch (error) {
    const code: QuotaErrorCode = error instanceof AuthFailure ? error.kind : error instanceof QuotaError ? error.code : 'request-failed'
    const message = error instanceof Error ? error.message : String(error)
    return failure(updatedAt, code, message)
  }
}
