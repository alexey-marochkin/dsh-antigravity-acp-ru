import { expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionCoordinator } from '../src/session/session-coordinator.js'
import { SessionStore } from '../src/session/session-store.js'

it.each([false, true])('после штатного шага сохраняет привязку, а отсутствие нового ввода отмечает одинаково (cold=%s)', async (cold) => {
  const store = new SessionStore({ load: async () => ({}), save: () => {} })
  const deleted = vi.spyOn(store, 'delete')
  const coordinator = new SessionCoordinator('/work', store)
  const key = 'sample::chat'
  const options = { provider: 'antigravity-acp', model: 'gemini', messages: [createUserMessage({
    content: [{ type: 'text', text: 'Не включать в причину' }], source: { kind: 'user' },
  })] }
  const live = coordinator.registerNew({ key, sessionId: 'session', link: { closed: false } as never, options, systemViaMeta: false })
  await coordinator.markInFlightBeforePrompt(live)
  coordinator.advance(live, options, [{ type: 'text', text: 'ok' }], true, 'delivered')
  if (cold) coordinator.clearMemory()
  await store.flush()
  const entry = await store.get(key)
  expect(entry?.sessionId).toBe('session')
  expect(entry?.inFlight).toBeUndefined()
  expect(deleted).not.toHaveBeenCalled()
  await coordinator.decide({ key, options, hasPriorHistory: true, resumeEnabled: true, hasValidBridgeScope: () => true })
  expect(deleted.mock.calls).toEqual([[key, 'history-not-appended']])
  await store.close()
})
