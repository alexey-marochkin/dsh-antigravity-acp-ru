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
