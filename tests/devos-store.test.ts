import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createFileSessionStore,
  decodeEntry,
  perChatFiles,
  readSessionMap,
  type SessionMapEntry,
  SessionStore,
  writeSessionMap,
} from '../src/session/session-store.js'

const key = 'fixture::chat'
const anchor = 'e'.repeat(64)
const old: SessionMapEntry = {
  sessionId: 'old-acp',
  cwd: '/fixture',
  sentCount: 2,
  sentHash: 'a'.repeat(64),
  outputHash: 'b'.repeat(64),
  route: 'c'.repeat(64),
  routeBase: 'd'.repeat(64),
  routeSystem: 'e'.repeat(64),
  routeVersion: 4,
  accountId: 'fixture-account',
  updatedAt: Date.now(),
}
const marker: SessionMapEntry = {
  ...old,
  sessionId: 'current-acp',
  routeVersion: 5,
  coreSentCount: 1,
  coreSentHash: '1'.repeat(64),
  coreSkeletonHash: '2'.repeat(64),
  sentDeveloperDigests: ['3'.repeat(32), '4'.repeat(32)],
  turnMessageIds: { [anchor]: 'turn-1' },
  inFlight: true,
  updatedAt: old.updatedAt + 1,
}

describe('совместимость карт ACP', () => {
  let dir: string
  let data: string
  let legacy: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'devos-acp-store-'))
    data = join(dir, 'sessions.d')
    legacy = join(dir, 'sessions.json')
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  // Сверяем имя независимо от реализации, в том числе для ключей с разделителями пути.
  function file(chat: string): string {
    return join(data, `${createHash('sha256').update(chat).digest('hex')}.json`)
  }

  it('импортирует v3 один раз, не трогает прежний маршрут v4, удалённый чат и исходную карту', async () => {
    const restored = { ...marker, routeVersion: 3, resetPending: true, cancelled: true }
    const entries = {
      [key]: restored,
      existing: marker,
      removed: old,
      invalid: { ...old, routeBase: '?' },
      constructor: old,
    }
    const original = JSON.stringify({ format: 3, entries })
    const existing = JSON.stringify({ key: 'existing', entry: old })
    await mkdir(data)
    await writeFile(legacy, original)
    await writeFile(file('existing'), existing)
    await writeFile(file('removed'), 'null')
    const files = perChatFiles(dir)
    expect(await files.migrate()).toEqual({ imported: 1, existing: 2, invalid: 2 })
    expect(await files.readAll()).toEqual({ [key]: restored, existing: old })
    expect(JSON.parse(await readFile(join(data, '.migrated-v3'), 'utf8'))).toEqual({ format: 3 })
    expect(await readFile(file('existing'), 'utf8')).toBe(existing)
    expect(await readFile(file('removed'), 'utf8')).toBe('null')
    await files.delete(key)
    expect(JSON.parse(await readFile(file(key), 'utf8'))).toBeNull()
    expect(await readSessionMap(dir)).toEqual({ existing: old })
    // Даже повторный импорт после прерванной миграции не перезаписывает метку удаления.
    await rm(join(data, '.migrated-v3'))
    expect(await readSessionMap(dir)).toEqual({ existing: old })
    expect(await readFile(legacy, 'utf8')).toBe(original)
    expect((await readdir(data)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('при ошибке миграции не ставит метку; тот же экземпляр повторяет импорт после исправления', async () => {
    const files = perChatFiles(dir)
    await writeFile(legacy, JSON.stringify({ format: 1, entries: { [key]: old } }))
    await expect(files.migrate()).rejects.toThrow('формат')
    await expect(stat(join(data, '.migrated-v3'))).rejects.toMatchObject({ code: 'ENOENT' })
    await writeFile(legacy, JSON.stringify({ format: 3, entries: { [key]: old } }))
    expect(await files.read(key)).toEqual(old)
    await writeFile(legacy, '{broken')
    expect(await readSessionMap(dir)).toEqual({ [key]: old })
  })

  it('параллельные импортёры публикуют строку один раз и не заменяют новую запись более старой', async () => {
    await writeFile(legacy, JSON.stringify({ format: 3, entries: { [key]: old } }))
    const left = perChatFiles(dir)
    const right = perChatFiles(dir)
    const [a, b] = await Promise.all([left.migrate(), right.migrate()])
    expect(a.imported + b.imported).toBe(1)
    const [newer, older] = await Promise.all([left.set(key, marker), right.set(key, old)])
    expect(newer).toBe('write')
    expect(older).toBe('older')
    expect(await right.read(key)).toEqual(marker)
    expect((await readdir(data)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('не читает соседние файлы при get и не выдаёт чужую запись по несовпадающему ключу', async () => {
    const specialKey = '../outside\\test::chat'
    await using store = createFileSessionStore(dir)
    await store.setCritical(specialKey, marker)
    expect(JSON.parse(await readFile(file(specialKey), 'utf8'))).toEqual({ key: specialKey, entry: marker })
    await mkdir(file('unreadable'))
    await writeFile(file('wrong'), JSON.stringify({ key: specialKey, entry: old }))
    await expect(store.get('wrong')).rejects.toThrow('Не удалось прочитать карту')
    await expect(store.setCritical('wrong', marker)).rejects.toThrow('Запрос не отправлен')
    expect(JSON.parse(await readFile(file('wrong'), 'utf8'))).toEqual({ key: specialKey, entry: old })
    expect(await store.get(specialKey)).toEqual(marker)
    expect(store.peek(specialKey)).toEqual(marker)
    await expect(stat(legacy)).rejects.toMatchObject({ code: 'ENOENT' })
    if (process.platform !== 'win32') {
      expect((await stat(data)).mode & 0o777).toBe(0o700)
      expect((await stat(file(specialKey))).mode & 0o777).toBe(0o600)
    }
  })

  it('не перезаписывает повреждённый маркер как пустую привязку', async () => {
    await using store = createFileSessionStore(dir)
    await store.setCritical(key, marker)
    for (const payload of ['{', JSON.stringify({ key, entry: { ...marker, inFlight: 'true' } })]) {
      await writeFile(file(key), payload)
      await expect(store.get(key)).rejects.toThrow('Не удалось прочитать карту')
      await expect(store.setCritical(key, marker)).rejects.toThrow('Запрос не отправлен')
      expect(await readFile(file(key), 'utf8')).toBe(payload)
    }
  })

  it('TTL и лимит обзора не маскируют незавершённый ход и не переписывают соседний чат', async () => {
    const options = { ttlMs: 100, maxEntries: 1, now: old.updatedAt }
    const expired = { ...old, updatedAt: 1 }
    const interrupted = { ...marker, updatedAt: 1, resetPending: true }
    expect(await writeSessionMap(dir, { expired, active: old }, undefined, { ttlMs: 0 })).toBe(true)
    const before = await readFile(file('expired'), 'utf8')
    await using store = createFileSessionStore(dir, undefined, options)
    await store.setCritical(key, interrupted)
    expect(await store.get('expired')).toBeUndefined()
    expect(await perChatFiles(dir, options).readAll()).toEqual({ [key]: interrupted, active: old })
    expect(await readSessionMap(dir)).toEqual({ [key]: interrupted, active: old, expired })
    expect(await readFile(file('expired'), 'utf8')).toBe(before)
  })

  it('не выдаёт пропуски старой, просроченной и невалидной записи за успешную фиксацию', async () => {
    await using store = createFileSessionStore(dir)
    store.set(key, old)
    await store.flush()
    for (const entry of [
      { ...marker, updatedAt: 1 },
      { ...old, updatedAt: 1 },
      { ...marker, route: '?' },
    ]) {
      await expect(store.setCritical(key, entry)).rejects.toThrow('Запрос не отправлен')
      expect(store.peek(key)).toEqual(old)
      expect(await readSessionMap(dir)).toEqual({ [key]: old })
    }
    await store.setCritical(key, marker)
    expect(await readSessionMap(dir)).toEqual({ [key]: marker })
  })

  it('не пропускает запрос при реальной ошибке диска; повтор работает без перезапуска', async () => {
    const onError = vi.fn()
    await using store = createFileSessionStore(dir, onError)
    await writeFile(data, 'not a directory')
    await expect(store.setCritical(key, marker)).rejects.toThrow('Запрос не отправлен')
    expect(onError).toHaveBeenCalledOnce()
    expect(store.peek(key)).toBeUndefined()
    await rm(data)
    await store.setCritical(key, marker)
    expect(await readSessionMap(dir)).toEqual({ [key]: marker })
  })

  it('проверяет отпечатки developer и ограничивает набор корректных якорей 64 записями', () => {
    const turns = Object.fromEntries(Array.from({ length: 70 }, (_, n) => [String(n).padStart(64, '0'), `id-${n}`]))
    const row = decodeEntry({
      ...marker,
      sentDeveloperDigests: ['bad'],
      turnMessageIds: { bad: 'x', [anchor]: ' ', ...turns },
    })
    expect(row?.sentDeveloperDigests).toBeUndefined()
    expect(row?.turnMessageIds).toEqual(Object.fromEntries(Object.entries(turns).slice(0, 64)))
    expect(row?.coreSkeletonHash).toBe(marker.coreSkeletonHash)
    expect(row?.inFlight).toBe(true)
    const skeleton = decodeEntry({ ...marker, coreSentHash: undefined })
    expect(decodeEntry(skeleton)).toMatchObject({ coreSentCount: 1, coreSkeletonHash: marker.coreSkeletonHash })
  })
})

describe('барьер setCritical', () => {
  it('ждёт подтверждения своей записи, входит в немедленный flush и изолирует вложенные поля', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const input = structuredClone(marker)
    const save = vi.fn(async (_entries: Record<string, SessionMapEntry>) => {
      started.resolve()
      await release.promise
    })
    await using store = new SessionStore({ load: async () => ({ [key]: old }), save })
    const sent = vi.fn()
    const flushed = vi.fn()
    const barrier = store.setCritical(key, input).then(sent)
    const flush = store.flush().then(flushed)
    input.turnMessageIds![anchor] = 'changed'
    try {
      await started.promise
      expect(sent).not.toHaveBeenCalled()
      expect(flushed).not.toHaveBeenCalled()
      expect(store.peek(key)).toEqual(old)
      expect(save.mock.calls[0]?.[0]).toEqual({ [key]: marker })
    } finally {
      release.resolve()
    }
    await Promise.all([barrier, flush])
    expect(sent).toHaveBeenCalledOnce()
    expect(flushed).toHaveBeenCalledOnce()
    const copy = store.peek(key)!
    copy.turnMessageIds![anchor] = 'changed again'
    expect(await store.get(key)).toEqual(marker)
  })

  it('не ждёт более поздней фоновой записи другого чата', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const save = async (entries: Record<string, SessionMapEntry>) => {
      if (entries.other) {
        started.resolve()
        await release.promise
      }
    }
    await using store = new SessionStore({ load: async () => ({}), save })
    const confirmed = vi.fn()
    const barrier = store.setCritical(key, marker).then(confirmed)
    store.set('other', old)
    try {
      await started.promise
      expect(confirmed).toHaveBeenCalledOnce()
      expect(store.peek(key)).toEqual(marker)
    } finally {
      release.resolve()
    }
    await barrier
  })

  it('после отказа сохраняет прежнюю запись и не переносит ложный маркер в следующую операцию', async () => {
    const save = vi
      .fn(async (_entries: Record<string, SessionMapEntry>) => {})
      .mockRejectedValueOnce(new Error('private-path'))
    await using store = new SessionStore({ load: async () => ({ [key]: old }), save })
    const barrier = store.setCritical(key, marker)
    store.set('other', old)
    await expect(barrier).rejects.toThrow(
      /^Не удалось сохранить маркер незавершённого хода ACP\. Запрос не отправлен\.$/,
    )
    await store.flush()
    expect(store.peek(key)).toEqual(old)
    expect(save.mock.calls[1]?.[0]).toEqual({ [key]: old, other: old })
    await store.setCritical(key, marker)
    expect(store.peek(key)).toEqual(marker)
  })

  it('не пишет пустой снимок при отказе загрузки и повторяет загрузку перед следующей записью', async () => {
    const load = vi.fn(async () => ({ other: old })).mockRejectedValueOnce(new Error('private-path'))
    const save = vi.fn()
    const onError = vi.fn(() => {
      throw new Error('недоступная диагностика')
    })
    await using store = new SessionStore({ load, save, onError })
    await expect(store.setCritical(key, marker)).rejects.toThrow('Запрос не отправлен')
    expect(onError).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
    await store.setCritical(key, marker)
    expect(save.mock.calls[0]?.[0]).toEqual({ [key]: marker, other: old })
  })
})
