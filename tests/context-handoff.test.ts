import { Context } from '@deepseek-ai/cordis'
import {
  LlmRuntime, ToolCallId, createAssistantMessage, createDeveloperMessage, createSystemMessage,
  createToolResultMessage, createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { PromptResponse } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentLinkError, AGY_LINK_ERROR, type AgentLink, type AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { buildFullPrompt, FULL_PROMPT_BYTE_BUDGET, parsePromptTranscript } from '../src/session/transcript.js'

// В тестовой композиции эти вызовы создают тесты, а не пакет адаптера.
declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    compaction: true
    'bili-summary': true
    'session-title': true
    auxiliary: true
  }
}

const route = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
const overflow = { type: 'finish', reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' } } }
const tool = { name: 'read', description: 'Файл', parameters: { type: 'object' } }
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

// Синтетическое сообщение с теми же полями источника, что у соответствующего плагина хоста.
function user(text: string, kind = 'user', form?: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind, form } as never })
}

// Реальные LlmRuntime и адаптер; только граница ACP подменена локальным приёмником без сети и учётных данных.
function harness(reply = 'Принято', response: PromptResponse = { stopReason: 'end_turn' }) {
  const llm = new LlmRuntime(new Context())
  const catalog = new CatalogStore({ acpVersion: 'offline', canReadImages: () => true })
  catalog.selectAccount({ id: 'alpha' })
  catalog.setImageSupported(true)
  let handlers: AgentLinkHandlers | undefined
  let next = 0
  const newSession = vi.fn(async (_input: Parameters<AgentLink['newSession']>[0]) => ({
    sessionId: `acp-${++next}`,
    configOptions: [{ type: 'select', id: 'model', category: 'model', currentValue: route.model,
      name: 'Модель', options: [{ value: route.model, name: route.model }] }],
  }))
  const prompt = vi.fn(async ({ sessionId }: Parameters<AgentLink['prompt']>[0]) => {
    handlers?.onSessionUpdate?.({ sessionId, update: { sessionUpdate: 'usage_update', size: 900_000, used: 654 } })
    handlers?.onSessionUpdate?.({ sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } })
    return response
  })
  const link = { closed: false, newSession, prompt, closeSession: vi.fn(async () => {}),
    supportsSystemPromptAppend: () => false, initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } } }
  const getLink = vi.fn(async (nextHandlers: AgentLinkHandlers) => { handlers = nextHandlers; return link as unknown as AgentLink })
  const adapter = new AntigravityAcpAdapter({ catalog, getLink, recycleLink: async () => {},
    canReadImages: () => true, readImage: async ref => ({ ref, data: Uint8Array.of(42) }), readSettings: () => ({}) })
  const remove = llm.registerAdapter([route.provider], adapter)
  cleanup.push(async () => { remove(); await adapter.dispose() })
  // Отправляет запрос через полную проекцию DSH, а не напрямую в сериализатор.
  async function run(messages: RequestMessage[], options: Partial<GenerateOptions> = {}) {
    const chunks: StreamChunk[] = []
    for await (const chunk of llm.stream({ ...route, sessionId: 'original' as GenerateOptions['sessionId'], messages, ...options })) chunks.push(chunk)
    return chunks
  }
  return { llm, adapter, link, getLink, catalog, run }
}

describe('Смена маршрута DSH и служебное сжатие Antigravity', () => {
  it.each(['compaction', 'bili-summary'] as const)('передаёт один готовый промпт %s целиком и без инструментов', async purpose => {
    const { run, link, adapter } = harness()
    const text = 'Я'.repeat(FULL_PROMPT_BYTE_BUDGET / 2)
    const request = Object.freeze({ ...user(text) })
    const chunks = await run([request], { purpose, tools: [tool], toolHistory: { tools: [tool], updates: [] } })
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(link.newSession.mock.calls[0]?.[0]).toMatchObject({ mcpServers: [], _meta: { antigravity: { enabledTools: [], eagerMcpServers: [] } } })
    expect(adapter.bridge.listening).toBe(false)
    expect(link.prompt.mock.calls[0]?.[0].prompt).toEqual([{ type: 'text', text }])
    expect(link.closeSession).toHaveBeenCalledWith('acp-1')
  })

  it.each(['compaction', 'bili-summary'] as const)('отклоняет слишком большую порцию %s до вызова ACP', async purpose => {
    const { run, link, getLink } = harness()
    const chunks = await run([user('Ранний запрос'), user('🌲'.repeat(37_500)), user('Сделай резюме')], { purpose, tools: [tool] })
    expect(chunks).toMatchObject([overflow])
    expect(getLink).not.toHaveBeenCalled()
    expect(link.prompt).not.toHaveBeenCalled()
  })

  it('передаёт системные блоки, историю и последнюю инструкцию по одному разу, не перезаписывая активный чат', async () => {
    const { run, link } = harness()
    const first = user('Начало')
    const assistant = createAssistantMessage({ content: [{ type: 'text', text: 'Принято' }], source: route })
    await run([first])
    const chunks = await run([createSystemMessage('Правило'), first, assistant,
      { role: 'user', content: [{ type: 'text', text: 'Сверни историю' }] }], { purpose: 'compaction', system: 'Ограничение', tools: [tool] })
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    const prompt = link.prompt.mock.calls[1]![0].prompt.flatMap(b => b.type === 'text' ? [b.text] : []).join('')
    for (const text of ['Ограничение', 'Правило', 'Начало', 'Принято', 'Сверни историю']) expect(prompt.split(text)).toHaveLength(2)
    expect(prompt).not.toMatch(/dsh-tool-|dsh-current-request/)
    await run([first, assistant, user('Продолжение')])
    expect(link.prompt.mock.calls.map(([p]) => p.sessionId)).toEqual(['acp-1', 'acp-2', 'acp-1'])
  })

  it('не теряет контрольные точки с обеих сторон текущего запроса, инструкции и последний снимок при холодном переходе', async () => {
    const first = user('Первая свёртка', 'compact-checkpoint')
    const second = user('Вторая свёртка', 'compact-checkpoint')
    const items = [createSystemMessage('Правила'), first, user('Файл инструкций', 'agent-instructions', 'instructions'),
      user('Актуальные настройки', 'runtime-context', 'snapshot'), user('А'.repeat(120_000)),
      user('Продолжить'), second, ...Array.from({ length: 150 }, () => createAssistantMessage({
        source: { provider: 'chatgpt-codex', model: 'gpt-6.3-astra' }, content: [{ type: 'text', text: 'лог '.repeat(400) }],
      }))]
    const blocks = await buildFullPrompt(undefined, items, [tool], { supported: false, byteBudget: 10_000 })
    const text = blocks.flatMap(b => b.type === 'text' ? [b.text] : []).join('')
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(10_000)
    for (const value of ['Правила', 'Первая свёртка', 'Файл инструкций', 'Актуальные настройки', 'Вторая свёртка']) expect(text).toContain(value)
    expect(blocks.at(-1)).toMatchObject({ type: 'text', text: expect.stringContaining('Продолжить') })
  })

  it('удерживает ранние вопросы после checkpoint раньше старого технического вывода', async () => {
    const blocks = await buildFullPrompt(undefined, [user('Сводка', 'compact-checkpoint'), user('Прежняя задача'),
      createAssistantMessage({ source: route, content: [{ type: 'text', text: 'А'.repeat(120_000) }] }), user('Продолжай')], [], { supported: false })
    expect(JSON.stringify(blocks)).toContain('Прежняя задача')
    expect(JSON.stringify(blocks)).not.toContain('А'.repeat(100))
  })

  it('не продолжает несжатую ACP-сессию после checkpoint между ходами, затем переиспользует новую', async () => {
    const { run, link } = harness()
    await run([user('До сжатия')])
    const checkpoint = user('Контрольная точка', 'compact-checkpoint')
    const next = user('Продолжить')
    await run([checkpoint, next])
    await run([checkpoint, next, createAssistantMessage({ source: route, content: [{ type: 'text', text: 'Принято' }] }), user('Ещё')])
    expect(link.prompt.mock.calls.map(([p]) => p.sessionId)).toEqual(['acp-1', 'acp-2', 'acp-2'])
    const text = JSON.stringify(link.prompt.mock.calls[1]?.[0].prompt)
    expect(text).toContain('Контрольная точка')
    expect(text).not.toContain('До сжатия')
  })

  it('обновляет сессию и при добавленном checkpoint после совпадающего префикса', async () => {
    const { run, link } = harness()
    const first = user('Вопрос')
    await run([first])
    await run([first, createAssistantMessage({ source: route, content: [{ type: 'text', text: 'Принято' }] }),
      user('Новая сводка', 'compact-checkpoint'), user('Продолжай')])
    expect(link.prompt.mock.calls.map(([p]) => p.sessionId)).toEqual(['acp-1', 'acp-2'])
  })

  it('не отправляет неподъёмный checkpoint или текущий запрос, не искажает байты UTF-8', async () => {
    const { run, link } = harness()
    for (const messages of [[user('Я'.repeat(80_000), 'compact-checkpoint'), user('Новый запрос')], [user('🌲'.repeat(40_000))]]) {
      expect(await run(messages)).toMatchObject([overflow])
    }
    expect(link.prompt).not.toHaveBeenCalled()
  })

  it('сохраняет только действующие именованные секции DSH вместо устаревших дельт', async () => {
    const section = (name: string, text: string) => ({ ...createSystemMessage(text),
      source: { kind: 'system-prompt' as const, sections: [{ name, state: 'active' as const, order: 2, contentIndex: 0 }] } })
    const blocks = await buildFullPrompt(undefined, [section('base', 'Актуальное правило'), section('old', 'Х'.repeat(90_000)),
      section('old', 'Новое правило'), user('История', 'compact-checkpoint'), user('Что дальше?')], [], { supported: false })
    const text = JSON.stringify(parsePromptTranscript(blocks).entries)
    expect(text).toContain('Актуальное правило')
    expect(text).toContain('Новое правило')
    expect(text).toContain('История')
    expect(text).not.toContain('Х'.repeat(100))
  })

  it('учитывает reset и retired, не делает checkpoint очередным заданием', async () => {
    const reset = { ...createSystemMessage('Правило после сброса'), source: { kind: 'system-prompt' as const, reset: true as const,
      sections: [{ name: 'policy', state: 'active' as const, order: 0, contentIndex: 0 }] } }
    const retired = { ...createSystemMessage('Дельта отменена'), source: { kind: 'system-prompt' as const,
      sections: [{ name: 'delta', state: 'retired' as const, noticeIndex: [0] }] } }
    const delta = { ...createSystemMessage('Снятое правило'), source: { kind: 'system-prompt' as const,
      sections: [{ name: 'delta', state: 'active' as const, order: 1, contentIndex: 0 }] } }
    const blocks = await buildFullPrompt(undefined, [createSystemMessage('До сброса'.repeat(20_000)), reset, delta, retired,
      user('Вопрос'), user('Справочная история', 'compact-checkpoint')], [], { supported: false })
    const text = JSON.stringify(blocks)
    expect(text).toContain('Правило после сброса')
    expect(text).not.toMatch(/Снятое правило|До сброса|Дельта отменена/)
    expect(text.split('Справочная история')).toHaveLength(2)
    expect(blocks.at(-1)).toMatchObject({ type: 'text', text: expect.stringContaining('Вопрос') })
  })

  it('при повторном использовании доставляет заменённые system и runtime-context без повторения истории', async () => {
    const { run, link } = harness()
    const question = user('Вопрос в первом ходе')
    await run([createSystemMessage('старые правила'), user('старое состояние', 'runtime-context', 'snapshot'), question])
    const assistant = createAssistantMessage({ content: [{ type: 'text', text: 'Принято' }], source: route })
    const next = [createSystemMessage('новые правила'), user('новое состояние', 'runtime-context', 'snapshot'), question, assistant, user('Продолжение')]
    await run(next)
    const text = JSON.stringify(link.prompt.mock.calls[1]?.[0].prompt)
    expect(text).toContain('новые правила')
    expect(text).toContain('новое состояние')
    expect(text).not.toContain('Вопрос в первом ходе')
    await run([...next, createAssistantMessage({ content: assistant.content, source: route }), user('Готово')])
    expect(link.newSession).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(link.prompt.mock.calls[2]?.[0].prompt)).not.toMatch(/новые правила|новое состояние/)
  })

  it('не дублирует system из метаданных в порции сжатия, не смешивает её с системными сообщениями', async () => {
    const { run, link } = harness()
    link.supportsSystemPromptAppend = () => true
    await run([createSystemMessage('Из истории'), user('Сверни')], { purpose: 'compaction', system: 'Из метаданных' })
    expect(link.newSession.mock.calls[0]?.[0]._meta).toMatchObject({ antigravity: { systemPrompt: { append: 'Из метаданных' } } })
    const prompt = JSON.stringify(link.prompt.mock.calls[0]?.[0].prompt)
    expect(prompt).not.toContain('Из метаданных')
    expect(prompt).toContain('Из истории')
    expect(prompt).toContain('Сверни')
  })

  it('восстанавливает входные блоки и инструменты DSH 0.3 после перехода с Codex', async () => {
    const { run, llm, link } = harness()
    const message = createDeveloperMessage({ source: { kind: 'tool-registry' } as never,
      content: [{ type: 'tool-addition', toolName: tool.name }] })
    const image = { attachmentId: 'pic', mediaType: 'image/png', width: 1, height: 1, bytes: 1 } as const
    const question = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Проверь' },
      { type: 'image', attachment: image as never }] })
    const reply = createAssistantMessage({ source: { provider: 'chatgpt-codex', model: 'astra' },
      content: [{ type: 'tool-call', name: tool.name, id: ToolCallId('t1'), arguments: '{}' }] })
    const result = createToolResultMessage({ callId: ToolCallId('t1'), content: [{ type: 'text', text: 'Ответ' }], isError: false })
    const chunks = await run([createSystemMessage('Ограничения'), user('Булева проверка', 'compact-checkpoint'), question, message, reply, result],
      { tools: [tool], toolHistory: { tools: [], updates: [{ messageId: message.id, additions: [tool] }] } })
    expect(chunks.at(-1)).toMatchObject({ reason: { kind: 'stop' } })
    expect(chunks.some(c => c.type === 'usage')).toBe(false)
    const blocks = link.prompt.mock.calls[0]![0].prompt
    expect(blocks).toContainEqual({ type: 'image', mimeType: 'image/png', data: 'Kg==' })
    const text = JSON.stringify(blocks)
    for (const part of ['read(', 'Ограничения', 'Булева проверка', 'Проверь', 'Ответ']) expect(text).toContain(part)
    expect((await llm.resolveModelInfo(route.provider, route.model)).context?.contextWindow).toBe(900_000)
  })

  it('передаёт точное одиночное usage, не подставляет usage_update.used и не синтезирует кэш', async () => {
    const { run } = harness('Готово', { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 7, totalTokens: 17 } })
    expect((await run([user('Запрос')])).filter(c => c.type === 'usage')).toEqual([{ type: 'usage', usage: { inputTokens: 10, outputTokens: 7, totalTokens: 17 } }])
  })

  it('распознаёт отказ JSON-RPC, даже если описание переполнения только в данных', async () => {
    const { run, link } = harness()
    link.prompt.mockRejectedValueOnce(new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'INVALID_ARGUMENT', {
      jsonRpc: { code: -32602, message: 'INVALID_ARGUMENT', data: { error: { code: 'context_length_exceeded' } } },
    }))
    expect((await run([user('Проверить')])).at(-1)).toMatchObject(overflow)
  })

  it('не повторяет шаг по коду авторизации или квоты с посторонним текстом об окне', async () => {
    const { run, link } = harness()
    for (const code of [-32000, 429]) {
      link.prompt.mockRejectedValueOnce(new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'Отклонено', {
        jsonRpc: { code, message: 'context_length_exceeded' },
      }))
      expect((await run([user('Вопрос')])).at(-1)).toMatchObject({ reason: { kind: 'error', failure: { code: AGY_LINK_ERROR.AGENT_REFUSED } } })
    }
  })

  it.each(['⚠ INVALID_ARGUMENT (code 400): The input token count (999) exceeds the maximum number of tokens allowed (900).',
    '⚠ INVALID_ARGUMENT (code 400): prompt is too long: 100001 tokens > 100000 maximum',
    'Agent execution error: Your input exceeds the context window of this model.'])('распознаёт служебный отказ %s', async notice => {
    const { run } = harness(notice)
    expect((await run([user('Проверить')])).at(-1)).toMatchObject(overflow)
  })

  it.each([['⚠ RESOURCE_EXHAUSTED (code 429): rate limit', 'error'], ['⚠ INVALID_ARGUMENT (code 400): malformed tool', 'error'],
    ['Вот пример ошибки: context_length_exceeded', 'stop']])('не путает с переполнением %s', async (reply, kind) => {
    const { run } = harness(reply)
    const last = (await run([user('Проверить')])).at(-1)
    expect(last).toMatchObject({ reason: { kind } })
    expect(last).not.toMatchObject(overflow)
  })

  it('учитывает отмену и не смешивает поколения каталога при prepareCall', async () => {
    const { adapter, catalog, link } = harness()
    const signal = AbortSignal.abort()
    await expect(adapter.resolveModel(route.provider, route.model, signal)).rejects.toMatchObject({ code: 'AGY_ABORTED' })
    await expect(adapter.prepareCall(route.provider, route.model, signal)).rejects.toMatchObject({ code: 'AGY_ABORTED' })
    const call = await adapter.prepareCall(route.provider, route.model)
    catalog.selectAccount({ id: 'beta' })
    await expect(call.stream({ ...route, messages: [user('Запрос')] })[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'AGY_ACCOUNT_CHANGED' })
    expect(link.prompt).not.toHaveBeenCalled()
  })
})
