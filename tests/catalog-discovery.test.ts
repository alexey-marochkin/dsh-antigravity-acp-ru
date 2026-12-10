import { describe, expect, it, vi } from 'vitest'
import type { AgentLink } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'

// Задерживает ответ session/new, чтобы менять порядок событий без таймеров и реального ACP.
function probe(id: string) {
  let start!: () => void
  let finish!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const finished = new Promise<void>(resolve => { finish = resolve })
  const closeSession = vi.fn(async () => {})
  const link = { closeSession, newSession: async () => {
    start()
    await finished
    return { sessionId: id, configOptions: [{ type: 'select', id: 'm', category: 'model', currentValue: id, options: [{ value: id, name: id }] }] }
  } } as unknown as AgentLink
  return { link, started, finish, closeSession }
}

describe('ACP discovery', () => {
  it.each([true, false])('discards out-of-order discovery (account switch: %s)', async (switchAccount) => {
    const first = probe('retired')
    const latest = probe('current')
    const catalog = new CatalogStore({ acpVersion: '1.5.2' })
    catalog.selectAccount({ id: 'a', revision: 1 })
    let next = first.link
    const adapter = new AntigravityAcpAdapter({ catalog, getLink: async () => next,
      recycleLink: async () => {}, readSettings: () => ({ idleRecycleMs: 0 }) })
    try {
      const pending = adapter.discoverModels()
      await first.started
      if (switchAccount) {
        catalog.selectAccount({ id: 'b', revision: 1 })
        first.finish()
        expect(await pending).toEqual([])
        expect(await catalog.listAllModels()).toEqual([])
      }
      next = latest.link
      const refresh = adapter.discoverModels()
      await latest.started
      latest.finish()
      expect((await refresh).map(row => row.id)).toEqual(['current'])
      first.finish()
      expect(await pending).toEqual([])
      expect((await catalog.listAllModels()).map(row => row.id)).toEqual(['current'])
      expect(first.closeSession).toHaveBeenCalledWith('retired')
      expect(latest.closeSession).toHaveBeenCalledWith('current')
    } finally { await adapter.dispose() }
  })
})
