import type { PromptRequest } from '@agentclientprotocol/sdk'
import { createAssistantMessage, createUserMessage, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { type SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { HumanTurns } from '../src/session/human-turn.js'
import { createFileSessionStore } from '../src/session/session-store.js'
import { TurnRegistry } from '../src/session/turn-registry.js'
import {
  collectAdapterStream,
  createMockAgentLink,
  createTempDirTracker,
  type GenerateOptions,
} from './helpers/session-fixtures.js'

const dirs = createTempDirTracker()
const cleanups: (() => Promise<void>)[] = []
const route = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
const sessionId = 'chat' as NonNullable<GenerateOptions['sessionId']>
const tool = { name: 'read', description: 'Файл', parameters: { type: 'object' } }
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  dirs.cleanup()
})

// Имитируем только границу с Google; адаптер, проверка продолжения и карта чатов настоящие.
function fixture(replies: string[], enabled = true, turns?: HumanTurns) {
  const store = createFileSessionStore(dirs.create())
  let handlers: AgentLinkHandlers
  let account = 'first'
  let generation = 0
  const catalog = new CatalogStore({})
  catalog.selectAccount({ id: account })
  const switchQuota = vi.fn(async () => {
    account = 'other'
    catalog.selectAccount({ id: account })
    return { toAccountId: account, toAlias: 'Запасной', coalesced: false }
  })
  const prompt = vi.fn(async (p: PromptRequest) => {
    for (const text of (replies.shift() ?? 'OK').split('|')) {
      await handlers.onSessionUpdate?.({
        sessionId: p.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      })
    }
    return { stopReason: 'end_turn' as const }
  })
  const link = createMockAgentLink({ prompt })
  const original = link.newSession.bind(link)
  const newSession = vi
    .spyOn(link, 'newSession')
    .mockImplementation(async (p) => ({ ...(await original(p)), sessionId: `mock-${++generation}` }))
  const adapter = new AntigravityAcpAdapter({
    catalog,
    sessionStore: store,
    isNewUserTurn: turns?.isNew.bind(turns),
    resolveAccount: () => ({ id: account }),
    failoverAccountOnQuota: switchQuota,
    getLink: async (h) => {
      handlers = h
      return link
    },
    recycleLink: async () => {},
    readSettings: () => ({ autoSwitchAccountOnQuota: enabled, idleRecycleMs: 0 }),
  })
  cleanups.push(async () => {
    await adapter.dispose()
    await store.close()
  })
  const run = (messages: RequestMessage[], cfg: Partial<GenerateOptions> = {}) =>
    collectAdapterStream(adapter, { ...route, sessionId, messages, ...cfg })
  return {
    run,
    newSession,
    switchQuota,
    prompt,
    store,
    adapter,
    getHandlers: () => handlers,
    changeAccount: () => {
      account = 'manual'
    },
  }
}

// Сообщение с реальным ID, в отличие от безымянной команды компактора.
function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

it('доказательство нового хода не создаётся резюме, не переходит в другой чат и гаснет при действии', () => {
  const proof = new HumanTurns()
  const request = user('Новый вопрос')
  const observe = (e: unknown) => proof.observe('one', e as SessionEvent)
  observe({ type: 'turn/start', time: 100 })
  observe({ type: 'user/message', time: 101, data: request, surfaceOp: { op: 'replace' } })
  expect(proof.isNew('one', request.id, 80)).toBe(false)
  observe({ type: 'user/message', time: 102, data: request, surfaceOp: 'append' })
  expect(proof.isNew('one', request.id, 100)).toBe(false)
  expect(proof.isNew('two', request.id, 80)).toBe(false)
  expect(proof.isNew('one', request.id, 80)).toBe(true)
  observe({ type: 'tool/call', time: 103 })
  expect(proof.isNew('one', request.id, 80)).toBe(false)
})

it('отмена второго ожидающего не снимает блокировку первого запроса', async () => {
  const locks = new TurnRegistry()
  const release = await locks.acquireConversationLock('chat')
  const abort = new AbortController()
  const second = locks.acquireConversationLock('chat', abort.signal)
  abort.abort()
  await expect(second).rejects.toThrow()
  const entered = vi.fn()
  const third = locks.acquireConversationLock('chat').then((unlock) => {
    entered()
    unlock()
  })
  await new Promise((resolve) => setImmediate(resolve))
  expect(entered).not.toHaveBeenCalled()
  release()
  await third
  expect(entered).toHaveBeenCalledOnce()
})

it.each(['gemini-4-carbon', 'gemini-pro-orchestrator'])(
  'ограничивает окно %s, но уважает меньшее измерение от ACP',
  async (model) => {
    const catalog = new CatalogStore()
    const window = async () => (await catalog.resolveModel(route.provider, model)).context?.contextWindow
    expect(await window()).toBe(786_432)
    catalog.noteContextWindow(model, 1_048_576)
    expect(await window()).toBe(786_432)
    catalog.noteContextWindow(model, 512_000)
    expect(await window()).toBe(512_000)
  },
)

it('не отправляет prompt, если во время создания сессии выбрали другой аккаунт', async () => {
  const t = fixture([])
  t.newSession.mockImplementationOnce(async () => {
    t.changeAccount()
    return createMockAgentLink().newSession({ cwd: '/work', mcpServers: [] })
  })
  await expect(t.run([user('Вопрос')])).rejects.toMatchObject({ code: 'AGY_ACCOUNT_CHANGED' })
  expect(t.prompt).not.toHaveBeenCalled()
  expect(t.switchQuota).not.toHaveBeenCalled()
})

it('не повторяет запрос после активности инструмента, даже без текстовых блоков', async () => {
  const t = fixture([])
  t.prompt.mockImplementationOnce(async (p) => {
    await t.getHandlers().onSessionUpdate?.({
      sessionId: p.sessionId,
      update: { sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'read', status: 'in_progress' },
    })
    throw Object.assign(new Error('Quota exceeded'), { jsonRpc: { code: 429, message: 'Quota exceeded' } })
  })
  expect((await t.run([user('Проверь')])).finishKind).toBe('error')
  expect(t.switchQuota).not.toHaveBeenCalled()
  expect(t.prompt).toHaveBeenCalledOnce()
})

it.each(['compaction', 'bili-summary'])(
  'изолирует %s: один готовый текст, без инструментов и без привязки чата',
  async (purpose) => {
    const t = fixture([])
    await t.run([user('Резюме')], { purpose, tools: [tool] })
    expect(t.newSession.mock.calls[0]?.[0].mcpServers.length).toBe(0)
    expect(t.prompt.mock.calls[0]?.[0].prompt).toEqual([{ type: 'text', text: 'Резюме' }])
    expect(await t.store.get('chat::chat')).toBeUndefined()
  },
)

it('не отправляет обрезанную историю для резюме без подтверждённой сессии-источника', async () => {
  const t = fixture([])
  await expect(
    t.run([user('Я'.repeat(100_000)), user('Сожми')], { purpose: 'compaction', tools: [tool] }),
  ).rejects.toMatchObject({ code: 'AGY_PROMPT_TOO_LARGE' })
  expect(t.prompt).not.toHaveBeenCalled()
})

it('не путает настоящий запрос пользователя с ограничением токенов и вспомогательную подсказку', async () => {
  const turns = new HumanTurns()
  const t = fixture([], true, turns)
  const first = user('Вопрос')
  turns.observe(sessionId, { type: 'turn/start', time: 100 } as SessionEvent)
  turns.observe(sessionId, { type: 'user/message', seq: SessionSeq(1), time: 101, data: first, surfaceOp: 'append' })
  await t.run([first], { system: 'Краткий ответ', maxTokens: 128 })
  expect(await t.store.get('chat::chat')).toMatchObject({ sentCount: 1, sessionId: 'mock-1' })
  turns.observe(sessionId, { type: 'turn/end', time: 102 } as SessionEvent)
  expect(turns.isNew(sessionId, first.id, 0)).toBe(false)
})

it('не сбрасывает чат вспомогательным запросом с тем же sessionId', async () => {
  const t = fixture([])
  const first = user('Начало')
  await t.run([first])
  const bound = await t.store.get('chat::chat')
  await t.run([user('Подсказка')], { system: 'Служебное задание', maxTokens: 128 })
  expect(await t.store.get('chat::chat')).toEqual(bound)
  await t.run([first, createAssistantMessage({ source: route, content: [{ type: 'text', text: 'OK' }] }), user('Ещё')])
  expect(t.prompt.mock.calls.map(([p]) => p.sessionId)).toEqual(['mock-1', 'mock-2', 'mock-1'])
})

it('повторяет только явное исчерпание квоты до генерации, на новом аккаунте без вывода уведомления', async () => {
  const t = fixture(['⚠ Individual quota reached.', 'Готово'])
  expect(await t.run([user('Вопрос')])).toMatchObject({ text: 'Готово', finishKind: 'stop' })
  expect(t.switchQuota).toHaveBeenCalledOnce()
  expect(t.prompt.mock.calls.map(([p]) => p.sessionId)).toEqual(['mock-1', 'mock-2'])
  expect(await t.store.get('chat::chat')).toMatchObject({ accountId: 'other', sessionId: 'mock-2' })
})

it.each([
  ['Quota exceeded', true],
  ['Too many requests', false],
] as const)('учитывает код JSON-RPC до сброса подробностей ошибки: %s', async (message, expected) => {
  const t = fixture([])
  t.prompt.mockRejectedValueOnce(Object.assign(new Error(message), { jsonRpc: { code: 429, message } }))
  const result = await t.run([user('Вопрос')])
  expect(t.switchQuota).toHaveBeenCalledTimes(expected ? 1 : 0)
  expect(t.prompt).toHaveBeenCalledTimes(expected ? 2 : 1)
  expect(result.finishKind).toBe(expected ? 'stop' : 'error')
})

it.each([
  ['⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).', true],
  ['⚠ Individual quota reached.', false],
  ['Обычный ответ|⚠ Individual quota reached.', true],
] as const)('нет переключения по неоднозначному уведомлению, выводу или запрету: %s', async (reply, enabled) => {
  const t = fixture([reply], enabled)
  await t.run([user('Вопрос')])
  expect(t.switchQuota).not.toHaveBeenCalled()
  expect(t.prompt).toHaveBeenCalledOnce()
})
