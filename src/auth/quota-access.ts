import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isIsolationUnverified, NATIVE_CLI_SUBDIR } from '../accounts/isolation.js'
import { isContainedDir } from '../accounts/store.js'
import type { ResolvedAccount } from '../accounts/types.js'
import { CLI_TOKEN_SUBPATH, isSafeCliHome } from '../runtime/agy-paths.js'
import { asRecord, isRecord } from '../shared/guards.js'
import { writeAtomicJsonSync } from '../storage/atomic-fs.js'

const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const OWNER_URL = 'https://www.googleapis.com/oauth2/v1/userinfo'
const MAX_FILE_BYTES = 64 * 1024
const REFRESH_MARGIN_MS = 60_000
const DEFAULT_TOKEN_TTL_MS = 3_600_000

interface CachedBrowserAccess {
  readonly access: string
  readonly expiresAt: number
  readonly refreshToken: string
  readonly generation: string
}

const refreshedAccessCache = new Map<string, CachedBrowserAccess>()

export interface QuotaAccessRequest {
  accountsDir: string
  home: string
  profile?: ResolvedAccount['quotaProfile']
  signal: AbortSignal
  fetchImpl: typeof fetch
}

type AccessFailure = 'httpMissing' | 'httpExpired' | 'httpFailed' | 'acpOwner' | 'acpExpired'
export interface QuotaCredential {
  access: string
  current: () => boolean
  renew?: () => Promise<QuotaAccess>
}
type QuotaAccess = QuotaCredential | AccessFailure

// Вход 1.x хранит token строкой, а agy — объектом. Не принимаем пробелы в значениях OAuth.
function field(value: unknown): string | undefined {
  return typeof value === 'string' && value && !/\s/.test(value) ? value : undefined
}

// Не используем ссылку, изменённый файл или дескриптор, открытый после подмены пути.
function sameFile(a: Stats, b: Stats | undefined): boolean {
  return (
    !!b?.isFile() && b.nlink === 1 && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeMs === b.ctimeMs
  )
}

// Только отсутствие файла разрешает выбор следующего формата. Ошибка чтения не означает отсутствие.
function readDocument(accountsDir: string, path: string) {
  const safe = () => isContainedDir(accountsDir, dirname(path))
  if (!safe()) throw new Error('Недопустимый каталог входа')
  const before = lstatSync(path, { throwIfNoEntry: false })
  if (!before) return undefined
  if (!before.isFile() || before.nlink !== 1 || !before.size || before.size > MAX_FILE_BYTES) {
    throw new Error('Недопустимый файл входа')
  }
  const current = () => safe() && sameFile(before, lstatSync(path, { throwIfNoEntry: false }))
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!sameFile(before, fstatSync(fd)) || !current()) throw new Error('Файл входа заменён')
    const bytes = Buffer.alloc(before.size)
    try {
      if (readSync(fd, bytes) !== bytes.length || !current()) throw new Error('Файл входа изменился')
      const data: unknown = JSON.parse(bytes.toString('utf8'))
      if (!isRecord(data)) throw new Error('Некорректный формат входа')
      return { data, current }
    } finally {
      bytes.fill(0)
    }
  } finally {
    closeSync(fd)
  }
}

// Для браузерного входа оставляем минуту запаса, как в 1.2.13. Нативный вход продлевает только agy.
function usableAccess(data: Record<string, unknown>, marginMs: number): string | undefined {
  const token = asRecord(data.token) ?? data
  const expiry = token.expiry ?? token.expiry_date ?? data.expiry ?? data.expiry_date
  if (expiry !== undefined) {
    const until = typeof expiry === 'number' ? expiry : typeof expiry === 'string' ? Date.parse(expiry) : Number.NaN
    if (!Number.isFinite(until) || until <= Date.now() + marginMs) return undefined
  }
  return field(token.access_token) ?? field(token.token) ?? field(data.access_token)
}

// Вход 1.x и рабочий CLI могли сосуществовать. Проверяем владельца корневой записи до запроса квоты.
async function managedAccess(
  req: QuotaAccessRequest,
  doc: NonNullable<ReturnType<typeof readDocument>>,
  isolated: () => boolean,
  browserPath?: string,
): Promise<QuotaAccess> {
  const { signal, fetchImpl, accountsDir, profile } = req
  if (!profile?.email) return 'acpOwner'
  const email = profile.email.trim().toLowerCase()
  const guardPath = join(profile.root, '.dsh-auth-state.json')
  const guard = readDocument(accountsDir, guardPath)
  if (guard && (guard.data.blocked !== false || !field(guard.data.generation))) return 'acpExpired'
  const { data } = doc
  if (data.token_uri !== undefined && data.token_uri !== TOKEN_URL) return 'httpMissing'
  const current = () =>
    isolated() && doc.current() && (guard ? guard.current() : !lstatSync(guardPath, { throwIfNoEntry: false }))

  const generation = field(guard?.data.generation) ?? 'legacy'

  // Продление разрешено лишь клиенту, сохранённому вместе с этим входом. Адрес из файла не вызываем.
  const authorize = async (existing?: string, forceRefresh = false): Promise<QuotaAccess> => {
    let access = existing
    let replacement: string | undefined
    let refreshedUntil: number | undefined
    signal.throwIfAborted()
    if (!current()) return 'httpMissing'
    if (!access && !forceRefresh && browserPath) {
      const cached = refreshedAccessCache.get(browserPath)
      const refresh = field(data.refresh_token)
      if (
        cached &&
        cached.refreshToken === refresh &&
        cached.generation === generation &&
        cached.expiresAt > Date.now() + REFRESH_MARGIN_MS
      ) {
        access = cached.access
        existing = cached.access
      }
    }
    if (!access) {
      if (!browserPath) return 'httpExpired'
      refreshedAccessCache.delete(browserPath)
      const clientId = field(data.client_id)
      const secret = field(data.client_secret)
      const refresh = field(data.refresh_token)
      if (!clientId || !secret || !refresh || data.token_uri !== TOKEN_URL) return 'acpExpired'
      const response = await fetchImpl(TOKEN_URL, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: secret,
          refresh_token: refresh,
          grant_type: 'refresh_token',
        }).toString(),
      })
      const result = asRecord(await response.json().catch(() => undefined))
      signal.throwIfAborted()
      if (!current()) return 'httpMissing'
      // Отзыв относится только к сохранённому поколению. Сетевой сбой не блокирует следующий опрос.
      if (response.status === 400 && result?.error === 'invalid_grant') {
        writeAtomicJsonSync(guardPath, { generation, blocked: true })
        return 'acpExpired'
      }
      if (!response.ok || result?.error)
        return response.status === 400 || response.status === 401 ? 'acpExpired' : 'httpFailed'
      access = field(result?.access_token)
      if (!access) return 'httpFailed'
      replacement = field(result?.refresh_token)
      const expiresIn =
        typeof result?.expires_in === 'number' && Number.isFinite(result.expires_in) && result.expires_in > 0
          ? result.expires_in * 1000
          : DEFAULT_TOKEN_TTL_MS
      refreshedUntil = Date.now() + expiresIn
    }
    signal.throwIfAborted()
    if (!current()) return 'httpMissing'
    const info = await fetchImpl(OWNER_URL, {
      redirect: 'error',
      signal,
      headers: { Authorization: `Bearer ${access}`, Accept: 'application/json' },
    })
    if (!info.ok) {
      await info.body?.cancel()
      if (browserPath) refreshedAccessCache.delete(browserPath)
      if (info.status === 401) return existing ? authorize(undefined, true) : 'acpExpired'
      return 'httpFailed'
    }
    const user = asRecord(await info.json())
    if (user?.verified_email !== true || field(user.email)?.toLowerCase() !== email) {
      if (browserPath) refreshedAccessCache.delete(browserPath)
      return 'acpOwner'
    }
    signal.throwIfAborted()
    if (!current()) return 'httpMissing'
    // Как в 1.x, обычное продление остаётся в памяти. При ротации меняем только документ ACP.
    if (browserPath && replacement && replacement !== data.refresh_token) {
      writeAtomicJsonSync(browserPath, { ...data, refresh_token: replacement })
      const rotated = readDocument(accountsDir, browserPath)
      if (!rotated || rotated.data.refresh_token !== replacement) return 'httpMissing'
      doc = rotated
    }
    if (browserPath && refreshedUntil !== undefined) {
      const activeRefresh = field(doc.data.refresh_token)
      if (activeRefresh) {
        refreshedAccessCache.set(browserPath, {
          access,
          expiresAt: refreshedUntil,
          refreshToken: activeRefresh,
          generation,
        })
      }
    }
    return {
      access,
      current,
      renew:
        browserPath && existing
          ? () => {
              refreshedAccessCache.delete(browserPath)
              return authorize(undefined, true)
            }
          : undefined,
    }
  }
  return authorize(usableAccess(data, REFRESH_MARGIN_MS))
}

/** Проверяет, настроен ли и не заблокирован ли браузерный OAuth для чтения квот ACP в корне карточки. */
export function hasUsableBrowserQuotaAuth(accountsDir: string, rootDir: string): boolean {
  try {
    if (!isContainedDir(accountsDir, rootDir)) return false
    const guardPath = join(rootDir, '.dsh-auth-state.json')
    const guard = readDocument(accountsDir, guardPath)
    if (guard && (guard.data.blocked !== false || !field(guard.data.generation))) return false
    const browser = readDocument(accountsDir, join(rootDir, '.gemini', 'antigravity-acp', 'acp_token.json'))
    if (!browser) return false
    const { data } = browser
    return !!(
      field(data.client_id) &&
      field(data.client_secret) &&
      field(data.refresh_token) &&
      data.token_uri === TOKEN_URL
    )
  } catch {
    return false
  }
}

// Корень берём из реестра, а не вычисляем из HOME чата. Не ищем входы в системном профиле.
export async function quotaAccess(req: QuotaAccessRequest): Promise<QuotaAccess> {
  const { accountsDir, home, profile } = req
  const root = profile?.root ?? home
  const isolated = () =>
    isContainedDir(accountsDir, root) &&
    (root === home || join(root, NATIVE_CLI_SUBDIR) === home) &&
    isContainedDir(accountsDir, home) &&
    isSafeCliHome(home) &&
    !isIsolationUnverified(home) &&
    (basename(home) !== NATIVE_CLI_SUBDIR || !isIsolationUnverified(dirname(home)))
  try {
    if (!isolated()) return 'httpMissing'
    if (profile) {
      const path = join(root, '.gemini', 'antigravity-acp', 'acp_token.json')
      const browser = readDocument(accountsDir, path)
      if (browser) return managedAccess(req, browser, isolated, path)
      if (root !== home) {
        const legacy = readDocument(accountsDir, join(root, ...CLI_TOKEN_SUBPATH))
        if (legacy) return managedAccess(req, legacy, isolated)
      }
    }
    const native = readDocument(accountsDir, join(home, ...CLI_TOKEN_SUBPATH))
    if (!native) return 'httpMissing'
    const access = usableAccess(native.data, 20_000)
    return access ? { access, current: () => isolated() && native.current() } : 'httpExpired'
  } catch {
    return 'httpMissing'
  }
}
