/**
 * Регрессионные тесты стабильности (v1.2.4-ru.12):
 * - Гарантированное соблюдение FULL_PROMPT_BYTE_BUDGET при холодном реплее длинного хода
 *   (сжатие аргументов tool-call, reasoning/text, усечение гигантского последнего tool-result,
 *   отбрасывание сотен ранних промежуточных шагов текущего хода);
 * - Защита AgentLink.request от unhandledRejection при отказе backpressure write после таймаута/abort;
 * - Очистка active/isLinkBusy в adapter при abort до startPrompt, abort перед deliverToolResults и releaseConversation;
 * - Изоляция гонки отмены запуска в AcpRuntimeManager;
 * - Защита слушателей в McpToolBridge и распознавание ⚠ Verification Required.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { AnyMessage, InitializeResponse, PromptResponse, Stream } from '@agentclientprotocol/sdk'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { buildFullPrompt, fitMessagesToBudget, parsePromptTranscript } from '../src/session/transcript.js'
import type { FullPromptBudgetReport } from '../src/session/transcript.js'
import { describeUpstreamErrorNotice } from '../src/session/turn-runner.js'
import { AgentLink, AGY_LINK_ERROR } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { SessionStore } from '../src/session/session-store.js'
import { McpToolBridge } from '../src/bridge/mcp-bridge.js'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import { renameSyncWithRetry, renameWithRetry, writeAtomicText } from '../src/storage/atomic-json.js'

const TEST_TOOLS: ToolSchema[] = [{
  name: 'read',
  description: 'read file',
  parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
}]

function utf8(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

describe('стабильность холодного реплея fitMessagesToBudget / buildFullPrompt', () => {
  it('сжимает большие аргументы ранних assistant tool-calls в длинном текущем ходе и укладывается в бюджет', async () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'Сделай крупный рефакторинг всех модулей' }], source: { kind: 'user' } })
    const bigArg = JSON.stringify({ file_path: 'a.ts', content: 'A'.repeat(35_000) })
    const bigArg2 = JSON.stringify({ file_path: 'b.ts', content: 'B'.repeat(35_000) })
    const smallArg = JSON.stringify({ file_path: 'c.ts', content: 'console.log(1)' })

    const a1 = createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c1'), name: 'write', arguments: bigArg }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const t1 = createToolResultMessage({ callId: ToolCallId('c1'), content: [{ type: 'text', text: 'ok 1' }], isError: false })
    const a2 = createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c2'), name: 'write', arguments: bigArg2 }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const t2 = createToolResultMessage({ callId: ToolCallId('c2'), content: [{ type: 'text', text: 'ok 2' }], isError: false })
    const a3 = createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('c3'), name: 'write', arguments: smallArg }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const t3 = createToolResultMessage({ callId: ToolCallId('c3'), content: [{ type: 'text', text: 'ФИНАЛЬНЫЙ_РЕЗУЛЬТАТ_ИНСТРУМЕНТА' }], isError: false })

    const messages: RequestMessage[] = [u1, a1, t1, a2, t2, a3, t3]
    let report: FullPromptBudgetReport | undefined
    const budget = 15_000
    const blocks = await buildFullPrompt('system prompt', messages, [], {
      supported: false,
      byteBudget: budget,
      onBudget: (r) => { report = r },
    })
    const texts = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : []))
    const totalBytes = utf8(texts.join(''))

    expect(totalBytes).toBeLessThanOrEqual(budget)
    expect(report).toBeDefined()
    expect(report!.elidedToolCalls).toBeGreaterThanOrEqual(2)
    expect(report!.finalBytes).toBe(totalBytes)

    // Сохраняются id и name у tool-call, валидный JSON в arguments, последний assistant, последний tool и текущий запрос.
    const parsed = parsePromptTranscript(blocks)
    const firstAssistant = parsed.entries.find((e) => e.role === 'assistant')
    expect(firstAssistant).toBeDefined()
    const tc = firstAssistant!.content[0] as { type: string; id: string; name: string; arguments: string }
    expect(tc.type).toBe('tool-call')
    expect(tc.id).toBe('c1')
    expect(tc.name).toBe('write')
    expect(() => JSON.parse(tc.arguments)).not.toThrow()
    expect(tc.arguments).toContain('_omitted')
    expect(texts.join('')).toContain('ФИНАЛЬНЫЙ_РЕЗУЛЬТАТ_ИНСТРУМЕНТА')
    expect(texts.at(-1)).toContain('Сделай крупный рефакторинг всех модулей')
  })

  it('усекает гигантский последний tool-result с сохранением головы и хвоста UTF-8, не выходя за бюджет', async () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'Прочитай огромный файл' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('r1'), name: 'read', arguments: '{"file_path":"big.log"}' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const giantText = `НАЧАЛО_ФАЙЛА:${'Ж'.repeat(60_000)}:КОНЕЦ_ФАЙЛА`
    const t1 = createToolResultMessage({ callId: ToolCallId('r1'), content: [{ type: 'text', text: giantText }], isError: false })

    const budget = 12_000
    let report: FullPromptBudgetReport | undefined
    const blocks = await buildFullPrompt('sys', [u1, a1, t1], [], {
      supported: false,
      byteBudget: budget,
      onBudget: (r) => { report = r },
    })
    const joined = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
    expect(utf8(joined)).toBeLessThanOrEqual(budget)
    expect(report?.elidedToolResults).toBe(1)
    expect(joined).toContain('НАЧАЛО_ФАЙЛА:')
    expect(joined).toContain(':КОНЕЦ_ФАЙЛА')
    expect(joined).toContain('середина результата инструмента усечена')
    expect(joined).not.toContain('\uFFFD')
  })

  it('отбрасывает ранние промежуточные шаги текущего хода, если их сотни, сохраняя текущий запрос и последний шаг', () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'Длинная серия мелких шагов' }], source: { kind: 'user' } })
    const messages: RequestMessage[] = [u1]
    for (let i = 0; i < 80; i += 1) {
      messages.push(createAssistantMessage({
        content: [{ type: 'tool-call', id: ToolCallId(`k${i}`), name: 'read', arguments: `{"i":${i}}` }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      }))
      messages.push(createToolResultMessage({
        callId: ToolCallId(`k${i}`),
        content: [{ type: 'text', text: `result-${i}` }],
        isError: false,
      }))
    }
    const budget = 4_000
    const { messages: fitted, report } = fitMessagesToBudget(messages, 500, budget)
    expect(report.finalBytes).toBeLessThanOrEqual(budget)
    expect(report.droppedMessages).toBeGreaterThan(0)
    expect(JSON.stringify(fitted)).toContain('Длинная серия мелких шагов')
    expect(JSON.stringify(fitted)).toContain('result-79')
    expect(JSON.stringify(fitted)).toContain('промежуточных шагов текущего хода')
  })

  it('сжимает длинные reasoning/text блоки assistant при переполнении и укладывается в бюджет', () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'Объясни архитектуру' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({
      content: [
        { type: 'reasoning', text: 'Длинное рассуждение '.repeat(2_000) },
        { type: 'text', text: 'Промежуточный текст '.repeat(2_000) },
        { type: 'tool-call', id: ToolCallId('r1'), name: 'read', arguments: '{"file_path":"a.ts"}' },
      ],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const t1 = createToolResultMessage({ callId: ToolCallId('r1'), content: [{ type: 'text', text: 'КЛЮЧЕВОЙ_РЕЗУЛЬТАТ' }], isError: false })
    const budget = 4_000
    const { messages: fitted, report } = fitMessagesToBudget([u1, a1, t1], 500, budget)
    expect(report.finalBytes).toBeLessThanOrEqual(budget)
    expect(JSON.stringify(fitted)).toContain('КЛЮЧЕВОЙ_РЕЗУЛЬТАТ')
    expect(JSON.stringify(fitted)).toContain('более ранний блок рассуждений пропущен')
    expect(JSON.stringify(fitted)).toContain('более ранний блок текста пропущен')
  })
})

describe('стабильность AgentLink: отсутствие unhandledRejection и отмена initialize', () => {
  it('не генерирует unhandledRejection, когда write() падает после таймаута запроса', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      let rejectWrite!: (err: Error) => void
      const stream: Stream = {
        readable: new ReadableStream<AnyMessage>({ start() { /* держим открытым */ } }),
        writable: new WritableStream<AnyMessage>({
          write() {
            return new Promise<void>((_resolve, reject) => { rejectWrite = reject })
          },
        }),
      }
      const link = new AgentLink({ stream, requestTimeoutMs: 30, closeTimeoutMs: 20 })
      link.start()
      await expect(link.request('session/list', {})).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
      // Имитируем отложенный сбой write после того, как Promise.race уже завершился по таймауту.
      rejectWrite(new Error('EPIPE: broken pipe'))
      await new Promise((resolve) => setTimeout(resolve, 40))
      await link.close()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('немедленно отменяет initialize() при срабатывании AbortSignal', async () => {
    const stream: Stream = {
      readable: new ReadableStream<AnyMessage>({ start() { /* агент молчит */ } }),
      writable: new WritableStream<AnyMessage>({ write() { /* ok */ } }),
    }
    const link = new AgentLink({ stream, handshakeTimeoutMs: 30_000, closeTimeoutMs: 20 })
    link.start()
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('cancelled')), 25)
    await expect(link.initialize({}, { signal: ac.signal })).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
    await link.close()
  })
})

describe('стабильность AntigravityAcpAdapter: очистка active и безопасная отмена', () => {
  function createFakeLink() {
    let promptResolver: ((value: PromptResponse) => void) | undefined
    let closedCount = 0
    let cancelCount = 0
    const link = {
      closed: false,
      initializeResponse: {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { promptCapabilities: { image: false }, _meta: { antigravity: { systemPrompt: { append: true } } } },
      } as unknown as InitializeResponse,
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      newSession: async () => ({
        sessionId: 'sess-1',
        configOptions: [{
          id: 'model',
          name: 'Model',
          type: 'select',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon', name: 'Neon' }],
        }],
      }),
      closeSession: async () => { closedCount += 1 },
      cancel: async () => { cancelCount += 1 },
      prompt: () => new Promise<PromptResponse>((resolve) => { promptResolver = resolve }),
      setConfigOption: async () => ({ configOptions: [] }),
      setMode: async () => ({}),
      close: async () => { link.closed = true },
    }
    return {
      link: link as unknown as AgentLink,
      resolvePrompt: (res: PromptResponse) => promptResolver?.(res),
      stats: () => ({ closedCount, cancelCount }),
    }
  }

  it('очищает active и isLinkBusy, если abort случился во время markInFlightBeforePrompt до startPrompt', async () => {
    const catalog = new CatalogStore({ acpVersion: '1.5.2' })
    const fake = createFakeLink()
    let releaseSave!: () => void
    const blockingStore = new SessionStore({
      load: async () => ({}),
      save: () => new Promise<void>((resolve) => { releaseSave = resolve }),
    })
    const adapter = new AntigravityAcpAdapter({
      catalog,
      getLink: async () => fake.link,
      recycleLink: async () => undefined,
      sessionStore: blockingStore,
      readSettings: () => ({ resumeSessions: true, cancelGraceMs: 50 }),
    })
    const ac = new AbortController()
    const options: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'chat-abort-inflight' as GenerateOptions['sessionId'],
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })],
      signal: ac.signal,
    }
    const run = collect(adapter.stream(options))
    // Ждём пока выполнение дойдёт до save в markInFlightBeforePrompt, затем отменяем.
    await new Promise((resolve) => setTimeout(resolve, 30))
    ac.abort(new Error('user stop'))
    await expect(run).rejects.toThrow()
    releaseSave?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(adapter.busy).toBe(false)
    expect(adapter.isLinkBusy(fake.link)).toBe(false)
    await adapter.dispose()
  })

  it('releaseConversation при активном запаркованном ходе немедленно освобождает active и isLinkBusy', async () => {
    const catalog = new CatalogStore({ acpVersion: '1.5.2' })
    const fake = createFakeLink()
    const adapter = new AntigravityAcpAdapter({
      catalog,
      getLink: async () => fake.link,
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 10, cancelGraceMs: 5_000 }),
    })
    const sid = 'chat-release-parked' as NonNullable<GenerateOptions['sessionId']>
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'run read' }], source: { kind: 'user' } })
    const streamPromise = collect(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: sid,
      tools: TEST_TOOLS,
      messages: [u1],
    }))

    // Имитируем парковку tool-call через внутренний мост (без реального HTTP).
    await new Promise((resolve) => setTimeout(resolve, 40))
    const bridgeOwner = `${sid}::chat`
    // Подставим вызов через локальный MCP HTTP запрос к запущенному мосту.
    const url = adapter.bridge.url!
    const token = adapter.bridge.tokenFor(bridgeOwner)
    const initRes = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }),
    })
    const mcpSid = initRes.headers.get('mcp-session-id')!
    const callFetch = fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'mcp-session-id': mcpSid,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read', arguments: { file_path: 'a.txt' } },
      }),
    }).catch(() => undefined)

    const chunks = await streamPromise
    expect(chunks.some((c) => c.type === 'finish' && c.reason.kind === 'tool-calls')).toBe(true)
    expect(adapter.busy).toBe(true)
    expect(adapter.isLinkBusy(fake.link)).toBe(true)

    // Хост выгружает диалог прямо во время ожидания инструмента: не должно быть утечки busy/isLinkBusy.
    adapter.releaseConversation(String(sid))
    expect(adapter.busy).toBe(false)
    expect(adapter.isLinkBusy(fake.link)).toBe(false)
    expect(fake.stats().closedCount).toBeGreaterThanOrEqual(1)
    await callFetch
    await adapter.dispose()
  })

  it('продолжение запаркованного хода с уже отменённым signal возвращает finish:aborted без AGY_NO_PENDING_TOOL_CALL', async () => {
    const catalog = new CatalogStore({ acpVersion: '1.5.2' })
    const fake = createFakeLink()
    const adapter = new AntigravityAcpAdapter({
      catalog,
      getLink: async () => fake.link,
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 10, cancelGraceMs: 50 }),
    })
    const sid = 'chat-abort-continuation' as NonNullable<GenerateOptions['sessionId']>
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'run read' }], source: { kind: 'user' } })
    const firstTurn = collect(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: sid,
      tools: TEST_TOOLS,
      messages: [u1],
    }))

    await new Promise((resolve) => setTimeout(resolve, 40))
    const bridgeOwner = `${sid}::chat`
    const url = adapter.bridge.url!
    const token = adapter.bridge.tokenFor(bridgeOwner)
    const initRes = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }),
    })
    const mcpSid = initRes.headers.get('mcp-session-id')!
    const callFetch = fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'mcp-session-id': mcpSid,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read', arguments: { file_path: 'b.txt' } },
      }),
    }).catch(() => undefined)

    const firstChunks = await firstTurn
    const toolCallChunk = firstChunks.find(
      (c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end' && c.block.type === 'tool-call',
    )
    expect(toolCallChunk).toBeDefined()
    if (!toolCallChunk || toolCallChunk.block.type !== 'tool-call') {
      throw new Error('ожидался блок tool-call')
    }
    const toolCallBlock = toolCallChunk.block

    const aborted = new AbortController()
    aborted.abort(new Error('cancelled before continuation'))
    const a1 = createAssistantMessage({
      content: [toolCallBlock],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const t1 = createToolResultMessage({
      callId: toolCallBlock.id,
      content: [{ type: 'text', text: 'file body' }],
      isError: false,
    })

    const secondChunks = await collect(adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: sid,
      tools: TEST_TOOLS,
      messages: [u1, a1, t1],
      signal: aborted.signal,
    }))
    const finish = secondChunks.find((c) => c.type === 'finish')
    expect(finish).toBeDefined()
    expect(finish?.type === 'finish' && finish.reason.kind).toBe('aborted')
    // После истечения cancelGraceMs (50ms) ожидающая отмена должна полностью освободиться.
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(adapter.busy).toBe(false)
    expect(adapter.isLinkBusy(fake.link)).toBe(false)
    await callFetch
    await adapter.dispose()
  })
})

describe('стабильность McpToolBridge, AcpRuntimeManager и describeUpstreamErrorNotice', () => {
  it('изолирует исключение в одном слушателе onParked, не мешая остальным', async () => {
    const bridge = new McpToolBridge()
    bridge.beginRound(TEST_TOOLS, 'owner-1')
    await bridge.start()
    const seen: string[] = []
    bridge.onParked('owner-1', () => { throw new Error('boom') })
    bridge.onParked('owner-1', (call) => { seen.push(call.name) })

    const token = bridge.tokenFor('owner-1')
    const initRes = await fetch(bridge.url!, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }),
    })
    const mcpSid = initRes.headers.get('mcp-session-id')!
    const pendingHttp = fetch(bridge.url!, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'mcp-session-id': mcpSid,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read', arguments: { file_path: 'x.ts' } },
      }),
    })

    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(seen).toEqual(['read'])
    const callId = bridge.pendingCallIds('owner-1')[0]!
    await bridge.deliverResults([{ callId, text: 'content', isError: false }])
    const res = await pendingHttp
    expect(res.ok).toBe(true)
    await bridge.close()
  })

  it('распознаёт одиночное уведомление ⚠ Verification Required как ошибку вышестоящего сервиса', () => {
    expect(describeUpstreamErrorNotice('\n⚠ Verification Required\n', false)).toContain('Verification Required')
    expect(describeUpstreamErrorNotice('⚠ Verification Required', true)).toBeUndefined()
    expect(describeUpstreamErrorNotice('⚠ Verification Required\nДополнительный текст ответа', false)).toBeUndefined()
  })

  it('AcpRuntimeManager не публикует процесс в currentLink, если ожидающий отменился прямо перед завершением запуска', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-rt-cancel-'))
    try {
      let releaseCreds!: () => void
      const manager = new AcpRuntimeManager({
        subprocess: { spawn: () => { throw new Error('spawn should not be reached after abort') } } as never,
        readConfig: () => ({ binaryPath: process.execPath }),
        resolveAccount: () => ({ id: 'acc-1', alias: 'A', system: false, home: dir, dir, revision: 1 }),
        checkLowIntegrity: async () => false,
        prepareCredentials: () => new Promise((resolve) => {
          releaseCreds = () => resolve({
            ready: true,
            status: 'existing',
            settingsWritten: false,
            tokenPath: join(dir, 't.json'),
            settingsPath: join(dir, 's.json'),
          })
        }),
      })
      const ac = new AbortController()
      const pending = manager.getLink({}, ac.signal)
      await new Promise((resolve) => setTimeout(resolve, 20))
      ac.abort(new Error('cancel launch'))
      await expect(pending).rejects.toThrow()
      releaseCreds()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(manager.currentLink).toBeUndefined()
      await manager.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writeAtomicText, renameWithRetry и renameSyncWithRetry корректно перезаписывают файлы', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-atomic-'))
    try {
      const target = join(dir, 'state.json')
      await writeAtomicText(target, '{"v":1}')
      expect(readFileSync(target, 'utf8')).toBe('{"v":1}')
      await writeAtomicText(target, '{"v":2}')
      expect(readFileSync(target, 'utf8')).toBe('{"v":2}')

      const srcA = join(dir, 'a.tmp')
      const dstA = join(dir, 'a.txt')
      writeFileSync(srcA, 'async-rename')
      await renameWithRetry(srcA, dstA)
      expect(readFileSync(dstA, 'utf8')).toBe('async-rename')

      const srcS = join(dir, 's.tmp')
      const dstS = join(dir, 's.txt')
      writeFileSync(srcS, 'sync-rename')
      renameSyncWithRetry(srcS, dstS)
      expect(readFileSync(dstS, 'utf8')).toBe('sync-rename')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('AcpRuntimeManager при интерактивном OAuth в stderr немедленно гасит процесс и возвращает ошибку авторизации', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-rt-stderr-oauth-'))
    try {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      let terminated = false
      let spawnedBrowserEnv: string | undefined

      stdin.on('data', (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
          const msg = JSON.parse(line) as { id?: number; method?: string }
          if (msg.method === 'initialize') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: PROTOCOL_VERSION } })}\n`)
          } else if (msg.method === 'session/new') {
            // Имитируем зависание standalone 1.5.2 на интерактивном входе с разрывом строки по чанкам
            stderr.write('Open the following link to ')
            stderr.write('authenticate the ACP server: https://accounts.google.com/o/oauth2/v2/auth?state=SECRET\n')
          }
        }
      })

      const manager = new AcpRuntimeManager({
        subprocess: {
          spawn: (spec: { env?: Record<string, string> }) => {
            spawnedBrowserEnv = spec.env?.BROWSER
            return {
              stdin,
              stdout,
              stderr,
              control: undefined,
              collected: {},
              done: new Promise(() => {}),
              terminate: () => {
                terminated = true
                stdout.end()
                stderr.end()
              },
              waitForExit: async () => true,
            }
          },
        } as never,
        readConfig: () => ({ binaryPath: process.execPath, requestTimeoutMs: 30_000 }),
        resolveAccount: () => ({ id: 'acc-1', alias: 'A', system: false, home: dir, dir, revision: 1 }),
        checkLowIntegrity: async () => false,
        prepareCredentials: async (deps) => deps.forceRefresh
          ? { ready: false, status: 'unavailable', failureKind: 'invalid_grant', settingsWritten: false, tokenPath: '', settingsPath: '' }
          : { ready: true, status: 'existing', settingsWritten: false, tokenPath: '', settingsPath: '' },
      })

      const link = await manager.getLink({})
      expect(spawnedBrowserEnv).toBeTruthy()
      await expect(link.newSession({ cwd: dir, mcpServers: [] })).rejects.toMatchObject({
        code: 'AGY_ACCOUNT_AUTH_REQUIRED',
      })
      expect(terminated).toBe(true)
      expect(manager.currentLink).toBeUndefined()
      await manager.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
