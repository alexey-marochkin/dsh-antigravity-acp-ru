import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createFileSessionStore, readSessionMap, type SessionMapEntry } from '../src/session/session-store.js'

it('параллельные операции над разными ключами не теряются и не восстанавливают удалённый ключ из старого снимка', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-file-isolation-'))
  const left = createFileSessionStore(dir)
  const right = createFileSessionStore(dir)
  const a = 'synthetic-a::chat'
  const b = 'synthetic-b::chat'
  const seed: SessionMapEntry = {
    sessionId: 'synthetic-a',
    cwd: '/fixture',
    sentCount: 1,
    sentHash: 'a'.repeat(64),
    outputHash: 'b'.repeat(64),
    route: 'c'.repeat(64),
    routeVersion: 4,
    updatedAt: Date.now(),
  }
  try {
    left.set(a, seed)
    await left.flush()
    // Второй экземпляр уже видел A; дальнейшее изменение только B не должно записывать старый A.
    expect(await right.get(a)).toEqual(seed)
    const first = { ...seed, sentCount: 2, updatedAt: seed.updatedAt + 1 }
    const second = { ...first, sessionId: 'synthetic-b' }
    left.set(a, first)
    right.set(b, second)
    await Promise.all([left.flush(), right.flush()])
    expect(await readSessionMap(dir)).toEqual({ [a]: first, [b]: second })

    const next = { ...second, sentCount: 3, updatedAt: second.updatedAt + 1 }
    left.delete(a)
    right.set(b, next)
    await Promise.all([left.flush(), right.flush()])
    expect(await readSessionMap(dir)).toEqual({ [b]: next })

    // Принудительно записываем B ещё раз после завершённого удаления, не перезагружая второй экземпляр.
    const final = { ...next, sentCount: 4, updatedAt: next.updatedAt + 1 }
    right.set(b, final)
    await right.flush()
    const fresh = createFileSessionStore(dir)
    try {
      expect(await fresh.get(a)).toBeUndefined()
      expect(await fresh.get(b)).toEqual(final)
    } finally {
      await fresh.close()
    }
  } finally {
    await Promise.all([left.close(), right.close()])
    await rm(dir, { recursive: true, force: true })
  }
})
