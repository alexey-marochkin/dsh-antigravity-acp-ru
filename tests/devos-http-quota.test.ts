import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CLI_TOKEN_SUBPATH } from '../src/runtime/agy-paths.js'
import { fetchCodeAssistQuota } from '../src/runtime/code-assist-quota.js'
import { evaluateModelQuota } from '../src/shared/model-groups.js'
import { parseQuotaSnapshot } from '../src/shared/rpc-contract.js'

const rootUrl = 'https://daily-cloudcode-pa.googleapis.com/v1internal:'
const base = { token: { access_token: 'fixture-access', refresh_token: 'never-send', expiry: '2036-01-01T00:00:00Z' } }
const project = { cloudaicompanionProject: 'isolated', paidTier: { name: 'Pro' }, currentTier: { name: 'Basic' } }
const summary = {
  groups: [
    {
      groupId: 'g',
      displayName: 'Gemini',
      modelIds: ['gemini-4-carbon'],
      buckets: [
        { displayName: 'Daily', remainingFraction: 0.38, resetTime: '2036-01-01T00:00:00Z' },
        { bucketId: '5h', remainingFraction: 0.125, window: '5h' },
        { displayName: 'Disabled', remainingFraction: 0, disabled: true },
      ],
    },
  ],
}

describe('Квоты Code Assist для профиля ACP', () => {
  let scratch: string
  let accountsDir: string
  let home: string
  let file: string
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'devos-http-quota-'))
    accountsDir = join(scratch, 'managed')
    home = join(accountsDir, 'owner', '.native-cli')
    file = join(home, ...CLI_TOKEN_SUBPATH)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(base))
  })
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  function run(fetchImpl: typeof fetch, profile = home, signal = new AbortController().signal) {
    return fetchCodeAssistQuota({ accountsDir, home: profile, signal, fetchImpl })
  }

  // В 1.x автоматический возврат и ручная вставка ссылки сохраняли одинаковый документ ACP.
  function browserProfile(extra = {}) {
    const root = dirname(home)
    const path = join(root, '.gemini', 'antigravity-acp', 'acp_token.json')
    const guard = join(root, '.dsh-auth-state.json')
    const data = {
      token_uri: 'https://oauth2.googleapis.com/token',
      client_id: 'saved-client',
      client_secret: 'saved-secret',
      refresh_token: 'saved-refresh',
      ...extra,
    }
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(data))
    const profile = { root, email: 'owner@example.invalid' }
    const read = (fetchImpl: typeof fetch, signal = new AbortController().signal) =>
      fetchCodeAssistQuota({ accountsDir, home, profile, signal, fetchImpl })
    return { path, guard, data, profile, read }
  }

  const owner = { email: 'Owner@example.invalid', verified_email: true }
  const userInfo = 'https://www.googleapis.com/oauth2/v1/userinfo'

  it('без документа ACP проверяет старый вход в корне карточки раньше отдельного HOME чата', async () => {
    const root = dirname(home)
    const legacy = join(root, ...CLI_TOKEN_SUBPATH)
    mkdirSync(dirname(legacy), { recursive: true })
    const record = { token: { access_token: 'legacy-access', refresh_token: 'never-refresh' } }
    writeFileSync(legacy, JSON.stringify(record))
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(owner))
      .mockResolvedValueOnce(Response.json(project))
      .mockResolvedValueOnce(Response.json(summary))
    const request = {
      accountsDir,
      home,
      profile: { root, email: owner.email },
      signal: new AbortController().signal,
      fetchImpl: send,
    }
    expect((await fetchCodeAssistQuota(request)).status).toBe('ok')
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      userInfo,
      `${rootUrl}loadCodeAssist`,
      `${rootUrl}retrieveUserQuotaSummary`,
    ])
    for (const [, init] of send.mock.calls) {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer legacy-access')
      expect(JSON.stringify(init)).not.toMatch(/never-refresh|fixture-access/)
    }
    expect(JSON.parse(readFileSync(legacy, 'utf8'))).toEqual(record)
    writeFileSync(legacy, JSON.stringify({ token: { ...record.token, expiry: '2000-01-01' } }))
    expect((await fetchCodeAssistQuota(request)).error?.code).toBe('token-missing')
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('не использует старый файл CLI вместо повреждённого документа ACP', async () => {
    const { read, path, profile } = browserProfile()
    const legacy = join(profile.root, ...CLI_TOKEN_SUBPATH)
    mkdirSync(dirname(legacy), { recursive: true })
    writeFileSync(legacy, JSON.stringify(base))
    writeFileSync(path, '{')
    const send = vi.fn<typeof fetch>()
    expect((await read(send)).error?.code).toBe('token-missing')
    expect(send).not.toHaveBeenCalled()
  })

  it('продлевает вход его клиентом, сверяет владельца и записывает только ротацию ACP', async () => {
    const { read, path, data } = browserProfile({ project_id: 'keep', expiry: '2000-01-01', token: 'expired' })
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'renewed', refresh_token: 'rotated' }))
      .mockResolvedValueOnce(Response.json(owner))
      .mockResolvedValueOnce(Response.json(project))
      .mockResolvedValueOnce(Response.json(summary))
    const result = await read(send)
    expect(result.status).toBe('ok')
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      data.token_uri,
      userInfo,
      `${rootUrl}loadCodeAssist`,
      `${rootUrl}retrieveUserQuotaSummary`,
    ])
    expect(send.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true)
    expect(Object.fromEntries(new URLSearchParams(String(send.mock.calls[0]?.[1]?.body)))).toEqual({
      client_id: data.client_id,
      client_secret: data.client_secret,
      refresh_token: data.refresh_token,
      grant_type: 'refresh_token',
    })
    for (const [, init] of send.mock.calls.slice(1)) {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer renewed')
      expect(JSON.stringify(init)).not.toMatch(/saved-|rotated|never-send/)
    }
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ...data, refresh_token: 'rotated' })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(base)
    expect(JSON.stringify(result)).not.toMatch(/saved-|renewed|rotated|@example/)
  })

  it.each([
    { ...owner, verified_email: false },
    { ...owner, email: 'other@example.invalid' },
  ])('не использует вход с неподтверждённым владельцем и не переключается на CLI: %o', async (identity) => {
    const { read, path, data } = browserProfile()
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'renewed', refresh_token: 'rotated' }))
      .mockResolvedValueOnce(Response.json(identity))
    expect(await read(send)).toMatchObject({ groups: [], error: { messageKey: 'rpc.quota.acpOwner' } })
    expect(send).toHaveBeenCalledTimes(2)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(data)
  })

  it.each([undefined, 'first'])(
    'останавливает повторы invalid_grant только для прежнего входа (%s)',
    async (generation) => {
      const { read, guard } = browserProfile()
      if (generation) writeFileSync(guard, JSON.stringify({ generation, blocked: false }))
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ error: 'invalid_grant', error_description: 'private' }, { status: 400 }))
      for (let attempt = 0; attempt < 2; attempt++) {
        const failure = await read(send)
        expect(failure.error?.messageKey).toBe('rpc.quota.acpExpired')
        expect(JSON.stringify(failure)).not.toMatch(/private|saved-/)
      }
      expect(send).toHaveBeenCalledOnce()
      expect(JSON.parse(readFileSync(guard, 'utf8'))).toEqual({ generation: generation ?? 'legacy', blocked: true })
      writeFileSync(guard, JSON.stringify({ generation: 'new', blocked: false }))
      send
        .mockResolvedValueOnce(Response.json({ access_token: 'updated' }))
        .mockResolvedValueOnce(Response.json(owner))
        .mockResolvedValueOnce(Response.json(project))
        .mockResolvedValueOnce(Response.json(summary))
      expect((await read(send)).status).toBe('ok')
    },
  )

  it.each(['abort', 'relogin', 'temporary'])('не блокирует вход при отмене, его замене или сбое: %s', async (mode) => {
    const { read, guard } = browserProfile()
    const ac = new AbortController()
    const state = { generation: 'before', blocked: false }
    writeFileSync(guard, JSON.stringify(state))
    const send = vi.fn<typeof fetch>(async () => {
      if (mode === 'abort') ac.abort()
      if (mode === 'relogin') {
        state.generation = 'after'
        writeFileSync(guard, JSON.stringify(state))
      }
      return Response.json({ error: 'invalid_grant' }, { status: mode === 'temporary' ? 503 : 400 })
    })
    expect((await read(send, ac.signal)).status).toBe('error')
    expect(send).toHaveBeenCalledOnce()
    expect(JSON.parse(readFileSync(guard, 'utf8'))).toEqual(state)
  })

  it('после 401 получает проект заново, но не повторяет продление бесконечно', async () => {
    const { read, data } = browserProfile({ token: 'existing', expiry: '2036-01-01' })
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(owner))
      .mockResolvedValueOnce(Response.json(project))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: 'second' }))
      .mockResolvedValueOnce(Response.json(owner))
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
    expect((await read(send)).status).toBe('error')
    expect(send.mock.calls.map(([url]) => url)).toEqual([
      userInfo,
      `${rootUrl}loadCodeAssist`,
      `${rootUrl}retrieveUserQuotaSummary`,
      data.token_uri,
      userInfo,
      `${rootUrl}loadCodeAssist`,
    ])
  })

  it('не обращается в сеть при подмене URI, ссылке на файл или несовпадении каталога', async () => {
    const { read, path, data, profile } = browserProfile({ token_uri: 'https://other.invalid/token' })
    const send = vi.fn<typeof fetch>()
    expect((await read(send)).status).toBe('error')
    writeFileSync(path, JSON.stringify({ ...data, token_uri: 'https://oauth2.googleapis.com/token' }))
    const root = profile.root
    profile.root = join(accountsDir, 'another')
    expect((await read(send)).status).toBe('error')
    profile.root = root
    linkSync(path, join(scratch, 'linked-acp'))
    expect((await read(send)).status).toBe('error')
    expect(send).not.toHaveBeenCalled()
  })

  it.each([base, { access_token: 'fixture-access', expiry_date: Date.parse('2036-01-01') }])(
    'два запроса HTTP и ни одного обновления файла входа',
    async (data) => {
      writeFileSync(file, JSON.stringify(data))
      const calls: string[] = []
      let safe = true
      const result = await run(async (url, init) => {
        calls.push(String(url))
        safe &&=
          init?.method === 'POST' &&
          init.redirect === 'error' &&
          !init.signal?.aborted &&
          new Headers(init.headers).get('authorization') === `Bearer ${base.token.access_token}` &&
          !JSON.stringify(init).includes('never-send')
        expect(JSON.parse(String(init?.body))).toEqual(
          calls.length === 1 ? { metadata: { ideType: 'ANTIGRAVITY' } } : { project: 'isolated' },
        )
        return Response.json(calls.length === 1 ? project : summary)
      })
      expect(safe).toBe(true)
      expect(calls).toEqual([`${rootUrl}loadCodeAssist`, `${rootUrl}retrieveUserQuotaSummary`])
      expect(result.status).toBe('ok')
      expect(result.plan).toBe('Pro')
      expect(evaluateModelQuota(parseQuotaSnapshot(result), 'gemini-4-carbon')?.remainingPct).toBe(12.5)
      expect(readFileSync(file, 'utf8') === JSON.stringify(data)).toBe(true)
      expect(JSON.stringify(result)).not.toMatch(/fixture-access|never-send|isolated/)
    },
  )

  it('квота ноль не означает отсутствие данных, неизвестная квота не означает ноль', async () => {
    const result = await run(async (url) =>
      Response.json(
        String(url).endsWith('loadCodeAssist')
          ? project
          : { groups: [{ name: 'Model', buckets: [{ remainingFraction: 0 }, { remainingAmount: '3' }, {}] }] },
      ),
    )
    expect(result.groups[0]?.buckets.map((x) => [x.remainingPct, x.remainingAmount])).toEqual([
      [0, undefined],
      [undefined, 3],
      [undefined, undefined],
    ])
  })

  it.each([401, 403, 429, 500])(
    'отказ HTTP %i не повторяется, тело ошибки и код входа не передаются в UI',
    async (status) => {
      let calls = 0
      const result = await run(async () => {
        calls++
        return new Response('private marker never-send', { status })
      })
      expect(calls).toBe(1)
      expect(result.status).toBe('error')
      expect(result.error?.messageKey).toBe(
        status === 401 ? 'rpc.quota.httpExpired' : status === 403 ? 'rpc.quota.httpForbidden' : 'rpc.quota.httpFailed',
      )
      expect(JSON.stringify(result)).not.toMatch(/private marker|never-send|fixture-access/)
    },
  )

  it('не сообщает об успешной квоте при недопустимом ответе или ошибке сети', async () => {
    const absent = await run(async () => Response.json({}))
    const invalid = await run(async (url) =>
      Response.json(String(url).endsWith('loadCodeAssist') ? project : { error: 'private' }),
    )
    const failed = await run(async () => {
      throw new Error('private: fixture-access')
    })
    for (const result of [absent, invalid, failed]) {
      expect(result.status).toBe('error')
      expect(JSON.stringify(result)).not.toMatch(/fixture-access|private/)
    }
  })

  it('не отправляет второй запрос после отмены и не запрашивает новую пару токенов', async () => {
    const ac = new AbortController()
    let calls = 0
    const result = await run(
      async () => {
        calls++
        ac.abort()
        return Response.json(project)
      },
      home,
      ac.signal,
    )
    expect(result.status).toBe('error')
    expect(calls).toBe(1)
  })

  it('отказывает на просроченной записи, недопустимом профиле и ссылках, не читает системный аккаунт', async () => {
    const send = vi.fn<typeof fetch>()
    writeFileSync(file, JSON.stringify({ token: { ...base.token, expiry: '2000-01-01T00:00:00Z' } }))
    expect((await run(send)).error?.messageKey).toBe('rpc.quota.httpExpired')
    writeFileSync(file, JSON.stringify(base))
    const other = join(scratch, 'not-managed')
    const outside = join(other, ...CLI_TOKEN_SUBPATH)
    mkdirSync(dirname(outside), { recursive: true })
    writeFileSync(outside, JSON.stringify(base))
    const linked = join(accountsDir, 'linked')
    symlinkSync(other, linked, process.platform === 'win32' ? 'junction' : 'dir')
    linkSync(file, join(scratch, 'second-link'))
    for (const profile of [other, linked, home, accountsDir, join(accountsDir, 'absent')]) {
      expect((await run(send, profile)).error?.messageKey).toBe('rpc.quota.httpMissing')
    }
    expect(send.mock.calls.length).toBe(0)
  })
})
