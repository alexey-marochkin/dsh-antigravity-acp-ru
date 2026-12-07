import { afterEach, describe, expect, it } from 'vitest'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { PromptResponse, SessionNotification } from '@agentclientprotocol/sdk'
import type { AgentLink, AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { SessionStore } from '../src/session/session-store.js'
import { ACP_EXECUTOR_JSON_NOTICE } from '../src/session/turn-runner.js'

const PROVIDER = 'antigravity-acp'
const MODEL = 'gemini-4-carbon'
const CHAT = 'dsh-executor-json' as GenerateOptions['sessionId']
const NOTICE = ACP_EXECUTOR_JSON_NOTICE
const USER_FIRST = 'Запомни контрольный маркер АЛЬФА-113.'
const REPLY_FIRST = 'Маркер АЛЬФА-113 сохранён.'
const USER_NEXT = 'Назови контрольный маркер.'
const REPLY_NEXT = 'Контрольный маркер: АЛЬФА-113.'
const SYSTEM = 'Ответь по-русски и не вызывай инструменты.'

type Update = SessionNotification['update']
type Reply = { updates: Update[]; response?: PromptResponse }

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
})

// Формирует входящее текстовое уведомление ACP.
function message(text: string): Update {
  return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
}

// Разбивает точное уведомление об ошибке между двумя чанками.
function failedReply(...extras: Update[]): Reply {
  return { updates: [...extras, message(NOTICE.slice(0, 17)), message(NOTICE.slice(17))] }
}

// Проверяет настоящий адаптер; ACP-сообщения и карта сессий остаются в памяти.
function scenario(...replies: Reply[]) {
  const prompts: Array<{ sessionId: string; text: string }> = []
  const lifecycle: string[] = []
  let handlers: AgentLinkHandlers | undefined
  let nextSession = 0
  const link: Pick<AgentLink, 'closed' | 'supportsSystemPromptAppend' | 'newSession' | 'closeSession' | 'cancel' | 'prompt'> = {
    closed: false,
    supportsSystemPromptAppend: () => false,
    newSession: async () => {
      const sessionId = `acp-${++nextSession}`
      lifecycle.push(`new:${sessionId}`)
      return { sessionId, configOptions: [{
        type: 'select', id: 'model', name: 'Model', category: 'model',
        currentValue: MODEL, options: [{ value: MODEL, name: MODEL }],
      }] }
    },
    closeSession: async (sessionId) => { lifecycle.push(`close:${sessionId}`) },
    cancel: async () => {},
    prompt: async ({ sessionId, prompt }) => {
      const reply = replies[prompts.length]
      prompts.push({ sessionId, text: prompt.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n') })
      lifecycle.push(`prompt:${sessionId}`)
      if (!reply) throw new Error('В тесте не предусмотрена дополнительная попытка')
      for (const update of reply.updates) handlers?.onSessionUpdate?.({ sessionId, update })
      return reply.response ?? { stopReason: 'end_turn' }
    },
  }
  const store = new SessionStore({ load: async () => ({}), save: () => {} })
  const adapter = new AntigravityAcpAdapter({
    catalog: new CatalogStore({ acpVersion: '1.5.2' }),
    getLink: async (nextHandlers) => { handlers = nextHandlers; return link as AgentLink },
    recycleLink: async () => {},
    readSettings: () => ({ idleRecycleMs: 0 }),
    sessionStore: store,
  })
  cleanup.push(async () => { await adapter.dispose(); await store.close() })

  // Собирает ровно те чанки, которые производственный поток передаёт DSH.
  async function run(messages: GenerateOptions['messages']): Promise<StreamChunk[]> {
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({ provider: PROVIDER, model: MODEL, sessionId: CHAT, system: SYSTEM, messages })) {
      chunks.push(chunk)
    }
    return chunks
  }
  return { lifecycle, prompts, store, run }
}

// Создаёт обычное пользовательское сообщение для истории DSH.
function user(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

// Начинает чат успешным ходом и возвращает ту же историю с новым запросом.
async function advanceChat(test: ReturnType<typeof scenario>): Promise<GenerateOptions['messages']> {
  const first = user(USER_FIRST)
  const chunks = await test.run([first])
  expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  const blocks = chunks.flatMap((chunk) => chunk.type === 'block-end' ? [chunk.block] : [])
  const answer = createAssistantMessage({ content: blocks, source: { provider: PROVIDER, model: MODEL } })
  return [first, answer, user(USER_NEXT)]
}

describe('Автоповтор точного сбоя JSON в Antigravity ACP', () => {
  it('не отдаёт сбой в DSH и повторяет запрос с историей под тем же ID чата', async () => {
    const test = scenario({ updates: [message(REPLY_FIRST)] }, failedReply(), { updates: [message(REPLY_NEXT)] })
    const history = await advanceChat(test)
    const chunks = await test.run(history)

    expect(test.lifecycle).toEqual(['new:acp-1', 'prompt:acp-1', 'prompt:acp-1', 'close:acp-1', 'new:acp-2', 'prompt:acp-2'])
    expect(test.prompts[1]?.text).toContain(USER_NEXT)
    expect(test.prompts[1]?.text).not.toContain(USER_FIRST)
    for (const text of [SYSTEM, USER_FIRST, REPLY_FIRST, USER_NEXT]) expect(test.prompts[2]?.text).toContain(text)
    expect(test.prompts[2]?.text).not.toContain(NOTICE)
    expect(await test.store.get(`${CHAT}::chat`)).toMatchObject({ sessionId: 'acp-2', sentCount: history.length })
    expect(chunks.flatMap((chunk) => chunk.type === 'text-delta' ? [chunk.text] : []).join('')).toBe(REPLY_NEXT)
    expect(chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block))
      .toEqual([{ type: 'text', text: REPLY_NEXT }])
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toEqual([{ type: 'finish', reason: { kind: 'stop' } }])
    expect(JSON.stringify(chunks)).not.toContain(NOTICE)
  })

  it('не повторяет запрос второй раз, если новая сессия вернула тот же сбой', async () => {
    const test = scenario({ updates: [message(REPLY_FIRST)] }, failedReply(), failedReply())
    const chunks = await test.run(await advanceChat(test))

    expect(test.prompts.map((prompt) => prompt.sessionId)).toEqual(['acp-1', 'acp-1', 'acp-2'])
    expect(test.lifecycle.filter((event) => event.startsWith('new:'))).toEqual(['new:acp-1', 'new:acp-2'])
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toEqual([
      expect.objectContaining({ reason: { kind: 'error', failure: expect.objectContaining({ code: 'AGY_UPSTREAM_ERROR_NOTICE' }) } }),
    ])
  })

  it('не повторяет запрос, который впервые отправлен в свежую сессию', async () => {
    const test = scenario(failedReply())
    const chunks = await test.run([user(USER_FIRST)])

    expect(test.prompts.map((prompt) => prompt.sessionId)).toEqual(['acp-1'])
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
  })

  it.each<{ name: string; reply: Reply; visible?: string }>([
    { name: 'полезный текст', reply: failedReply(message('Часть ответа сохранена. ')), visible: 'Часть ответа сохранена.' },
    { name: 'reasoning', reply: failedReply({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Ход мысли.' } }), visible: 'Ход мысли.' },
    { name: 'usage_update', reply: failedReply({ sessionUpdate: 'usage_update', used: 2, size: 1024 }) },
    { name: 'итоговый usage', reply: { ...failedReply(), response: {
      stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    } } },
    { name: 'вызов инструмента', reply: failedReply({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Проверка', status: 'pending' }) },
    { name: 'другая ошибка', reply: { updates: [message('⚠ RESOURCE_EXHAUSTED (code 429): quota')] } },
    { name: 'иной stopReason', reply: { ...failedReply(), response: { stopReason: 'refusal' } } },
  ])('не повторяет запрос при условии «$name»', async ({ reply, visible }) => {
    const test = scenario({ updates: [message(REPLY_FIRST)] }, reply)
    const chunks = await test.run(await advanceChat(test))

    expect(test.prompts.map((prompt) => prompt.sessionId)).toEqual(['acp-1', 'acp-1'])
    expect(test.lifecycle.filter((event) => event.startsWith('new:'))).toEqual(['new:acp-1'])
    if (visible) expect(JSON.stringify(chunks)).toContain(visible)
  })
})
