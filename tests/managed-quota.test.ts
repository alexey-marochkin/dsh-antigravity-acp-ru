import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CODE_ASSIST_BASE_URL, fetchManagedQuotaSnapshot } from '../src/auth/code-assist.js'
import { OAUTH_TOKEN_URL } from '../src/auth/oauth-client.js'
import { ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME, cliTokenPathFor, ensureAcpCredentials } from '../src/auth/token-store.js'

const now = () => Date.UTC(2026, 0, 1)
const env = { AGY_OAUTH_CLIENT_ID: 'legacy-id', AGY_OAUTH_CLIENT_SECRET: 'legacy-secret' }
const native = {
  type: 'authorized_user', token: 'profile-access', expiry: '2026-01-02T00:00:00Z', refresh_token: 'profile-refresh',
  client_id: 'profile-id', client_secret: 'profile-secret', token_uri: 'https://untrusted.invalid/token',
}
let home: string, acpFile: string, cliFile: string
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'agy-managed-quota-'))
  acpFile = join(home, ...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME)
  cliFile = cliTokenPathFor(home)
})
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

// Записывает поддельные credentials только во временный профиль данного теста.
async function put(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(data))
}

// Сеть заменена целиком: фиксируем точные адреса, заголовки и форму refresh.
function mockHttp(rejectFirstToken = false) {
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    if (url === OAUTH_TOKEN_URL) return Response.json({ access_token: 'refreshed-access' })
    if (url === `${CODE_ASSIST_BASE_URL}:loadCodeAssist`) {
      if (rejectFirstToken && new Headers(init?.headers).get('authorization') === 'Bearer profile-access') {
        return new Response(null, { status: 401 })
      }
      return Response.json({ cloudaicompanionProject: 'fake-project' })
    }
    if (url === `${CODE_ASSIST_BASE_URL}:retrieveUserQuotaSummary`) return Response.json({ groups: [] })
    throw new Error('Неожиданный адрес HTTP-запроса')
  })
  return fetchImpl
}

describe('HTTP-квота управляемого профиля', () => {
  it.each([false, true])('использует token-строку из ACP (старый файл рядом: %s)', async (legacyPresent) => {
    await put(acpFile, native)
    if (legacyPresent) await put(cliFile, { token: { access_token: 'other-access' } })
    const fetchImpl = mockHttp()
    const result = await fetchManagedQuotaSnapshot(home, { fetchImpl, now, env })
    expect(result.status).toBe('ok')
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${CODE_ASSIST_BASE_URL}:loadCodeAssist`, `${CODE_ASSIST_BASE_URL}:retrieveUserQuotaSummary`,
    ])
    for (const [, init] of fetchImpl.mock.calls) expect(new Headers(init?.headers).get('authorization')).toBe('Bearer profile-access')
  })

  it.each([false, true])('обновляет токен клиентом этого ACP, только в памяти (после 401: %s)', async (after401) => {
    const credential = { ...native, expiry: after401 ? native.expiry : '2025-01-01T00:00:00Z' }
    await put(acpFile, credential)
    const fetchImpl = mockHttp(after401)
    const result = await fetchManagedQuotaSnapshot(home, { fetchImpl, now, env })
    expect(result.status).toBe('ok')
    const tokenCalls = fetchImpl.mock.calls.filter(([url]) => url === OAUTH_TOKEN_URL)
    expect(tokenCalls).toHaveLength(1)
    expect(Object.fromEntries(new URLSearchParams(String(tokenCalls[0]![1]?.body)))).toEqual({
      grant_type: 'refresh_token', refresh_token: native.refresh_token, client_id: native.client_id, client_secret: native.client_secret,
    })
    expect(new Headers(fetchImpl.mock.calls.at(-1)?.[1]?.headers).get('authorization')).toBe('Bearer refreshed-access')
    expect(await readFile(acpFile, 'utf8')).toBe(JSON.stringify(credential))
  })

  it('поддерживает legacy-файл без ACP, обновляя его токен настроенным клиентом', async () => {
    await put(cliFile, { token: { refresh_token: 'legacy-refresh' } })
    const fetchImpl = mockHttp()
    expect((await fetchManagedQuotaSnapshot(home, { fetchImpl, now, env })).status).toBe('ok')
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe(OAUTH_TOKEN_URL)
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toMatchObject({
      client_id: env.AGY_OAUTH_CLIENT_ID, client_secret: env.AGY_OAUTH_CLIENT_SECRET, refresh_token: 'legacy-refresh',
    })
  })

  it('без обоих файлов проверяет только каталог профиля, без keyring и HTTP', async () => {
    const homedir = vi.fn(() => join(home, 'must-not-be-read'))
    const readKeyring = vi.fn(async () => ({ status: 'not-found' as const }))
    const readFileImpl = vi.fn((file: string) => readFile(file, 'utf8'))
    const fetchImpl = mockHttp()
    const result = await fetchManagedQuotaSnapshot(home, { homedir, readKeyring, fetchImpl, readFileImpl, env })
    expect(result.error?.code).toBe('token-missing')
    expect(readFileImpl.mock.calls.flat()).toEqual([acpFile, cliFile])
    expect(homedir).not.toHaveBeenCalled()
    expect(readKeyring).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('не подменяет повреждённый ACP старой сессией CLI', async () => {
    await put(acpFile, {})
    await put(cliFile, { access_token: 'other-access' })
    const fetchImpl = mockHttp()
    expect((await fetchManagedQuotaSnapshot(home, { fetchImpl, env })).error?.code).toBe('storage')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('не смешивает частичную пару ACP с настроенным клиентом legacy', async () => {
    await put(acpFile, { ...native, token: null, client_secret: null })
    const fetchImpl = mockHttp()
    const result = await fetchManagedQuotaSnapshot(home, { fetchImpl, env })
    expect(result.error?.code).toBe('storage')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('делит одно тихое обновление между квотой и чатом', async () => {
    await put(acpFile, { ...native, expiry: '2025-01-01T00:00:00Z' })
    const http = mockHttp()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (url === OAUTH_TOKEN_URL) {
        await gate
        return Response.json({ access_token: 'fresh', refresh_token: 'rotated' })
      }
      return http(url, init)
    })
    const quota = fetchManagedQuotaSnapshot(home, { now, fetchImpl })
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    const chat = ensureAcpCredentials({ homeDir: home, now, fetchImpl })
    release()
    expect((await chat).ready).toBe(true)
    expect(await quota).toMatchObject({ status: 'ok' })
    expect(fetchImpl.mock.calls.filter(([url]) => url === OAUTH_TOKEN_URL)).toHaveLength(1)
    expect(JSON.parse(await readFile(acpFile, 'utf8'))).toMatchObject({ refresh_token: 'rotated', token: 'fresh' })
  })

  it.each([429, 503, 400])('подавляет повторы после HTTP %d и затем пробует снова', async status => {
    await put(acpFile, { ...native, token: null })
    let time = now()
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: 'temporarily_unavailable', error_description: 'тайный-текст' }, { status })).mockImplementation(mockHttp())
    const deps = { fetchImpl, now: () => time }
    const first = await fetchManagedQuotaSnapshot(home, deps)
    expect(first.error?.code).toBe('transient')
    expect(first.error?.message).not.toContain('тайный-текст')
    expect((await ensureAcpCredentials({ homeDir: home, ...deps })).failureKind).toBe('transient')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    time += 5000
    expect((await ensureAcpCredentials({ homeDir: home, ...deps })).ready).toBe(true)
  })

  it('после invalid_grant оба пути блокируются и после перезапуска, до ручного входа', async () => {
    await put(acpFile, { ...native, token: null })
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: 'invalid_grant', error_description: 'тайный-текст' }, { status: 400 })).mockImplementation(mockHttp())
    expect((await fetchManagedQuotaSnapshot(home, { now, fetchImpl })).error?.code).toBe('invalid_grant')
    vi.resetModules()
    const { initializeAuthGuard, AUTH_GUARD_REL } = await import('../src/auth/refresh-guard.js')
    const { ensureAcpCredentials: afterRestart } = await import('../src/auth/token-store.js')
    const result = await afterRestart({ homeDir: home, now, fetchImpl })
    expect(result.failureKind).toBe('invalid_grant')
    expect(result.note).not.toContain('тайный-текст')
    expect(JSON.parse(await readFile(join(home, AUTH_GUARD_REL), 'utf8'))).toEqual({ blocked: true, generation: 'legacy' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    initializeAuthGuard(home)
    expect((await afterRestart({ homeDir: home, now, fetchImpl })).ready).toBe(true)
  })

  it('подготовка сессии обновляет устаревший ACP той же парой OAuth и сохраняет официальный URL', async () => {
    await put(acpFile, { ...native, expiry: '2025-01-01T00:00:00Z' })
    const fetchImpl = mockHttp()
    expect((await ensureAcpCredentials({ homeDir: home, now, env, fetchImpl })).ready).toBe(true)
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe(OAUTH_TOKEN_URL)
    expect(new URLSearchParams(String(init?.body)).get('client_id')).toBe(native.client_id)
    expect(JSON.parse(await readFile(acpFile, 'utf8'))).toMatchObject({
      client_id: native.client_id, client_secret: native.client_secret, refresh_token: native.refresh_token,
      token_uri: OAUTH_TOKEN_URL, token: 'refreshed-access',
    })
  })

  it('читает квоту профиля .native-cli по действующему токену и не обновляет его чужим OAuth-клиентом', async () => {
    const nativeCliFile = cliTokenPathFor(join(home, '.native-cli'))
    await put(nativeCliFile, { token: { access_token: 'native-access', refresh_token: 'native-refresh', expiry: '2026-01-02T00:00:00Z' } })
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      if (url === `${CODE_ASSIST_BASE_URL}:loadCodeAssist`) return Response.json({ cloudaicompanionProject: 'native-project', paidTier: { name: 'Pro' } })
      if (url === `${CODE_ASSIST_BASE_URL}:retrieveUserQuotaSummary`) return Response.json({ groups: [] })
      throw new Error('Неожиданный адрес HTTP-запроса')
    })

    const ok = await fetchManagedQuotaSnapshot(home, { fetchImpl, now, env })
    expect(ok).toMatchObject({ status: 'ok', plan: 'Pro' })
    expect(fetchImpl.mock.calls.some(([url]) => url === OAUTH_TOKEN_URL)).toBe(false)

    // Просроченный токен .native-cli возвращает token-expired без обращения к OAUTH_TOKEN_URL
    await put(nativeCliFile, { token: { access_token: 'expired-access', refresh_token: 'native-refresh', expiry: '2025-01-01T00:00:00Z' } })
    fetchImpl.mockClear()
    const expired = await fetchManagedQuotaSnapshot(home, { fetchImpl, now, env })
    expect(expired.status).toBe('error')
    expect(expired.error?.code).toBe('token-expired')
    expect(fetchImpl).not.toHaveBeenCalled()

    // При HTTP 401 от Code Assist для .native-cli также не вызывается refresh чужим клиентом
    await put(nativeCliFile, { token: { access_token: 'revoked-access', refresh_token: 'native-refresh', expiry: '2026-01-02T00:00:00Z' } })
    const fetch401 = vi.fn<typeof fetch>(async (url) => {
      if (url === `${CODE_ASSIST_BASE_URL}:loadCodeAssist`) return new Response(null, { status: 401 })
      throw new Error('Неожиданный адрес HTTP-запроса')
    })
    const unauthorized = await fetchManagedQuotaSnapshot(home, { fetchImpl: fetch401, now, env })
    expect(unauthorized.status).toBe('error')
    expect(unauthorized.error?.code).toBe('token-expired')
    expect(fetch401).toHaveBeenCalledTimes(1)
  })
})
