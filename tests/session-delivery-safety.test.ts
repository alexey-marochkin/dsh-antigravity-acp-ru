import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { AgentLinkError, AGY_LINK_ERROR, type AgentLink, type AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { createFileSessionStore, SessionStore } from '../src/session/session-store.js'

const dispose: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of dispose.splice(0).reverse()) await fn() })
const base = { provider: 'antigravity-acp', model: 'test-model', sessionId: 'test-chat' as GenerateOptions['sessionId'] }
const key = 'test-chat::chat'
const config = { configOptions: [{ type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: base.model, options: [{ name: base.model, value: base.model }] }] }

// Собирает локальный адаптер: реальные только хранилище и, при вызове инструмента, loopback-мост.
function fixture(store: SessionStore) {
  let handlers: AgentLinkHandlers
  const link = {
    closed: false, supportsSystemPromptAppend: () => false, supportsResumeSession: () => true,
    closeSession: vi.fn(async () => {}), cancel: async () => {},
    newSession: vi.fn(async () => ({ sessionId: 'original', ...config })),
    resumeSession: vi.fn(async (_params: { sessionId: string }) => config),
    prompt: vi.fn(async ({ sessionId }: { sessionId: string }) => {
      await handlers.onSessionUpdate?.({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
      return { stopReason: 'end_turn' }
    }),
  }
  const adapter = new AntigravityAcpAdapter({ catalog: new CatalogStore({ acpVersion: '1.5.2' }), sessionStore: store,
    getLink: async next => { handlers = next; return link as unknown as AgentLink }, recycleLink: async () => {}, readSettings: () => ({ idleRecycleMs: 0 }) })
  dispose.push(async () => { await adapter.dispose(); await store.close() })
  // Читаем поток до finish как хост DSH.
  async function run(messages: GenerateOptions['messages'], tools?: GenerateOptions['tools']) {
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ ...base, messages, tools })) chunks.push(chunk)
    return chunks
  }
  return { link, adapter, run }
}

// Создаёт отдельный каталог для проверки физического перезапуска хранилища.
async function directory() {
  const dir = await mkdtemp(join(tmpdir(), 'agy-delivery-'))
  dispose.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

// Хост присваивает сообщениям уникальный ID даже при одинаковом тексте.
function user(text: string) { return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }) }

it('ошибка критической записи не отправляет prompt и не блокирует следующую запись', async () => {
  const save = vi.fn().mockRejectedValueOnce(new Error('secret file path')).mockResolvedValue(undefined)
  const test = fixture(new SessionStore({ load: async () => ({}), save }))
  const first = [user('первый запрос')]
  await expect(test.run(first)).rejects.toThrow('Запрос не отправлен')
  expect(test.link.prompt).not.toHaveBeenCalled()
  await test.run(first)
  expect(test.link.prompt).toHaveBeenCalledTimes(1)
})

it('prompt ждёт подтверждения записи маркера', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const save = vi.fn(() => pending)
  const test = fixture(new SessionStore({ load: async () => ({}), save }))
  const run = test.run([user('после записи')])
  try {
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(test.link.prompt).not.toHaveBeenCalled()
  } finally { release() }
  await run
  expect(test.link.prompt).toHaveBeenCalledTimes(1)
})

it.each([new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, 'timeout'), new Error('unknown reason')])('сбой resume сохраняет исходный ID до явного повтора', async error => {
  const dir = await directory()
  const previous = createFileSessionStore(dir)
  const first = fixture(previous)
  const request = user('запомни')
  await first.run([request]); await first.adapter.dispose(); await previous.close()
  const history = [request, createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: base }), user('продолжи')]
  const store = createFileSessionStore(dir)
  const next = fixture(store)
  next.link.resumeSession.mockRejectedValueOnce(error)
  await expect(next.run(history)).rejects.toMatchObject({ code: 'AGY_SESSION_RESUME_TEMPORARY' })
  expect(next.link.prompt).not.toHaveBeenCalled()
  expect((await store.get(key))?.sessionId).toBe('original')
  await next.run(history)
  expect(next.link.resumeSession.mock.calls.map(([p]) => p.sessionId)).toEqual(['original', 'original'])
  expect(next.link.newSession).not.toHaveBeenCalled()
  expect(next.link.prompt).toHaveBeenCalledTimes(1)
})

it('после выполнения инструмента и потери подтверждения не повторяет ни вызов, ни prompt после перезапуска', async () => {
  const dir = await directory()
  const store = createFileSessionStore(dir)
  const first = fixture(store)
  const client = new Client({ name: 'local-fake', version: '1' })
  dispose.push(() => client.close())
  const tools: GenerateOptions['tools'] = [{ name: 'increment', description: 'increment counter', parameters: { type: 'object', properties: {} } }]
  first.link.prompt.mockImplementationOnce(async () => {
    await client.connect(new StreamableHTTPClientTransport(new URL(first.adapter.bridge.url!), { requestInit: { headers: { authorization: `Bearer ${first.adapter.bridge.tokenFor(key)}` } } }))
    await client.callTool({ name: 'increment', arguments: {} })
    throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'connection lost')
  })
  const execute = vi.fn(() => '1')
  const request = user('увеличь счётчик')
  const chunks = await first.run([request], tools)
  const blocks = chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : [])
  const call = blocks.find(block => block.type === 'tool-call')!
  const history = [request, createAssistantMessage({ content: blocks, source: base }), createToolResultMessage({ callId: call.id, content: [{ type: 'text', text: execute() }], isError: false })]
  expect((await first.run(history, tools)).at(-1)).toMatchObject({ reason: { kind: 'error' } })
  await first.adapter.dispose(); await store.close()
  const restarted = fixture(createFileSessionStore(dir))
  await expect(restarted.run(history, tools)).rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })
  await expect(restarted.run([request], tools)).rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })
  expect(execute).toHaveBeenCalledTimes(1)
  expect(first.link.prompt).toHaveBeenCalledTimes(1)
  expect(restarted.link.prompt).not.toHaveBeenCalled()
  expect(restarted.link.newSession).not.toHaveBeenCalled()
  await restarted.run([...history, user('новый запрос')])
  expect(restarted.link.prompt).toHaveBeenCalledTimes(1)
})
