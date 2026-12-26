import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  ReasoningEffortId,
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, RequestMessage, ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { AgentLink, AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { createFileSessionStore } from '../src/session/session-store.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const TOOLS: ToolSchema[] = [
  {
    name: 'pwsh',
    description: 'run pwsh',
    parameters: { type: 'object', properties: { command: { type: 'string' } } },
  },
  {
    name: 'read',
    description: 'read file',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
  },
]

function makeConfigOptions(model = 'gemini-4-hydrogen', effort = 'high'): SessionConfigOption[] {
  return [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: model,
      options: [
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-pro-orchestrator', name: 'Orchestrator' },
      ],
    },
    {
      type: 'select',
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ],
    },
  ]
}

interface SessionScriptContext {
  sessionId: string
  promptText: string
  callMcpTool: (name: string, args: Record<string, unknown>) => Promise<string>
  emitText: (text: string) => Promise<void>
}

function createHarness(
  onPrompt: (ctx: SessionScriptContext, callIndex: number) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-midturn-'))
  dirs.push(dir)
  const store = createFileSessionStore(dir)
  const catalog = new CatalogStore({ cacheDir: dir, acpVersion: '1.5.2' })
  catalog.selectAccount({ id: 'acc-1', revision: 1 })

  let handlers: AgentLinkHandlers | undefined
  let sessionSeq = 0
  let promptCount = 0
  const endpoints = new Map<string, { url: string; auth?: string }>()
  const closedSessions: string[] = []
  const openedPrompts: Array<{ sessionId: string; text: string }> = []
  const clients: Client[] = []

  const link = {
    closed: false,
    supportsSystemPromptAppend: () => true,
    supportsResumeSession: () => true,
    newSession: async (params: { mcpServers?: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }> }) => {
      const sessionId = `acp-sess-${++sessionSeq}`
      const srv = params.mcpServers?.[0]
      if (srv?.url) {
        const auth = srv.headers?.find((h) => h.name.toLowerCase() === 'authorization')?.value
        endpoints.set(sessionId, { url: srv.url, auth })
      }
      return { sessionId, configOptions: makeConfigOptions() }
    },
    resumeSession: async (params: { sessionId: string; mcpServers?: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }> }) => {
      const srv = params.mcpServers?.[0]
      if (srv?.url) {
        const auth = srv.headers?.find((h) => h.name.toLowerCase() === 'authorization')?.value
        endpoints.set(params.sessionId, { url: srv.url, auth })
      }
      return { configOptions: makeConfigOptions() }
    },
    setConfigOption: async (params: { configId: string; value: string }) => ({
      configOptions: makeConfigOptions(
        params.configId === 'model' ? params.value : 'gemini-4-hydrogen',
        params.configId === 'thought_level' ? params.value : 'high',
      ),
    }),
    setMode: async () => ({}),
    closeSession: async (sessionId: string) => {
      closedSessions.push(sessionId)
      return {}
    },
    cancel: async () => undefined,
    prompt: async (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
      const idx = ++promptCount
      const promptText = params.prompt.map((b) => b.text ?? '').join('\n')
      openedPrompts.push({ sessionId: params.sessionId, text: promptText })
      let client: Client | undefined
      const ensureClient = async (): Promise<Client> => {
        if (client) return client
        const ep = endpoints.get(params.sessionId)
        if (!ep) throw new Error(`No MCP endpoint for ${params.sessionId}`)
        const transport = new StreamableHTTPClientTransport(new URL(ep.url), {
          requestInit: { headers: ep.auth ? { authorization: ep.auth } : {} },
        })
        client = new Client({ name: 'test-acp', version: '1.0.0' })
        clients.push(client)
        await client.connect(transport)
        return client
      }
      await onPrompt(
        {
          sessionId: params.sessionId,
          promptText,
          callMcpTool: async (name, args) => {
            const c = await ensureClient()
            const res = await c.callTool({ name, arguments: args })
            const items = Array.isArray(res.content) ? res.content : []
            return items.map((item) => (item as { text?: string }).text ?? '').join('')
          },
          emitText: async (text) => {
            await handlers?.onSessionUpdate?.({
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
            })
          },
        },
        idx,
      )
      return { stopReason: 'end_turn' as const, usage: { inputTokens: 25_000, outputTokens: 320, totalTokens: 25_320 } }
    },
  }

  const makeAdapter = (targetStore = store) =>
    new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: targetStore,
      getLink: async (next) => {
        handlers = next
        return link as unknown as AgentLink
      },
      recycleLink: async () => undefined,
      resolveAccount: () => ({ id: 'acc-1', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0, bridgeParkSettleMs: 10 }),
    })

  const adapter = makeAdapter()

  const run = async (target: AntigravityAcpAdapter, opts: GenerateOptions) => {
    const blocks: ContentBlock[] = []
    const usages: number[] = []
    let finishKind = ''
    let failureCode = ''
    let failureMessage = ''
    for await (const chunk of target.stream(opts)) {
      if (chunk.type === 'block-end') blocks.push(chunk.block)
      if (chunk.type === 'usage') usages.push(chunk.usage.inputTokens)
      if (chunk.type === 'finish') {
        finishKind = chunk.reason.kind
        if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
          failureCode = chunk.reason.failure.code
          failureMessage = chunk.reason.failure.message
        }
      }
    }
    return { blocks, usages, finishKind, failureCode, failureMessage }
  }

  const cleanup = async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => undefined)
    await adapter.dispose()
    await store.close()
  }

  return { dir, store, catalog, adapter, makeAdapter, run, cleanup, openedPrompts, closedSessions, sessionCount: () => sessionSeq }
}

/** Имитирует хостовый `compaction/prune` DSH: сохраняет тот же `id`, `toolCallId`, `isError`, но укорачивает `content`. */
function pruneToolMessage(original: RequestMessage, truncatedText: string): RequestMessage {
  return {
    ...original,
    content: [{ type: 'text', text: truncatedText }],
  } as RequestMessage
}

describe('устойчивость циклов инструментов и живых сессий к compaction/prune, sidecar-вызовам и переключениям', () => {
  it('не обрывает активный ход и не сбрасывает сессию при compaction/prune старых tool/result и обновлении снимков контекста', async () => {
    const h = createHarness(async (ctx, idx) => {
      if (idx === 1) {
        const out1 = await ctx.callMcpTool('pwsh', { command: 'Get-BigLog' })
        expect(out1).toContain('LONG_LOG_HEAD')
        const out2 = await ctx.callMcpTool('read', { file_path: 'state.json' })
        await ctx.emitText(`done:${out2}`)
        return
      }
      await ctx.emitText('turn2:reused')
    })

    try {
      const sid = 'session-prune-1' as GenerateOptions['sessionId']
      const sys = createSystemMessage('System prompt v1')
      const mnemonV1 = createUserMessage({
        content: [{ type: 'text', text: 'MNEMON SNAPSHOT V1' }],
        source: { kind: 'dsh-mnemon', form: 'memory-snapshot' } as never,
      })
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'Запусти каскад' }], source: { kind: 'user' } })

      // Шаг 1: вызов pwsh
      const s1 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, mnemonV1, u1],
      })
      expect(s1.finishKind).toBe('tool-calls')
      const c1 = s1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
      const a1 = createAssistantMessage({ content: s1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const tr1Full = createToolResultMessage({
        callId: ToolCallId(c1.id),
        content: [{ type: 'text', text: `LONG_LOG_HEAD:${'x'.repeat(35_000)}` }],
        isError: false,
      })

      // Шаг 2: возврат полного tr1 → агент вызывает read
      const s2 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, mnemonV1, u1, a1, tr1Full],
      })
      expect(s2.finishKind).toBe('tool-calls')
      const c2 = s2.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
      const a2 = createAssistantMessage({ content: s2.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const tr2Full = createToolResultMessage({
        callId: ToolCallId(c2.id),
        content: [{ type: 'text', text: 'STATE_OK' }],
        isError: false,
      })

      // Перед шагом 3 хост DSH выполняет compaction/prune над tr1Full и обновляет снимок памяти Mnemon на месте!
      const tr1Pruned = pruneToolMessage(tr1Full, 'LONG_LOG_HEAD:[pruned by DSH]')
      const mnemonV2 = createUserMessage({
        content: [{ type: 'text', text: 'MNEMON SNAPSHOT V2 (updated)' }],
        source: { kind: 'dsh-mnemon', form: 'memory-snapshot' } as never,
      })
      const timeSnap = createUserMessage({
        content: [{ type: 'text', text: 'Time sampled step 3' }],
        source: { kind: 'time-context', form: 'snapshot' } as never,
      })

      const s3 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, mnemonV2, u1, a1, tr1Pruned, a2, tr2Full, timeSnap],
      })
      expect(s3.finishKind).toBe('stop')
      expect((s3.blocks[0] as { text?: string })?.text).toBe('done:STATE_OK')
      expect([...s1.usages, ...s2.usages, ...s3.usages]).toEqual([])
      expect(h.sessionCount()).toBe(1)

      // Перед следующим ходом пользователя хост подрезал ещё и tr2Full: живая сессия должна переиспользоваться без холодного реплея!
      const a3 = createAssistantMessage({ content: s3.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const tr2Pruned = pruneToolMessage(tr2Full, 'STATE_OK:[pruned]')
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'Следующая ступень' }], source: { kind: 'user' } })

      const turn2 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, mnemonV2, u1, a1, tr1Pruned, a2, tr2Pruned, timeSnap, a3, u2],
      })
      expect(turn2.finishKind).toBe('stop')
      expect((turn2.blocks[0] as { text?: string })?.text).toBe('turn2:reused')
      expect(turn2.usages).toEqual([25_000])
      expect(h.sessionCount()).toBe(1)
      expect(h.openedPrompts[1]?.text).not.toContain('<dsh-conversation-history>')
    } finally {
      await h.cleanup()
    }
  })

  it('продолжает активный цикл инструментов при полном авто-сжатии контекста (compact-checkpoint) посреди хода', async () => {
    const h = createHarness(async (ctx, index) => {
      if (index > 1) return ctx.emitText('Новый ход')
      await ctx.callMcpTool('pwsh', { command: 'step-1' })
      const r2 = await ctx.callMcpTool('read', { file_path: 'after-compact.txt' })
      await ctx.emitText(`after-compact:${r2}`)
    })

    try {
      const sid = 'session-mid-compact' as GenerateOptions['sessionId']
      const sys = createSystemMessage('System')
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'Большая задача' }], source: { kind: 'user' } })

      const s1 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, u1],
      })
      const c1 = s1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
      const a1 = createAssistantMessage({ content: s1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const tr1 = createToolResultMessage({ callId: ToolCallId(c1.id), content: [{ type: 'text', text: 'ok-1' }], isError: false })

      const s2 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, u1, a1, tr1],
      })
      const c2 = s2.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
      const a2 = createAssistantMessage({ content: s2.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const tr2 = createToolResultMessage({ callId: ToolCallId(c2.id), content: [{ type: 'text', text: 'COMPACT_OK' }], isError: false })

      // Между шагом 2 и шагом 3 хост свернул раннюю историю (u1, a1, tr1) в compact-checkpoint, оставив хвост a2 + tr2 + reminder.
      const checkpoint = createUserMessage({
        content: [{ type: 'text', text: 'This is an automatically generated checkpoint condensing an earlier span...' }],
        source: { kind: 'compact-checkpoint' } as never,
      })
      const reminder = createUserMessage({
        content: [{ type: 'text', text: '<system-reminder>skills</system-reminder>' }],
        source: { kind: 'skill-catalog', form: 'catalog' } as never,
      })

      const s3 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, checkpoint, a2, tr2, reminder],
      })
      expect(s3.finishKind).toBe('stop')
      expect((s3.blocks[0] as { text?: string })?.text).toBe('after-compact:COMPACT_OK')
      expect(h.sessionCount()).toBe(1)
      expect(h.closedSessions).toContain('acp-sess-1')
      expect(await h.store.get(`${sid}::chat`)).toBeUndefined()
      const a3 = createAssistantMessage({ content: s3.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const u2 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Продолжай после сжатия' }] })
      const s4 = await h.run(h.adapter, {
        provider: 'antigravity-acp', model: 'gemini-4-hydrogen', sessionId: sid, tools: TOOLS,
        messages: [sys, checkpoint, a2, tr2, reminder, a3, u2],
      })
      expect(s4.finishKind).toBe('stop')
      expect(h.sessionCount()).toBe(2)
      const replay = h.openedPrompts[1]!.text
      expect(replay).toContain('automatically generated checkpoint')
      expect(replay).not.toContain('Большая задача')
      expect(replay.match(/<dsh-message role="tool">/g)).toHaveLength(1)
    } finally {
      await h.cleanup()
    }
  })

  it('доставляет уточнение пользователя из очереди next-step и сообщение субагента прямо в активный цикл инструментов без обрыва', async () => {
    let seenToolPayload = ''
    const h = createHarness(async (ctx) => {
      seenToolPayload = await ctx.callMcpTool('read', { file_path: 'config.yml' })
      await ctx.emitText('handled-with-followup')
    })

    try {
      const sid = 'session-mid-inbox' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'Проверь конфиг' }], source: { kind: 'user' } })

      const s1 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        sessionId: sid,
        tools: TOOLS,
        messages: [u1],
      })
      const c1 = s1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
      const a1 = createAssistantMessage({ content: s1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const tr1 = createToolResultMessage({ callId: ToolCallId(c1.id), content: [{ type: 'text', text: 'port: 8080' }], isError: false })
      const midUser = createUserMessage({
        content: [{ type: 'text', text: 'И ещё добавь заглушку для license/getextwarn' }],
        source: { kind: 'user' },
      })
      const relay = createUserMessage({
        content: [{ type: 'text', text: 'Субагент завершил аудит БД' }],
        source: { kind: 'agent-message', form: 'relay' } as never,
      })

      const s2 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        sessionId: sid,
        tools: TOOLS,
        messages: [u1, a1, tr1, relay, midUser],
      })
      expect(s2.finishKind).toBe('stop')
      expect((s2.blocks[0] as { text?: string })?.text).toBe('handled-with-followup')
      expect(seenToolPayload).toContain('port: 8080')
      expect(seenToolPayload).toContain('license/getextwarn')
      expect(seenToolPayload).toContain('Субагент завершил аудит БД')
      expect(h.sessionCount()).toBe(1)
    } finally {
      await h.cleanup()
    }
  })

  it('изолирует фоновые sidecar-вызовы без purpose (dsh-saynext) с тем же sessionId: не сбрасывает карту сессий и не рвёт паркованный ход', async () => {
    const h = createHarness(async (ctx) => {
      if (ctx.promptText.includes('SAYNEXT_PROMPT')) {
        await ctx.emitText('Проверь логи и продолжи')
        return
      }
      if (ctx.promptText.includes('Начни ход')) {
        const res = await ctx.callMcpTool('read', { file_path: 'a.ts' })
        await ctx.emitText(`chat-turn1:${res}`)
        return
      }
      await ctx.emitText('chat-turn2:reused')
    })

    try {
      const sid = 'session-with-saynext' as GenerateOptions['sessionId']
      const sys = createSystemMessage('DSH System')
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'Начни ход' }], source: { kind: 'user' } })

      // 1. Основной чат паркует инструмент read (уровень medium)
      const s1 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        reasoningEffort: ReasoningEffortId('medium'),
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, u1],
      })
      expect(s1.finishKind).toBe('tool-calls')

      // 2. Прямо во время запаркованного инструмента прилетает побочный запрос в формате dsh-saynext
      // (тот же sessionId, без purpose, со своим system, maxTokens и xhigh effort)
      const saynextMid = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        reasoningEffort: ReasoningEffortId('xhigh'),
        system: 'You are SayNext suggestion generator.',
        maxTokens: 80,
        sessionId: sid,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'SAYNEXT_PROMPT_1' }], source: { kind: 'user' } })],
      })
      expect(saynextMid.finishKind).toBe('stop')
      expect((saynextMid.blocks[0] as { text?: string })?.text).toBe('Проверь логи и продолжи')

      // 3. Основной паркованный ход должен остаться живым и принять tool/result!
      const c1 = s1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
      const a1 = createAssistantMessage({ content: s1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const tr1 = createToolResultMessage({ callId: ToolCallId(c1.id), content: [{ type: 'text', text: 'FILE_A' }], isError: false })

      const s2 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        reasoningEffort: ReasoningEffortId('medium'),
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, u1, a1, tr1],
      })
      expect(s2.finishKind).toBe('stop')
      expect((s2.blocks[0] as { text?: string })?.text).toBe('chat-turn1:FILE_A')

      // 4. Сразу после turn/end прилетает штатный вызов dsh-saynext (как в реальном DSH через 5 мс после хода):
      // он НЕ должен удалить запись чата из памяти или sessions.d (route-mismatch)!
      const saynextAfter = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        reasoningEffort: ReasoningEffortId('xhigh'),
        system: 'You are SayNext suggestion generator.',
        maxTokens: 80,
        sessionId: sid,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'SAYNEXT_PROMPT_2' }], source: { kind: 'user' } })],
      })
      expect(saynextAfter.finishKind).toBe('stop')
      expect((await h.store.get(`${sid}::chat`))?.sessionId).toBe('acp-sess-1')

      // 5. Следующий ход основного чата переиспользует ту же сессию acp-sess-1 без холодного реплея!
      const a2 = createAssistantMessage({ content: s2.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'Продолжаем работу' }], source: { kind: 'user' } })
      const turn2 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        reasoningEffort: ReasoningEffortId('medium'),
        sessionId: sid,
        tools: TOOLS,
        messages: [sys, u1, a1, tr1, a2, u2],
      })
      expect(turn2.finishKind).toBe('stop')
      expect((turn2.blocks[0] as { text?: string })?.text).toBe('chat-turn2:reused')
      const chatPrompts = h.openedPrompts.filter((p) => p.sessionId === 'acp-sess-1')
      expect(chatPrompts).toHaveLength(2)
      expect(chatPrompts[1]?.text).not.toContain('<dsh-conversation-history>')
      // Временные сессии saynext должны быть закрыты
      expect(h.closedSessions).toContain('acp-sess-2')
      expect(h.closedSessions).toContain('acp-sess-3')
    } finally {
      await h.cleanup()
    }
  })

  it('поддерживает эфемерный многошаговый цикл инструментов без sessionId (dsh-guardian) и закрывает сессию после завершения', async () => {
    const h = createHarness(async (ctx) => {
      const content = await ctx.callMcpTool('read', { file_path: 'policy.md' })
      await ctx.emitText(`{"verdict":"allow","note":"${content}"}`)
    })

    try {
      const g1 = createUserMessage({
        content: [{ type: 'text', text: '{"tool":"pwsh"}' }],
        source: { kind: 'dsh-guardian', form: 'notice', summary: 'Guardian' } as never,
      })

      const r1 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        system: 'You are DSH Guardian reviewer.',
        tools: [TOOLS[1]!],
        messages: [g1],
      })
      expect(r1.finishKind).toBe('tool-calls')
      const call = r1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
      const a1 = createAssistantMessage({ content: r1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' } })
      const tr1 = createToolResultMessage({ callId: ToolCallId(call.id), content: [{ type: 'text', text: 'SAFE' }], isError: false })

      const r2 = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        system: 'You are DSH Guardian reviewer.',
        tools: [TOOLS[1]!],
        messages: [g1, a1, tr1],
      })
      expect(r2.finishKind).toBe('stop')
      expect((r2.blocks[0] as { text?: string })?.text).toBe('{"verdict":"allow","note":"SAFE"}')
      expect(h.adapter.busy).toBe(false)
      expect(h.closedSessions).toContain('acp-sess-1')
    } finally {
      await h.cleanup()
    }
  })

  it('разрешает переключение с другого провайдера посреди цикла инструментов и возобновление раунда /goal после сбоя', async () => {
    const h = createHarness(async (ctx) => {
      await ctx.emitText(ctx.promptText.includes('<goal_round>') ? 'goal-resumed' : 'foreign-handoff-ok')
    })

    try {
      const sid = 'session-foreign-and-goal' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'Найди файлы' }], source: { kind: 'user' } })
      const foreignCall: ToolCallBlock = { type: 'tool-call', id: ToolCallId('codex-call-1'), name: 'read', arguments: '{"file_path":"x"}' }
      const foreignAssistant = createAssistantMessage({
        content: [foreignCall],
        source: { provider: 'chatgpt-codex', model: 'gpt-6.2-astra' },
      })
      const foreignResult = createToolResultMessage({
        callId: ToolCallId('codex-call-1'),
        content: [{ type: 'text', text: 'found: x' }],
        isError: false,
      })
      const modelNotice = createUserMessage({
        content: [{ type: 'text', text: '[model changed: assistant turns above this point were generated by chatgpt-codex]' }],
        source: { kind: 'model-selection', form: 'notice' } as never,
      })

      // 1. Пользователь переключил провайдер на antigravity-acp прямо между шагом 2 и шагом 3 цикла инструментов chatgpt-codex:
      const handoff = await h.run(h.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: TOOLS,
        messages: [u1, foreignAssistant, foreignResult, modelNotice],
      })
      expect(handoff.finishKind).toBe('stop')
      expect((handoff.blocks[0] as { text?: string })?.text).toBe('foreign-handoff-ok')
      expect(h.openedPrompts[0]?.text).toContain('последние результаты инструментов уже добавлены в конец истории')

      // 2. Имитируем новый адаптер без памяти/карты (после обрыва на tool/result) + новый раунд автономной цели /goal (source.kind='goal'):
      const emptyStore = createFileSessionStore(mkdtempSync(join(tmpdir(), 'agy-goal-empty-')))
      const freshAdapter = h.makeAdapter(emptyStore)
      try {
        const agyCall: ToolCallBlock = { type: 'tool-call', id: ToolCallId('dsh-lost-1'), name: 'pwsh', arguments: '{}' }
        const agyAssistant = createAssistantMessage({
          content: [agyCall],
          source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
        })
        const agyResult = createToolResultMessage({
          callId: ToolCallId('dsh-lost-1'),
          content: [{ type: 'text', text: 'step output' }],
          isError: false,
        })
        const goalRound = createUserMessage({
          content: [{ type: 'text', text: '<goal_round>\nObjective: "Довести релиз"\n</goal_round>' }],
          source: { kind: 'goal' } as never,
        })

        const resumedGoal = await h.run(freshAdapter, {
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          sessionId: sid,
          tools: TOOLS,
          messages: [u1, agyAssistant, agyResult, goalRound],
        })
        expect(resumedGoal.finishKind).toBe('stop')
        expect((resumedGoal.blocks[0] as { text?: string })?.text).toBe('goal-resumed')
      } finally {
        await freshAdapter.dispose()
        await emptyStore.close()
      }
    } finally {
      await h.cleanup()
    }
  })
})
