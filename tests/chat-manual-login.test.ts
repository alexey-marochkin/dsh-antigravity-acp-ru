import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmError, LlmRuntime, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import type { AgentLink } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'

it.each(['prepareCall', 'setMode', 'prompt'] as const)('возвращает только одну ошибку чат-хода при ручном входе на этапе %s', async stage => {
  const ctx = new Context()
  const llm = new LlmRuntime(ctx)
  const route = { provider: 'antigravity-acp', model: 'fake-model' }
  const failure = LlmError.fromFailure({ message: 'Войдите вручную в настройках аккаунта.', code: 'AGY_ACCOUNT_AUTH_REQUIRED' })
  const link = {
    newSession: vi.fn(async () => ({ sessionId: 'fake-session', modes: { availableModes: [{ id: 'plan' }] },
      configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: route.model, options: [{ name: route.model, value: route.model }] }] })),
    setMode: vi.fn(async () => { if (stage === 'setMode') throw failure }),
    prompt: vi.fn().mockRejectedValue(failure), closeSession: vi.fn(async () => {}),
  }
  const getLink = vi.fn(async () => {
    if (stage === 'prepareCall') throw failure
    return link as unknown as AgentLink
  })
  const adapter = new AntigravityAcpAdapter({ catalog: new CatalogStore({ acpVersion: 'fake' }),
    resolveAccount: () => ({ id: 'fake-profile', revision: 1 }), getLink, recycleLink: async () => {},
    readSettings: () => ({ agentMode: 'plan' }), canReadImages: () => stage === 'prepareCall' })
  const unregister = llm.registerAdapter([route.provider], adapter)
  try {
    const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Привет' }] })]
    const chunks: StreamChunk[] = []
    const options = { ...route, messages, sessionId: 'fake-chat' as GenerateOptions['sessionId'] }
    const stream = stage === 'prepareCall' ? llm.stream(options) : (await llm.prepareCall(route)).stream(options)
    for await (const chunk of stream) chunks.push(chunk)
    expect(chunks).toMatchObject([{ type: 'finish', reason: { kind: 'error', failure: { code: failure.code, message: failure.message } } }])
    expect(getLink).toHaveBeenCalledTimes(1)
    expect(link.newSession).toHaveBeenCalledTimes(stage === 'prepareCall' ? 0 : 1)
    expect(link.prompt).toHaveBeenCalledTimes(stage === 'prompt' ? 1 : 0)
  } finally { unregister(); await adapter.dispose() }
})
