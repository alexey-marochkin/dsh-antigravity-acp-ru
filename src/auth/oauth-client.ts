/**
 * Google OAuth 2.0 клиент для браузерной авторизации Antigravity ACP:
 * PKCE S256, локальный loopback-сервер обратного вызова (127.0.0.1:51121),
 * разбор ручного URL перенаправления, обмен кода на токены, проверка владельца
 * и атомарное сохранение документа квот ACP (.gemini/antigravity-acp/acp_token.json).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { ANTIGRAVITY_CLIENT_ID, ANTIGRAVITY_CLIENT_SECRET } from '@cortexkit/antigravity-auth-core'
import { redactSensitiveText } from '../runtime/redact.js'
import { writeAtomicJson } from '../storage/atomic-fs.js'

export const OAUTH_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const OAUTH_USERINFO_URL = 'https://www.googleapis.com/oauth2/v1/userinfo'

export const OAUTH_CALLBACK_PORT = 51121
export const OAUTH_CALLBACK_PATH = '/oauth-callback'
export const OAUTH_REDIRECT_URI = `http://localhost:${OAUTH_CALLBACK_PORT}${OAUTH_CALLBACK_PATH}`

export const ACP_TOKEN_SUBPATH = ['.gemini', 'antigravity-acp', 'acp_token.json'] as const
export const ACP_SETTINGS_SUBPATH = ['.gemini', 'antigravity-acp', 'settings.json'] as const
export const AUTH_GUARD_FILENAME = '.dsh-auth-state.json'

/** Набор разрешений браузерного входа (без openid, чтобы избежать зависания нативного экрана согласия). */
export const LOGIN_SCOPES: readonly string[] = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
]

export const OAUTH_HTTP_TIMEOUT_MS = 20_000

export type OAuthFailureKind = 'invalid_grant' | 'transient'

export class OAuthFailure extends Error {
  readonly kind: OAuthFailureKind
  constructor(kind: OAuthFailureKind, message?: string) {
    super(
      message ??
        (kind === 'invalid_grant'
          ? 'Авторизация Google отозвана или код устарел.'
          : 'Ошибка обращения к серверу Google OAuth.'),
    )
    this.name = 'OAuthFailure'
    this.kind = kind
  }
}

export interface OAuthClientMeta {
  readonly clientId: string
  readonly clientSecret: string
}

/** Источник идентификатора OAuth-клиента: переопределение из окружения → @cortexkit/antigravity-auth-core. */
export function resolveOAuthClient(env: Readonly<Record<string, string | undefined>> = process.env): OAuthClientMeta {
  const envId = env.AGY_OAUTH_CLIENT_ID?.trim()
  const envSecret = env.AGY_OAUTH_CLIENT_SECRET?.trim()
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret }
  return { clientId: ANTIGRAVITY_CLIENT_ID, clientSecret: ANTIGRAVITY_CLIENT_SECRET }
}

export interface PkcePair {
  readonly verifier: string
  readonly challenge: string
}

export function generatePkce(): PkcePair {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

export interface AuthorizeUrlInput {
  readonly clientId: string
  readonly challenge: string
  readonly state: string
  readonly redirectUri?: string
}

export function buildAuthorizeUrl(input: AuthorizeUrlInput): string {
  const url = new URL(OAUTH_AUTHORIZE_URL)
  url.searchParams.set('client_id', input.clientId)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('redirect_uri', input.redirectUri ?? OAUTH_REDIRECT_URI)
  url.searchParams.set('scope', LOGIN_SCOPES.join(' '))
  url.searchParams.set('code_challenge', input.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('state', input.state)
  url.searchParams.set('access_type', 'offline')
  url.searchParams.set('prompt', 'select_account consent')
  return url.toString()
}

export interface TokenSet {
  readonly accessToken: string
  readonly refreshToken?: string
  readonly expiresAt?: number
}

interface TokenPayload {
  access_token?: unknown
  refresh_token?: unknown
  expires_in?: unknown
  error?: unknown
  error_description?: unknown
}

function tokenFailure(payload: TokenPayload | null, status: number): OAuthFailure {
  const kind: OAuthFailureKind =
    (status === 400 || status === 401) && payload?.error === 'invalid_grant' ? 'invalid_grant' : 'transient'
  return new OAuthFailure(kind)
}

function effectiveSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function postTokenEndpoint(
  body: URLSearchParams,
  options: {
    fetchImpl?: typeof fetch
    tokenUrl?: string
    timeoutMs?: number
    now?: () => number
    signal?: AbortSignal
  },
): Promise<TokenSet> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const url = options.tokenUrl ?? OAUTH_TOKEN_URL
  const timeoutMs = options.timeoutMs ?? OAUTH_HTTP_TIMEOUT_MS
  const now = options.now ?? Date.now
  options.signal?.throwIfAborted()
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      signal: effectiveSignal(options.signal, timeoutMs),
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new OAuthFailure('transient')
  }
  let payload: TokenPayload
  try {
    payload = (await response.json()) as TokenPayload
  } catch {
    throw new OAuthFailure('transient')
  }
  if (!response.ok) throw tokenFailure(payload, response.status)
  const accessToken = typeof payload?.access_token === 'string' ? payload.access_token.trim() : ''
  if (!accessToken || /\s/.test(accessToken)) throw new OAuthFailure('transient')
  const refreshToken =
    typeof payload.refresh_token === 'string' &&
    payload.refresh_token.trim() &&
    !/\s/.test(payload.refresh_token.trim())
      ? payload.refresh_token.trim()
      : undefined
  const expiresIn =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? payload.expires_in
      : undefined
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn === undefined ? {} : { expiresAt: now() + expiresIn * 1000 }),
  }
}

export async function exchangeCode(input: {
  code: string
  verifier: string
  client: OAuthClientMeta
  redirectUri?: string
  fetchImpl?: typeof fetch
  tokenUrl?: string
  timeoutMs?: number
  now?: () => number
  signal?: AbortSignal
}): Promise<TokenSet> {
  const body = new URLSearchParams({
    client_id: input.client.clientId,
    client_secret: input.client.clientSecret,
    code: input.code,
    code_verifier: input.verifier,
    grant_type: 'authorization_code',
    redirect_uri: input.redirectUri ?? OAUTH_REDIRECT_URI,
  })
  return postTokenEndpoint(body, input)
}

export async function refreshAccessToken(input: {
  refreshToken: string
  client: OAuthClientMeta
  fetchImpl?: typeof fetch
  tokenUrl?: string
  timeoutMs?: number
  now?: () => number
  signal?: AbortSignal
}): Promise<TokenSet> {
  const body = new URLSearchParams({
    client_id: input.client.clientId,
    client_secret: input.client.clientSecret,
    refresh_token: input.refreshToken,
    grant_type: 'refresh_token',
  })
  const tokens = await postTokenEndpoint(body, input)
  return {
    ...tokens,
    refreshToken: tokens.refreshToken ?? input.refreshToken,
  }
}

/** Возвращает подтверждённый адрес Google (verified_email === true) или undefined. */
export async function fetchVerifiedUserEmail(
  accessToken: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted()
  try {
    const response = await fetchImpl(OAUTH_USERINFO_URL, {
      redirect: 'error',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: effectiveSignal(signal, 10_000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return undefined
    }
    const payload = (await response.json()) as { email?: unknown; verified_email?: unknown }
    if (payload.verified_email !== true) return undefined
    const email = typeof payload.email === 'string' ? payload.email.trim() : ''
    return email && !/\s/.test(email) ? email : undefined
  } catch (error) {
    if (signal?.aborted) throw error
    return undefined
  }
}

/**
 * Атомарно записывает браузерные учётные данные для чтения квот ACP
 * (.gemini/antigravity-acp/acp_token.json + settings.json) и новое поколение
 * маркера разблокировки (.dsh-auth-state.json).
 */
export async function writeBrowserQuotaCredentials(
  rootDir: string,
  client: OAuthClientMeta,
  tokens: TokenSet,
): Promise<void> {
  if (!tokens.refreshToken) {
    throw new Error('Google не вернул refresh_token. Повторите вход через браузер и подтвердите доступ.')
  }
  const tokenPath = join(rootDir, ...ACP_TOKEN_SUBPATH)
  const settingsPath = join(rootDir, ...ACP_SETTINGS_SUBPATH)
  const guardPath = join(rootDir, AUTH_GUARD_FILENAME)
  await mkdir(dirname(tokenPath), { recursive: true, mode: 0o700 })
  await writeAtomicJson(
    tokenPath,
    {
      token: tokens.accessToken,
      refresh_token: tokens.refreshToken,
      token_uri: OAUTH_TOKEN_URL,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      scopes: [...LOGIN_SCOPES],
      ...(tokens.expiresAt === undefined ? {} : { expiry: new Date(tokens.expiresAt).toISOString() }),
    },
    0o600,
  )
  await writeAtomicJson(settingsPath, { auth: { type: 'oauth-personal' } }, 0o600)
  await writeAtomicJson(guardPath, { generation: randomUUID(), blocked: false }, 0o600)
}

/* ── Локальный HTTP-сервер обратного вызова и ручной разбор URL ─────────── */

export type CallbackRejectReason = 'cancelled' | 'timeout' | 'error'

export class CallbackRejected extends Error {
  readonly reason: CallbackRejectReason
  constructor(message: string, reason: CallbackRejectReason = 'error') {
    super(message)
    this.name = 'CallbackRejected'
    this.reason = reason
  }
}

export interface CallbackResult {
  readonly code: string
  readonly state: string
}

export interface CallbackListener {
  readonly port: number
  readonly result: Promise<CallbackResult>
  close(): Promise<void>
  cancel(reason?: string): void
}

// Страницы содержат только статические сообщения приложения, без значений из URL.
function callbackPage(title: string, message: string): string {
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><title>${title} — Antigravity</title><body style="font-family:system-ui;padding:24px"><h1>${title}</h1><p>${message}</p></body></html>`
}

export function startCallbackListener(options: {
  expectedState: string
  port?: number
  path?: string
  timeoutMs?: number
}): Promise<CallbackListener> {
  const path = options.path ?? OAUTH_CALLBACK_PATH
  const timeoutMs = options.timeoutMs ?? 300_000
  return new Promise((resolveListener, rejectListener) => {
    let listening = false
    let settled = false
    let resolveResult!: (value: CallbackResult) => void
    let rejectResult!: (error: Error) => void
    const result = new Promise<CallbackResult>((resolve, reject) => {
      resolveResult = resolve
      rejectResult = reject
    })
    result.catch(() => undefined)

    let timer: ReturnType<typeof setTimeout> | undefined
    const close = (): Promise<void> =>
      new Promise((done) => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        server.close(() => done())
        server.closeIdleConnections?.()
        server.closeAllConnections?.()
      })
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      rejectResult(error)
    }
    const succeed = (value: CallbackResult): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      resolveResult(value)
      setTimeout(() => {
        void close()
      }, 1_000).unref?.()
    }

    const handle = (request: IncomingMessage, response: ServerResponse): void => {
      response.setHeader('Cache-Control', 'no-store')
      response.setHeader('Referrer-Policy', 'no-referrer')
      const url = new URL(request.url ?? '/', 'http://localhost')
      if (url.pathname !== path) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('Страница не найдена.')
        return
      }
      const state = url.searchParams.get('state')
      if (!state || state !== options.expectedState) {
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end(
          'Ответ не соответствует текущей попытке входа. Используйте последнюю ссылку со вкладки «Аккаунты».',
        )
        return
      }
      const error = url.searchParams.get('error')
      if (error) {
        const message =
          error === 'access_denied' ? 'Приложению не предоставлен доступ.' : 'Google вернул ошибку авторизации.'
        response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', connection: 'close' })
        response.end(callbackPage(message, 'Вернитесь на вкладку «Аккаунты» в DeepSeek Harness, чтобы повторить вход.'))
        fail(new Error(message))
        return
      }
      const code = url.searchParams.get('code')
      if (!code) {
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('В ответе нет кода авторизации. Вернитесь на вкладку «Аккаунты» в DeepSeek Harness.')
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', connection: 'close' })
      response.end(
        callbackPage(
          'Ответ Google получен',
          'Результат сохранения аккаунта и возможные ошибки появятся на вкладке «Аккаунты» в DeepSeek Harness. Эту страницу можно закрыть.',
        ),
      )
      succeed({ code, state })
    }

    const portToBind = options.port ?? OAUTH_CALLBACK_PORT
    const server: Server = createServer(handle)
    server.once('error', (error) => {
      const err = error as NodeJS.ErrnoException
      const wrapped =
        err?.code === 'EADDRINUSE'
          ? new Error(
              `Порт ${portToBind} уже занят (EADDRINUSE). Закройте занимающую его программу или войдите по коду CLI.`,
            )
          : new Error(redactSensitiveText(error instanceof Error ? error.message : String(error)))
      if (!listening) rejectListener(wrapped)
      else fail(wrapped)
    })
    server.listen(portToBind, '127.0.0.1', () => {
      listening = true
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : portToBind
      timer = setTimeout(
        () => fail(new CallbackRejected('Истекло время ожидания авторизации в браузере.', 'timeout')),
        timeoutMs,
      )
      timer.unref?.()
      resolveListener({
        port,
        result,
        close,
        cancel: (reason = 'Вход отменён.') => {
          fail(new CallbackRejected(reason, 'cancelled'))
          void close()
        },
      })
    })
  })
}

export type ManualCallbackOutcome =
  { readonly ok: true; readonly code: string } | { readonly ok: false; readonly reason: string }

export function parseManualCallback(raw: string, expectedState: string): ManualCallbackOutcome {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, reason: 'Адрес обратного вызова пуст.' }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { ok: false, reason: 'Это не полный URL; вставьте всю строку из адресной строки браузера.' }
  }
  const error = url.searchParams.get('error')
  if (error) return { ok: false, reason: `Google вернул ошибку авторизации: ${redactSensitiveText(error)}` }
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  if (!code) {
    return { ok: false, reason: 'В адресе отсутствует параметр code; убедитесь, что скопирован URL после входа.' }
  }
  if (!state) {
    return { ok: false, reason: 'В адресе отсутствует параметр state; скопируйте полный адрес перенаправления.' }
  }
  if (state !== expectedState) {
    return {
      ok: false,
      reason: 'Параметр state не совпадает с текущей попыткой входа. Начните вход заново.',
    }
  }
  return { ok: true, code }
}
