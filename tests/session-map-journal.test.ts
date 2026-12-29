import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { JOURNAL_MAX_BYTES, JOURNAL_NAME, journal, SESSION_DELETE_REASON } from '../src/session/session-map-journal.js'
import { createFileSessionStore, readSessionMap } from '../src/session/session-store.js'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'acp-journal-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})
const key = 'private-chat-key'
const entry = {
  sessionId: 'private-session',
  cwd: '/private-dir',
  sentCount: 1,
  sentHash: 'a'.repeat(64),
  outputHash: 'b'.repeat(64),
  route: 'c'.repeat(64),
  routeVersion: 1,
  updatedAt: 123,
}
const events = async () =>
  (await readFile(join(dir, JOURNAL_NAME), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))

describe('приватная диагностика файловой карты', () => {
  it('подтверждает запись, пропуск и удаление без данных и свободного текста', async () => {
    const store = createFileSessionStore(dir, undefined, { ttlMs: 0 })
    await store.get(key)
    store.set(key, entry)
    store.delete(key, SESSION_DELETE_REASON.resumeDisabled)
    store.delete(key, 'private-message\nsecret')
    store.delete(key)
    await store.flush()
    const rows = await events()
    expect(rows.map((r) => [r.event, r.reason])).toEqual([
      ['skip', 'get-miss'],
      ['write', undefined],
      ['delete', 'resume-disabled'],
      ['delete', 'other'],
      ['delete', 'unspecified'],
    ])
    for (const row of rows) {
      expect(row.keyHash).toBe(createHash('sha256').update(key).digest('hex'))
      expect(Object.keys(row).filter((k) => !['time', 'event', 'reason', 'keyHash'].includes(k))).toEqual([])
    }
    expect(JSON.stringify(rows)).not.toMatch(/private|secret/)
    if (process.platform !== 'win32') expect((await stat(join(dir, JOURNAL_NAME))).mode & 0o777).toBe(0o600)
  })

  it('различает ошибку чтения, ошибку записи и отсеянную запись', async () => {
    const map = join(dir, 'sessions.json')
    await writeFile(map, '{secret')
    await expect(readSessionMap(dir)).rejects.toThrow()
    await rm(map)
    await mkdir(map)
    const onError = vi.fn()
    const store = createFileSessionStore(dir, onError)
    store.set(key, entry)
    await store.flush()
    expect(onError).toHaveBeenCalled()
    const rows = await events()
    expect(rows.map((r) => r.reason)).toEqual(expect.arrayContaining(['invalid-json', 'read-io', 'write-io']))
    expect(rows.at(-1)).toMatchObject({ event: 'write-error', keyHash: createHash('sha256').update(key).digest('hex') })
    expect(rows.some((r) => r.event === 'write')).toBe(false)
  })

  it('не подтверждает set, отброшенный по TTL', async () => {
    const store = createFileSessionStore(dir)
    store.set(key, entry)
    await store.flush()
    expect((await events()).at(-1)).toMatchObject({ event: 'skip', reason: 'pruned' })
  })

  it('ограничивает поколения журнала при конкурентных событиях', async () => {
    const file = join(dir, JOURNAL_NAME)
    for (let generation = 0; generation < 2; generation++) {
      await writeFile(file, `${generation}`.repeat(JOURNAL_MAX_BYTES))
      await Promise.all(Array.from({ length: 10 }, (_, n) => journal(dir, 'write', String(n))))
      expect(await events()).toHaveLength(10)
      expect((await stat(file)).size).toBeLessThanOrEqual(JOURNAL_MAX_BYTES)
      expect(await readFile(`${file}.1`, 'utf8')).toBe(`${generation}`.repeat(JOURNAL_MAX_BYTES))
    }
    expect((await readdir(dir)).sort()).toEqual([JOURNAL_NAME, `${JOURNAL_NAME}.1`])
  })

  it('сохраняет карту при недоступном журнале', async () => {
    await mkdir(join(dir, JOURNAL_NAME))
    const store = createFileSessionStore(dir, undefined, { ttlMs: 0 })
    store.set(key, entry)
    await store.flush()
    expect((await readSessionMap(dir))[key]).toEqual(entry)
  })
})
