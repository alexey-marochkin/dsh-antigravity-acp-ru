/**
 * 回合状态机、工具续轮、取消宽限、步间宿主消息与权限放行回归测试。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { ContentBlock, RequestMessage, StreamChunk, ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  ReasoningEffortId,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentLink, AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter, buildSessionMeta, classifyTurnOutcome } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { findModelSelector, findThoughtLevelSelector, normalizeEffort } from '../src/session/model-router.js'
import { describePermissionRequest, parsePermissionHandoff } from '../src/session/permission.js'
import { evaluateRecordContinuity, SessionCoordinator } from '../src/session/session-coordinator.js'
import {
  ContinuationState,
  hasMatchingLateToolResults,
  incrementalMessages,
  outputHash,
  prefixHash,
  prefixMatches,
  ROUTE_FINGERPRINT_VERSION,
  rotateContinuation,
  routeBaseFingerprint,
  routeFingerprint,
} from '../src/session/session-reuse.js'
import { createFileSessionStore, readSessionMap, sessionStatusOf } from '../src/session/session-store.js'
import {
  buildFullPrompt,
  buildMidTurnHostContent,
  currentRequestBlock,
  encodeMessage,
  fitMessagesToBudget,
  latestUserRequest,
  MID_TURN_EVENTS_CLOSE,
  MID_TURN_EVENTS_OPEN,
} from '../src/session/transcript.js'
import { AGY_TURN_ERROR, describeUpstreamErrorNotice, PromptTurn } from '../src/session/turn-runner.js'
import {
  collectAdapterStream,
  configOptionsFor,
  createMockAgentLink,
  type GenerateOptions,
} from './helpers/session-fixtures.js'
import { parsePromptTranscript } from './helpers/transcript-parser.js'

const dirs: string[] = []

// Запоздалый результат после разрыва MCP не разрешает ещё один prompt. Восстановление — только на новом вводе.
async function afterLateResult(
  adapter: AntigravityAcpAdapter,
  sessionId: GenerateOptions['sessionId'],
  tools: ToolSchema[],
  messages: RequestMessage[],
) {
  await expect(
    collectAdapterStream(adapter, { provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId, tools, messages }),
  ).rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })
  return createUserMessage({
    content: [{ type: 'text', text: 'Продолжай с полученным результатом без повторного запуска.' }],
    source: { kind: 'user' },
  })
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('session turns, tool continuation, cancellation & permissions', () => {
  it('ContinuationState ignores dynamic tool additions mid-turn and rotateContinuation advances ledger', () => {
    const toolA: ToolSchema = { name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }
    const toolB: ToolSchema = {
      name: 'bcdp_click',
      description: 'click',
      parameters: { type: 'object', properties: {} },
    }
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'open page' }], source: { kind: 'user' } })
    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [u1],
      tools: [toolA],
    }
    const host = { continuation: new ContinuationState(baseOpts) }
    const call1 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-1'), name: 'read', arguments: '{}' }
    host.continuation.emitted(call1)

    const step2Opts: GenerateOptions = {
      ...baseOpts,
      tools: [toolA, toolB],
      messages: [
        u1,
        createAssistantMessage({ content: [call1], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }),
        createToolResultMessage({
          callId: ToolCallId('dsh-tools-1'),
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        }),
      ],
    }
    expect(host.continuation.accepts(step2Opts, 1)).toBe(true)

    // 轮换账本后，第二段工具调用同样可通过 accepts()
    rotateContinuation(host, step2Opts)
    const call2 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-2'), name: 'bcdp_click', arguments: '{}' }
    host.continuation.emitted(call2)
    const step3Opts: GenerateOptions = {
      ...step2Opts,
      messages: [
        ...step2Opts.messages,
        createAssistantMessage({ content: [call2], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }),
        createToolResultMessage({
          callId: ToolCallId('dsh-tools-2'),
          content: [{ type: 'text', text: 'clicked' }],
          isError: false,
        }),
      ],
    }
    expect(host.continuation.accepts(step3Opts, 1)).toBe(true)
  })

  it('tolerates host in-place system-role message refresh during tool continuation and across turns without cold replay', () => {
    const sysV1 = createSystemMessage('Enabled engines: exa, tavily, wechat.')
    const sysV2 = createSystemMessage('Enabled engines: exa, firecrawl, tavily.')
    const sysAppended = createSystemMessage('Updated system notice.')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'run test' }], source: { kind: 'user' } })
    const call1 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-sys-1'), name: 'wait_agent', arguments: '{}' }
    const a1 = createAssistantMessage({
      content: [call1],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr1 = createToolResultMessage({
      callId: ToolCallId('dsh-tools-sys-1'),
      content: [{ type: 'text', text: '{"timedOut":true}' }],
      isError: false,
    })

    // 1. 工具续轮中途宿主原地替换 messages[0]（surfaceOp: replace）：必须继续接受，不得强杀会话
    const step1Opts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [sysV1, u1],
    }
    const cont = new ContinuationState(step1Opts)
    cont.emitted(call1)
    expect(cont.accepts({ ...step1Opts, messages: [sysV2, u1, a1, tr1] }, 1)).toBe(true)
    // 宿主在工具续轮尾部追加新的 system 消息同样不得打断续轮
    expect(cont.accepts({ ...step1Opts, messages: [sysV2, u1, a1, tr1, sysAppended] }, 1)).toBe(true)
    // 但若删掉 system 槽位或改写用户消息，仍必须拒绝
    expect(cont.accepts({ ...step1Opts, messages: [u1, a1, tr1] }, 1)).toBe(false)
    const tamperedU1 = createUserMessage({ content: [{ type: 'text', text: 'other' }], source: { kind: 'user' } })
    expect(cont.accepts({ ...step1Opts, messages: [sysV2, tamperedU1, a1, tr1] }, 1)).toBe(false)

    // 2. 跨回合复用：原地刷新 role='system' 不改变 prefixHash，不得误触发 reset-fresh 全量冷重放
    const reply1 = createAssistantMessage({
      content: [{ type: 'text', text: 'done' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } })
    const sent = [sysV1, u1]
    const sentHash = prefixHash(sent)
    expect(prefixMatches([sysV2, u1, reply1, u2], sent.length, sentHash)).toBe(true)

    const base = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
    const record = {
      sessionId: 'acp-sys-refresh',
      cwd: '/work',
      sentCount: sent.length,
      sentHash,
      outputHash: outputHash(reply1.content),
      route: routeFingerprint(base),
      routeBase: routeBaseFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'primary',
    }
    expect(
      evaluateRecordContinuity(record, { ...base, messages: [sysV2, u1, reply1, u2] }, '/work', 'primary'),
    ).toEqual({ ok: true, needsConfigUpdate: false })
  })

  it.each([undefined, 'user', 'schedule', 'im', 'webhook'])(
    'preserves the entire latest tool batch over budget (request source=%s)',
    async (kind) => {
      const request = {
        role: 'user',
        content: [{ type: 'text', text: `current-request:${kind}` }],
        ...(kind === undefined ? {} : { source: { kind } }),
      } as RequestMessage
      const assistant = (content: ContentBlock[]) =>
        createAssistantMessage({ content, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
      const calls: ToolCallBlock[] = ['old', 'current-a', 'current-b'].map((id) => ({
        type: 'tool-call',
        id: ToolCallId(id),
        name: 'read',
        arguments: '{}',
      }))
      const results = calls.map((call) =>
        createToolResultMessage({
          callId: call.id,
          content: [{ type: 'text', text: `${call.id}:${'x'.repeat(100 * 1024)}` }],
          isError: false,
        }),
      )
      const notices = ['time-context', 'agent-message', 'subagent-settled'].map((source) =>
        createUserMessage({ content: [{ type: 'text', text: `notice:${source}` }], source: { kind: source } as never }),
      )
      const messages = [
        request,
        assistant([calls[0]!]),
        results[0]!,
        assistant(calls.slice(1)),
        notices[0]!,
        results[1]!,
        notices[1]!,
        results[2]!,
        notices[2]!,
      ]
      let report: unknown
      const prompt = await buildFullPrompt(undefined, messages, [], {
        supported: false,
        byteBudget: 1000,
        onBudget: (value) => {
          report = value
        },
      })
      const entries = parsePromptTranscript(prompt).entries
      for (const result of results.slice(1)) {
        expect(entries.find((entry) => entry.role === 'tool' && entry.toolCallId === result.toolCallId)).toEqual({
          role: 'tool',
          toolCallId: result.toolCallId,
          content: result.content,
          isError: false,
        })
      }
      expect(JSON.stringify(entries)).not.toContain(`old:${'x'.repeat(100)}`)
      expect(report).toMatchObject({ elidedToolResults: 1 })
      expect(latestUserRequest(messages)).toBe(request)
      expect(prompt.at(-1)).toEqual(currentRequestBlock(messages))
      expect(currentRequestBlock(messages)).toMatchObject({
        type: 'text',
        text: expect.stringContaining(`current-request:${kind}`),
      })

      // 最终文字 assistant 已消费本批结果，不能再把它们当成待续轮输出保护。
      const finished = [...messages, assistant([{ type: 'text', text: 'final answer' }]), notices[0]!]
      const finishedPrompt = await buildFullPrompt(undefined, finished, [], {
        supported: false,
        byteBudget: 1000,
        onBudget: (value) => {
          report = value
        },
      })
      expect(report).toMatchObject({ elidedToolResults: 3 })
      expect(JSON.stringify(finishedPrompt)).not.toContain('x'.repeat(100))
      expect(finishedPrompt.at(-1)).toEqual(currentRequestBlock(finished))

      // 新请求前的工具历史仍可裁剪，不能因曾经是最新一批而永久保留。
      const newer = createUserMessage({ content: [{ type: 'text', text: 'new request' }], source: { kind: 'user' } })
      const historical = await buildFullPrompt(undefined, [...messages, newer], [], {
        supported: false,
        byteBudget: 1000,
      })
      expect(JSON.stringify(historical)).not.toContain('x'.repeat(100))
      expect(historical.at(-1)).toEqual(currentRequestBlock([newer]))
    },
  )

  it.each([
    [true, false, false],
    [false, false, false],
    [true, true, false],
    [true, false, true],
  ])(
    'блокирует повтор по одному результату MCP, отзывает доступ и восстанавливает чат по новому запросу (tools=%s, cancel=%s, followup=%s)',
    async (withTools, cancelFirst, plainFollowup) => {
      const dir = mkdtempSync(join(tmpdir(), 'agy-late-adapter-'))
      dirs.push(dir)
      const store = createFileSessionStore(dir)
      const clients: Client[] = []
      const prompts: Array<Parameters<AgentLink['prompt']>[0]> = []
      let handlers!: AgentLinkHandlers
      let settlePrompt!: (response: { stopReason: 'end_turn' }) => void
      const pendingPrompt = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
        settlePrompt = resolve
      })
      let pendingCall: Promise<unknown> | undefined
      let pendingSettled = false
      let oldEndpoint!: { url: string; headers: Record<string, string> }
      let newCount = 0
      let cancelled = 0
      let resumed = 0
      let recycled = 0
      const abort = new AbortController()
      let settleCancelled!: (response: { stopReason: 'cancelled' }) => void
      const cancelledPrompt = new Promise<{ stopReason: 'cancelled' }>((resolve) => {
        settleCancelled = resolve
      })
      const link = {
        closed: false,
        supportsSystemPromptAppend: () => true,
        newSession: async (params: Parameters<AgentLink['newSession']>[0]) => {
          newCount += 1
          if (newCount === 1) {
            const server = params.mcpServers[0]!
            if (!('type' in server) || server.type !== 'http') throw new Error('expected HTTP MCP bridge')
            oldEndpoint = { url: server.url, headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) }
            const client = new Client({ name: 'late-result-test', version: '1' })
            clients.push(client)
            await client.connect(
              new StreamableHTTPClientTransport(new URL(server.url), {
                requestInit: { headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) },
              }),
            )
          }
          if (newCount === 2) expect(params.mcpServers).toHaveLength(withTools ? 1 : 0)
          return { sessionId: `late-acp-${newCount}`, configOptions: configOptionsFor('gemini-4-neon', 'high') }
        },
        prompt: (params: Parameters<AgentLink['prompt']>[0]) => {
          if (cancelFirst && !abort.signal.aborted) {
            // 真实 PromptTurn 先进入在途取消，随后由 cancel 回包结束旧 prompt。
            queueMicrotask(() => abort.abort())
            return cancelledPrompt
          }
          prompts.push(params)
          if (prompts.length === 1) {
            // MCP 挂起并交付 DSH 后，由测试单独结束 prompt，模拟上游超时后继续结束。
            pendingCall = clients[0]!
              .callTool({ name: 'long_tool', arguments: {} })
              .catch((error: unknown) => error)
              .finally(() => {
                pendingSettled = true
              })
            return pendingPrompt
          }
          handlers.onSessionUpdate?.({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'recovered' },
            },
          })
          return Promise.resolve({ stopReason: 'end_turn' as const })
        },
        resumeSession: async () => {
          resumed += 1
          throw new Error('must not resume expired prompt')
        },
        setMode: async () => ({}),
        closeSession: async () => ({}),
        cancel: async () => {
          cancelled += 1
          settleCancelled({ stopReason: 'cancelled' })
        },
      } as unknown as AgentLink
      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        sessionStore: store,
        getLink: async (h) => {
          handlers = h
          return link
        },
        recycleLink: async () => {
          recycled += 1
        },
        readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0 }),
      })
      let base: GenerateOptions = {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: 'late-dsh' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'run long tool' }], source: { kind: 'user' } })],
        tools: [{ name: 'long_tool', description: 'long tool', parameters: { type: 'object', properties: {} } }],
      }
      const run = async (options: GenerateOptions) => {
        const blocks: ContentBlock[] = []
        const finishes: string[] = []
        for await (const chunk of adapter.stream(options)) {
          if (chunk.type === 'block-end') blocks.push(chunk.block)
          if (chunk.type === 'finish') finishes.push(chunk.reason.kind)
        }
        return { blocks, finishes }
      }
      try {
        if (cancelFirst) {
          const initial = await run({ ...base, signal: abort.signal })
          expect(initial.finishes).toEqual(['aborted'])
          await new Promise<void>((resolve) => setImmediate(resolve))
          await store.flush()
          expect((await readSessionMap(dir))['late-dsh::chat']).toMatchObject({ cancelled: true })
          expect((await readSessionMap(dir))['late-dsh::chat']).not.toHaveProperty('inFlight')
          base = {
            ...base,
            messages: [
              ...base.messages,
              createUserMessage({ content: [{ type: 'text', text: 'try the tool again' }], source: { kind: 'user' } }),
            ],
          }
        }
        const first = await run(base)
        expect(first.finishes).toEqual(['tool-calls'])
        const call = first.blocks.find((block) => block.type === 'tool-call')!
        expect(call).toBeDefined()
        expect(adapter.busy).toBe(true)
        expect((await readSessionMap(dir))['late-dsh::chat']).toMatchObject({ inFlight: true })
        settlePrompt({ stopReason: 'end_turn' })
        await new Promise<void>((resolve) => setImmediate(resolve))
        // 工具挂起期间上游提前结束 prompt：已分叉的旧会话必须立刻回收 TurnRegistry/桥挂起项，且绝不能清除磁盘 inFlight。
        expect(adapter.busy).toBe(false)
        expect(adapter.isLinkBusy(link)).toBe(false)
        await expect.poll(() => pendingSettled).toBe(true)
        await store.flush()
        const persisted = (await readSessionMap(dir))['late-dsh::chat']!
        expect(persisted).toMatchObject({ inFlight: true })
        const assistantMsg = createAssistantMessage({
          content: first.blocks,
          source: { provider: base.provider, model: base.model },
        })
        const result = createToolResultMessage({
          callId: call.id,
          content: [{ type: 'text', text: 'late result: full successful output' }],
          isError: false,
        })
        const plainUser = createUserMessage({
          content: [{ type: 'text', text: 'switch topic without tool result' }],
          source: { kind: 'user' },
        })
        const next = {
          ...base,
          tools: withTools ? base.tools : [],
          messages: plainFollowup
            ? [...base.messages, assistantMsg, plainUser]
            : [...base.messages, assistantMsg, result],
        }
        // Перезагрузка не снимает защиту от повторной доставки.
        const reloaded = createFileSessionStore(dir)
        const coordinator = new SessionCoordinator('/work', reloaded)
        try {
          expect(
            await coordinator.decide({
              key: 'late-dsh::chat',
              options: next,
              hasPriorHistory: true,
              resumeEnabled: true,
              hasValidBridgeScope: () => true,
            }),
          ).toMatchObject({ kind: plainFollowup ? 'reset-fresh' : 'unrecoverable' })
        } finally {
          await reloaded.close()
        }
        if (!plainFollowup) {
          await expect(run(next)).rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })
          expect(newCount).toBe(1)
          expect(prompts).toHaveLength(1)
          expect((await store.get('late-dsh::chat'))?.inFlight).toBe(true)
          next.messages.push(plainUser)
        }
        const obsolete = await fetch(oldEndpoint.url, {
          method: 'POST',
          headers: {
            ...oldEndpoint.headers,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 99,
            method: 'tools/call',
            params: { name: 'long_tool', arguments: {} },
          }),
        })
        expect(obsolete.status).toBe(401)
        await obsolete.body?.cancel()
        await expect(clients[0]!.listTools()).rejects.toThrow()
        const second = await run(next)
        expect(second.finishes).toEqual(['stop'])
        expect(newCount).toBe(2)
        expect(resumed).toBe(0)
        expect(cancelled).toBe(cancelFirst ? 1 : 0)
        expect(recycled).toBe(0)
        expect(prompts.map((p) => p.sessionId)).toEqual(['late-acp-1', 'late-acp-2'])
        expect(parsePromptTranscript(prompts[1]!.prompt).entries).toEqual([
          ...base.messages.map((message) => ({ role: message.role, content: message.content })),
          { role: 'assistant', content: first.blocks },
          ...(plainFollowup ? [] : [{ role: 'tool', toolCallId: call.id, content: result.content, isError: false }]),
          { role: 'user', content: plainUser.content },
        ])
        expect(adapter.busy).toBe(false)
        expect(adapter.isLinkBusy(link)).toBe(false)
        expect(await store.get('late-dsh::chat')).toMatchObject({
          sessionId: 'late-acp-2',
          sentCount: next.messages.length,
          sentHash: prefixHash(next.messages),
        })
        // 重建后继续按原有增量语义复用；旧 turn 不应再占用 session 索引。
        await run({
          ...next,
          messages: [
            ...next.messages,
            createAssistantMessage({ content: second.blocks, source: { provider: base.provider, model: base.model } }),
            createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
          ],
        })
        expect(newCount).toBe(2)
        expect(parsePromptTranscript(prompts[2]!.prompt).entries).toEqual([
          { role: 'user', content: [{ type: 'text', text: 'continue' }] },
        ])
        expect(adapter.busy).toBe(false)
      } finally {
        settlePrompt({ stopReason: 'end_turn' })
        await adapter.dispose()
        await Promise.all(clients.map((client) => client.close()))
        await pendingCall
        await store.close()
      }
    },
  )

  it('clears cancellation only at a new prompt boundary, not when a queued tool finish is consumed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-cancel-race-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coordinator = new SessionCoordinator('/work', store)
    const options: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'cancel-race' as GenerateOptions['sessionId'],
      messages: [createUserMessage({ content: [{ type: 'text', text: 'run tools' }], source: { kind: 'user' } })],
    }
    const live = coordinator.registerNew({
      key: 'cancel-race::chat',
      sessionId: 'cancel-race-acp',
      link: { closed: false } as AgentLink,
      options,
      systemViaMeta: true,
    })
    try {
      live.cancelled = true // 上一轮遗留状态必须在新 prompt 开始时清除。
      await coordinator.markInFlightBeforePrompt(live)
      expect(live.cancelled).toBeUndefined()

      // 本轮 finish 已排队但尚未 advance 时发生取消，后续交付不得覆盖本轮取消。
      coordinator.markCancelled(live.sessionId, false)
      const calls: ToolCallBlock[] = ['call-a', 'call-b'].map((id) => ({
        type: 'tool-call',
        id: ToolCallId(id),
        name: 'read',
        arguments: '{}',
      }))
      coordinator.advance(live, options, calls, false, 'delivered')
      expect(live.cancelled).toBe(true)

      const messages = [
        ...options.messages,
        createAssistantMessage({ content: calls, source: { provider: options.provider, model: options.model } }),
        createToolResultMessage({
          callId: calls[0]!.id,
          content: [{ type: 'text', text: 'partial residual result' }],
          isError: false,
        }),
        createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
      ]
      expect(evaluateRecordContinuity(live, { ...options, messages }, '/work')).toMatchObject({ ok: true })

      // 取消回包先 settle 的交错也不能由排队中的 delivered 清除本轮取消。
      await coordinator.markInFlightBeforePrompt(live)
      expect(live.cancelled).toBeUndefined()
      coordinator.markCancelled(live.sessionId, true)
      coordinator.advance(live, options, calls, true, 'delivered')
      expect(live.cancelled).toBe(true)
    } finally {
      await store.close()
    }
  })

  it('keeps inFlight when prompt settlement races ahead of the consumer advance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-settle-race-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    let handlers!: AgentLinkHandlers
    let promptCount = 0
    const link = {
      closed: false,
      supportsSystemPromptAppend: () => true,
      newSession: async () => ({
        sessionId: 'settle-race-acp',
        configOptions: configOptionsFor('gemini-4-neon', 'high'),
      }),
      prompt: (params: Parameters<AgentLink['prompt']>[0]) => {
        promptCount += 1
        handlers.onSessionUpdate?.({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: promptCount === 1 ? 'first' : 'second' },
          },
        })
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
    } as unknown as AgentLink
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: new CatalogStore({ cacheDir: dir }),
      sessionStore: store,
      getLink: async (h) => {
        handlers = h
        return link
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0 }),
    })
    const base: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'settle-race-dsh' as GenerateOptions['sessionId'],
      messages: [createUserMessage({ content: [{ type: 'text', text: 'first request' }], source: { kind: 'user' } })],
      tools: [],
    }
    const run = async (options: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      for await (const chunk of adapter.stream(options)) if (chunk.type === 'block-end') blocks.push(chunk.block)
      return blocks
    }
    try {
      const firstBlocks = await run(base)
      const second = {
        ...base,
        messages: [
          ...base.messages,
          createAssistantMessage({ content: firstBlocks, source: { provider: base.provider, model: base.model } }),
          createUserMessage({ content: [{ type: 'text', text: 'second request' }], source: { kind: 'user' } }),
        ],
      }
      const stream = adapter.stream(second)[Symbol.asyncIterator]()
      const firstChunk = await stream.next()
      expect(firstChunk.done).toBe(false)
      await new Promise<void>((resolve) => setImmediate(resolve))
      await store.flush()
      expect((await readSessionMap(dir))['settle-race-dsh::chat']).toMatchObject({
        sentCount: second.messages.length,
        sentHash: prefixHash(second.messages),
        outputHash: outputHash(firstBlocks),
        inFlight: true,
      })

      const secondBlocks: ContentBlock[] = []
      for (let chunk = await stream.next(); !chunk.done; chunk = await stream.next()) {
        if (chunk.value.type === 'block-end') secondBlocks.push(chunk.value.block)
      }
      await store.flush()
      expect((await readSessionMap(dir))['settle-race-dsh::chat']).toMatchObject({
        sentCount: second.messages.length,
        sentHash: prefixHash(second.messages),
        outputHash: outputHash(secondBlocks),
      })
      expect((await readSessionMap(dir))['settle-race-dsh::chat']).not.toHaveProperty('inFlight')
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })

  it('Issue #50: syncs before hot reuse and registers the new gateway revision only once', async () => {
    const catalog = new CatalogStore()
    const source = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
    const messages: RequestMessage[] = []
    const opened: number[] = []
    let hostRevision = 1
    let revision = 0
    let checks = 0
    const account = () => ({ id: 'gw', revision, authKind: 'gateway' as const })
    const adapter = new AntigravityAcpAdapter({
      catalog,
      beforeResolveAccount: async () => {
        await Promise.resolve()
        checks++
        revision = hostRevision
        catalog.selectAccount(account())
      },
      resolveAccount: account,
      getLink: async (handlers) => {
        const linkRevision = revision
        opened.push(linkRevision)
        return createMockAgentLink({
          newSession: async () => ({
            sessionId: `gateway-${linkRevision}`,
            configOptions: configOptionsFor(source.model, 'medium'),
          }),
          prompt: async ({ sessionId }: { sessionId: string }) => {
            handlers.onSessionUpdate?.({
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `v${linkRevision}` } },
            })
            return { stopReason: 'end_turn' }
          },
        })
      },
      recycleLink: async () => undefined,
      readSettings: () => ({}),
    })
    const ask = async (text: string) => {
      messages.push(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      const reply = await collectAdapterStream(adapter, {
        ...source,
        sessionId: 'gateway-hot' as GenerateOptions['sessionId'],
        messages: [...messages],
      })
      messages.push(createAssistantMessage({ source, content: reply.blocks }))
      return reply.text
    }
    try {
      expect(await ask('first')).toBe('v1')
      expect(await ask('reuse')).toBe('v1')
      hostRevision = 2
      expect(await ask('switch')).toBe('v2')
      expect(await ask('reuse after switch')).toBe('v2')
      expect(opened).toEqual([1, 2])
      expect(checks).toBe(4)
    } finally {
      await adapter.dispose()
    }
  })

  it('Issue #50: takes cold image and discovery probes after syncing the gateway', async () => {
    const catalog = new CatalogStore()
    const model = 'gemini-4-neon'
    const calls: string[] = []
    let revision = 0
    const adapter = new AntigravityAcpAdapter({
      catalog,
      beforeResolveAccount: async () => {
        revision++
        catalog.selectAccount({ id: 'gw', revision })
        calls.push(`sync-${revision}`)
      },
      resolveAccount: () => ({ id: 'gw', revision }),
      canReadImages: () => true,
      getLink: async () => {
        calls.push(`link-${revision}`)
        return createMockAgentLink()
      },
      recycleLink: async () => undefined,
      readSettings: () => ({}),
    })
    try {
      await adapter.prepareCall('antigravity-acp', model)
      const models = await adapter.discoverModels()
      expect(calls).toEqual(['sync-1', 'link-1', 'sync-2', 'link-2'])
      expect(models.some((entry) => entry.id === model)).toBe(true)
    } finally {
      await adapter.dispose()
    }
  })

  it('Issue #50: rejects catalog updates from retired gateway sessions during and after the prompt', async () => {
    const catalog = new CatalogStore()
    const model = 'gemini-4-neon'
    const account = { id: 'gw', revision: 1 }
    catalog.selectAccount(account)
    let handlers!: AgentLinkHandlers
    const staleConfig = (sessionId: string) => {
      handlers.onSessionUpdate?.({
        sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions: configOptionsFor(model, 'medium') },
      })
    }
    const adapter = new AntigravityAcpAdapter({
      catalog,
      resolveAccount: () => account,
      getLink: async (h) => {
        handlers = h
        return createMockAgentLink({
          prompt: async ({ sessionId }: { sessionId: string }) => {
            catalog.selectAccount({ id: 'gw', revision: 2 })
            staleConfig(sessionId)
            handlers.onSessionUpdate?.({ sessionId, update: { sessionUpdate: 'usage_update', size: 1024, used: 1 } })
            handlers.onSessionUpdate?.({
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished' } },
            })
            return { stopReason: 'end_turn' }
          },
        })
      },
      recycleLink: async () => undefined,
      readSettings: () => ({}),
    })
    try {
      const reply = await collectAdapterStream(adapter, {
        provider: 'antigravity-acp',
        model,
        sessionId: 'gateway-stale' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } })],
      })
      expect(reply.text).toBe('finished')
      expect(await catalog.listAllModels()).toEqual([])
      expect((await catalog.resolveModel('antigravity-acp', model)).context?.contextWindow).not.toBe(1024)
      staleConfig('acp-mock-1')
      expect(await catalog.listAllModels()).toEqual([])
    } finally {
      await adapter.dispose()
    }
  })

  it('keeps inFlight through a later continuation without resyncing the gateway until the next round', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-continuation-settle-race-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const client = new Client({ name: 'continuation-settle-race', version: '1' })
    let syncChecks = 0
    let handlers!: AgentLinkHandlers
    let settlePrompt!: (response: { stopReason: 'end_turn' }) => void
    const pendingPrompt = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      settlePrompt = resolve
    })
    let pendingCall: Promise<unknown> | undefined
    const link = {
      closed: false,
      supportsSystemPromptAppend: () => true,
      newSession: async (params: Parameters<AgentLink['newSession']>[0]) => {
        const server = params.mcpServers[0]!
        if (!('type' in server) || server.type !== 'http') throw new Error('expected HTTP MCP bridge')
        await client.connect(
          new StreamableHTTPClientTransport(new URL(server.url), {
            requestInit: { headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) },
          }),
        )
        return { sessionId: 'continuation-settle-race-acp', configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      prompt: (params: Parameters<AgentLink['prompt']>[0]) => {
        pendingCall = client
          .callTool({ name: 'read', arguments: {} })
          .then((result) => {
            handlers.onSessionUpdate?.({
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'continuation output' },
              },
            })
            settlePrompt({ stopReason: 'end_turn' })
            return result
          })
          .catch((error: unknown) => error)
        return pendingPrompt
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
    } as unknown as AgentLink
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      beforeResolveAccount: async () => {
        syncChecks++
      },
      canReadImages: () => true,
      catalog: new CatalogStore({ cacheDir: dir }),
      sessionStore: store,
      getLink: async (h) => {
        handlers = h
        return link
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0 }),
    })
    const base = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'continuation-settle-race-dsh' as GenerateOptions['sessionId'],
      messages: [createUserMessage({ content: [{ type: 'text', text: 'run tool' }], source: { kind: 'user' } })],
      tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
    } satisfies GenerateOptions
    try {
      const firstBlocks: ContentBlock[] = []
      for await (const chunk of adapter.stream(base)) if (chunk.type === 'block-end') firstBlocks.push(chunk.block)
      const call = firstBlocks.find((block) => block.type === 'tool-call')
      expect(call).toBeDefined()
      const result = createToolResultMessage({
        callId: call!.id,
        content: [{ type: 'text', text: 'tool output' }],
        isError: false,
      })
      const next = {
        ...base,
        messages: [
          ...base.messages,
          createAssistantMessage({ content: firstBlocks, source: { provider: base.provider, model: base.model } }),
          result,
        ],
      }
      expect(syncChecks).toBe(1)
      const prepared = await adapter.prepareCall(base.provider, base.model)
      const stream = prepared.stream(next)[Symbol.asyncIterator]()
      expect((await stream.next()).done).toBe(false)
      await new Promise<void>((resolve) => setImmediate(resolve))
      await store.flush()
      expect((await readSessionMap(dir))['continuation-settle-race-dsh::chat']).toMatchObject({
        sentCount: base.messages.length,
        sentHash: prefixHash(base.messages),
        inFlight: true,
      })

      const secondBlocks: ContentBlock[] = []
      for (let chunk = await stream.next(); !chunk.done; chunk = await stream.next()) {
        if (chunk.value.type === 'block-end') secondBlocks.push(chunk.value.block)
      }
      await store.flush()
      expect((await readSessionMap(dir))['continuation-settle-race-dsh::chat']).toMatchObject({
        sentCount: next.messages.length,
        sentHash: prefixHash(next.messages),
        outputHash: outputHash(secondBlocks),
      })
      expect((await readSessionMap(dir))['continuation-settle-race-dsh::chat']).not.toHaveProperty('inFlight')
      expect(syncChecks).toBe(1)
    } finally {
      settlePrompt({ stopReason: 'end_turn' })
      await adapter.dispose()
      await client.close()
      await pendingCall
      await store.close()
    }
  })

  it('persists the advanced cancelled snapshot when cancellation confirmation arrives after cleanup and advance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-delayed-cancel-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const client = new Client({ name: 'delayed-cancel', version: '1' })
    const abort = new AbortController()
    let _handlers!: AgentLinkHandlers
    let settleCancelled!: (response: { stopReason: 'cancelled' }) => void
    const cancelledPrompt = new Promise<{ stopReason: 'cancelled' }>((resolve) => {
      settleCancelled = resolve
    })
    let pendingCall: Promise<unknown> | undefined
    const link = {
      closed: false,
      supportsSystemPromptAppend: () => true,
      newSession: async (params: Parameters<AgentLink['newSession']>[0]) => {
        const server = params.mcpServers[0]!
        if (!('type' in server) || server.type !== 'http') throw new Error('expected HTTP MCP bridge')
        await client.connect(
          new StreamableHTTPClientTransport(new URL(server.url), {
            requestInit: { headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) },
          }),
        )
        return { sessionId: 'delayed-cancel-acp', configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      prompt: () => {
        pendingCall = client.callTool({ name: 'read', arguments: {} }).catch((error: unknown) => error)
        return cancelledPrompt
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined, // 确认由测试在 finish advance 后补发。
    } as unknown as AgentLink
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: new CatalogStore({ cacheDir: dir }),
      sessionStore: store,
      getLink: async (h) => {
        _handlers = h
        return link
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0, cancelGraceMs: 30_000 }),
    })
    const base: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'delayed-cancel-dsh' as GenerateOptions['sessionId'],
      signal: abort.signal,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'run tool' }], source: { kind: 'user' } })],
      tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
    }
    try {
      const stream = adapter.stream(base)[Symbol.asyncIterator]()
      let toolBlock: ToolCallBlock | undefined
      while (!toolBlock) {
        const chunk = await stream.next()
        expect(chunk.done).toBe(false)
        if (chunk.value.type === 'block-end' && chunk.value.block.type === 'tool-call') toolBlock = chunk.value.block
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
      abort.abort()
      await new Promise<void>((resolve) => setImmediate(resolve))

      const finish = await stream.next()
      expect(finish.done).toBe(false)
      expect(finish.value.type).toBe('finish')
      if (finish.value.type === 'finish') expect(finish.value.reason.kind).toBe('tool-calls')
      settleCancelled({ stopReason: 'cancelled' })
      await new Promise<void>((resolve) => setImmediate(resolve))
      await store.flush()
      const persisted = (await readSessionMap(dir))['delayed-cancel-dsh::chat']!
      expect(persisted).toMatchObject({
        sentCount: base.messages.length,
        sentHash: prefixHash(base.messages),
        outputHash: outputHash([toolBlock]),
        cancelled: true,
      })
      expect(persisted).not.toHaveProperty('inFlight')

      const reloaded = createFileSessionStore(dir)
      const coordinator = new SessionCoordinator('/work', reloaded)
      const messages = [
        ...base.messages,
        createAssistantMessage({ content: [toolBlock], source: { provider: base.provider, model: base.model } }),
        createToolResultMessage({
          callId: toolBlock.id,
          content: [{ type: 'text', text: 'residual' }],
          isError: false,
        }),
        createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
      ]
      expect(
        await coordinator.decide({
          key: 'delayed-cancel-dsh::chat',
          options: { ...base, messages },
          hasPriorHistory: true,
          resumeEnabled: true,
          hasValidBridgeScope: () => true,
        }),
      ).toMatchObject({ kind: 'resume' })
      await reloaded.close()
    } finally {
      settleCancelled({ stopReason: 'cancelled' })
      await adapter.dispose()
      await client.close()
      await pendingCall
      await store.close()
    }
  })

  it.each([undefined, 'user', 'schedule', 'im', 'webhook', 'time-context', 'agent-message', 'subagent-settled'])(
    'routes active tool continuation consistently with request source=%s',
    async (kind) => {
      const dir = mkdtempSync(join(tmpdir(), 'agy-active-source-'))
      dirs.push(dir)
      let handlers!: AgentLinkHandlers
      let settlePrompt!: (response: { stopReason: 'end_turn' | 'cancelled' }) => void
      const pendingPrompt = new Promise<{ stopReason: 'end_turn' | 'cancelled' }>((resolve) => {
        settlePrompt = resolve
      })
      let promptCount = 0
      let cancelCount = 0
      const client = new Client({ name: 'source-test', version: '1' })
      let pendingCall: Promise<unknown> | undefined
      const deliveries: unknown[] = []
      const link = {
        closed: false,
        supportsSystemPromptAppend: () => true,
        newSession: async (params: Parameters<AgentLink['newSession']>[0]) => {
          const server = params.mcpServers[0]!
          if (!('type' in server) || server.type !== 'http') throw new Error('expected HTTP MCP bridge')
          await client.connect(
            new StreamableHTTPClientTransport(new URL(server.url), {
              requestInit: { headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])) },
            }),
          )
          return { sessionId: 'source-acp', configOptions: configOptionsFor('gemini-4-neon', 'high') }
        },
        prompt: (params: Parameters<AgentLink['prompt']>[0]) => {
          promptCount += 1
          if (promptCount === 1) {
            pendingCall = client
              .callTool({ name: 'read', arguments: {} })
              .then((result) => {
                deliveries.push(result)
                handlers.onSessionUpdate?.({
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'tool received' },
                  },
                })
                settlePrompt({ stopReason: 'end_turn' })
              })
              .catch((error: unknown) => error)
            return pendingPrompt
          }
          handlers.onSessionUpdate?.({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'new request' },
            },
          })
          return Promise.resolve({ stopReason: 'end_turn' as const })
        },
        cancel: async () => {
          cancelCount += 1
          settlePrompt({ stopReason: 'cancelled' })
        },
        closeSession: async () => ({}),
      } as unknown as AgentLink
      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        getLink: async (h) => {
          handlers = h
          return link
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, bridgeParkSettleMs: 1, idleRecycleMs: 0 }),
      })
      const base: GenerateOptions = {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: 'source-dsh' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'read' }], source: { kind: 'user' } })],
        tools: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
      }
      const run = async (options: GenerateOptions) => {
        const blocks: ContentBlock[] = []
        const finishes: string[] = []
        for await (const chunk of adapter.stream(options)) {
          if (chunk.type === 'block-end') blocks.push(chunk.block)
          if (chunk.type === 'finish') finishes.push(chunk.reason.kind)
        }
        return { blocks, finishes }
      }
      try {
        const first = await run(base)
        expect(first.finishes).toEqual(['tool-calls'])
        const call = first.blocks.find((block) => block.type === 'tool-call')!
        const assistant = createAssistantMessage({
          content: first.blocks,
          source: { provider: base.provider, model: base.model },
        })
        const event: RequestMessage =
          kind === undefined
            ? { role: 'user', content: [{ type: 'text', text: 'new event' }] }
            : createUserMessage({ content: [{ type: 'text', text: 'new event' }], source: { kind } as never })
        const result = createToolResultMessage({
          callId: call.id,
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
        })
        const next = { ...base, messages: [...base.messages, assistant, event, result] }
        const direct = kind === undefined || ['user', 'schedule', 'im', 'webhook'].includes(kind)
        expect(latestUserRequest(next.messages)).toBe(direct ? event : base.messages[0])
        expect(hasMatchingLateToolResults([assistant, event, result], outputHash(first.blocks))).toBe(!direct)
        const second = await run(next)
        expect(second.finishes).toEqual(['stop'])
        expect(cancelCount).toBe(direct ? 1 : 0)
        expect(promptCount).toBe(direct ? 2 : 1)
        await pendingCall
        expect(deliveries).toHaveLength(1)
        expect(deliveries[0]).toMatchObject({ isError: direct })
        if (!direct) expect(JSON.stringify(deliveries)).toContain('new event')
      } finally {
        settlePrompt({ stopReason: 'end_turn' })
        await adapter.dispose()
        await client.close()
        await pendingCall
      }
    },
  )

  it('drops failed brand-new or consecutively failing ACP sessions without stranding retry as unrecoverable', async () => {
    // 1. classifyTurnOutcome 判定不变量
    expect(classifyTurnOutcome('error', true, { reused: false, consecutiveErrors: 0 })).toBe('failed')
    expect(classifyTurnOutcome('error', true, { reused: true, consecutiveErrors: 0 })).toBe('cancelled')
    expect(classifyTurnOutcome('error', true, { reused: true, consecutiveErrors: 1 })).toBe('failed')
    expect(classifyTurnOutcome('error', false, { reused: true, consecutiveErrors: 0 })).toBe('failed')
    expect(classifyTurnOutcome('aborted', true, { reused: false, consecutiveErrors: 0 })).toBe('cancelled')
    expect(classifyTurnOutcome('stop', true, { reused: false, consecutiveErrors: 0 })).toBe('delivered')

    // 2. 新建会话首轮即 429 失败：不得落盘保留毒丸会话，且下一次重试允许干净 reset-fresh
    const dir = mkdtempSync(join(tmpdir(), 'agy-coord-retry-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coord = new SessionCoordinator('/work', store)
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: 'ok' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
    const opts: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, u2] }
    const dummyLink = { closed: false } as never
    const live = coord.registerNew({
      key: 'sess-1::chat',
      sessionId: 'poison-acp-session',
      link: dummyLink,
      options: opts,
      systemViaMeta: false,
    })

    // 首轮失败 → 丢弃映射并标记允许干净重试
    coord.advance(live, opts, [], true, 'failed', { allowFreshRetry: true })
    await store.flush()
    expect(coord.getLive('sess-1::chat')).toBeUndefined()
    expect((await readSessionMap(dir))['sess-1::chat']).toBeUndefined()

    // 下一轮带历史发「继续」→ 走 reset-fresh（而非报「没有可用的会话映射」）
    const retryDecision = await coord.decide({
      key: 'sess-1::chat',
      options: opts,
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
    })
    expect(retryDecision).toMatchObject({ kind: 'reset-fresh' })

    // 一次性标记消耗后，若真的没有映射则仍保持保守的 unrecoverable
    const missingDecision = await coord.decide({
      key: 'sess-1::chat',
      options: opts,
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
    })
    expect(missingDecision).toMatchObject({ kind: 'unrecoverable' })
  })

  it('ContinuationState tolerates mid-turn reasoningEffort drift (cold catalog discovery) while rejecting model/system changes', () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'call ping' }], source: { kind: 'user' } })
    const step1Opts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('medium'),
      system: 'sys-prompt',
      messages: [u1],
    }
    const cont = new ContinuationState(step1Opts)
    const call1 = {
      type: 'tool-call' as const,
      id: ToolCallId('dsh-tools-1'),
      name: 'mcp__probe__ping',
      arguments: '{"text":"a"}',
    }
    cont.emitted(call1)

    const nextMessages = [
      u1,
      createAssistantMessage({ content: [call1], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }),
      createToolResultMessage({
        callId: ToolCallId('dsh-tools-1'),
        content: [{ type: 'text', text: 'pong:a' }],
        isError: false,
      }),
    ]

    // Cold-start catalog updates default effort from medium -> high between Step 1 and Step 2
    expect(
      cont.accepts(
        {
          ...step1Opts,
          reasoningEffort: ReasoningEffortId('high'),
          messages: nextMessages,
        },
        1,
      ),
    ).toBe(true)

    // Changing model or system mid-turn must still be rejected
    expect(
      cont.accepts(
        {
          ...step1Opts,
          model: 'claude-opus-5-5',
          reasoningEffort: ReasoningEffortId('high'),
          messages: nextMessages,
        },
        1,
      ),
    ).toBe(false)
    expect(
      cont.accepts(
        {
          ...step1Opts,
          system: 'changed-system',
          messages: nextMessages,
        },
        1,
      ),
    ).toBe(false)
  })

  it('upstream error notice detection and model-router pure helpers work accurately', () => {
    expect(describeUpstreamErrorNotice('⚠ RESOURCE_EXHAUSTED (code 429): quota', false)).toContain('HTTP 429')
    expect(describeUpstreamErrorNotice('⚠ RESOURCE_EXHAUSTED (code 429): quota', true)).toBeUndefined()
    expect(describeUpstreamErrorNotice('⚠ 5-hour usage limit reached', false)).toContain('лимит за 5 часов')

    const opts = configOptionsFor('gemini-4-neon', 'high')
    expect(findModelSelector(opts)?.currentValue).toBe('gemini-4-neon')
    expect(findThoughtLevelSelector(opts)?.currentValue).toBe('high')
    expect(normalizeEffort(ReasoningEffortId('HIGH'))).toBe('high')
  })

  it('parsePermissionHandoff accepts agy 1.5+ mcp_<server>[_<hash>]_<tool> bridge requests and rejects native or foreign tools', () => {
    const tools: ToolSchema[] = [
      {
        name: 'glob',
        description: 'find files',
        parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
      },
      {
        name: 'working_directory',
        description: 'get cwd',
        parameters: { type: 'object', properties: {} },
      },
    ]
    const ctx = { sessionId: 'sess-1', serverName: 'dsh-tools', tools }
    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ]

    // agy 1.5.18 单会话直连格式（无 _meta，无 ?）
    const directReq = {
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'call-1',
        name: 'mcp_dsh-tools_glob',
        kind: 'other' as const,
        title: 'Run mcp_dsh-tools_glob',
        rawInput: { pattern: '*.ts', toolSummary: 'Find TS files' },
      },
      options,
    }
    expect(parsePermissionHandoff(directReq, ctx)).toEqual({
      name: 'glob',
      arguments: JSON.stringify({ pattern: '*.ts', toolSummary: 'Find TS files' }),
    })
    expect(
      describePermissionRequest(directReq, { ...ctx, toolNames: ['glob', 'working_directory'] }).programmaticName,
    ).toBe('bridge-mcp')

    // agy 1.5.18 多会话哈希后缀格式（mcp_dsh-tools_<8hex>_<tool>）
    const hashedReq = {
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'call-2',
        name: 'mcp_dsh-tools_c3f49ada_working_directory',
        kind: 'other' as const,
        title: 'Run mcp_dsh-tools_c3f49ada_working_directory',
        rawInput: {},
      },
      options,
    }
    expect(parsePermissionHandoff(hashedReq, ctx)).toEqual({
      name: 'working_directory',
      arguments: '{}',
    })

    // 无 name 字段但 title 为标准桥前缀时也可识别
    expect(
      parsePermissionHandoff(
        {
          sessionId: 'sess-1',
          toolCall: {
            toolCallId: 'call-3',
            kind: 'other' as const,
            title: 'Run mcp_dsh-tools_ee5cdb32_glob',
            rawInput: { pattern: '**/*.md' },
          },
          options,
        },
        ctx,
      ),
    ).toEqual({
      name: 'glob',
      arguments: JSON.stringify({ pattern: '**/*.md' }),
    })

    // 已清理旧版 wrapped MCP（is_mcp_tool_call / call_mcp_tool）后必须拒绝
    expect(
      parsePermissionHandoff(
        {
          sessionId: 'sess-1',
          toolCall: {
            toolCallId: 'call-3b',
            name: 'call_mcp_tool',
            kind: 'other' as const,
            title: 'Run glob?',
            _meta: { is_mcp_tool_call: true, mcp: { server: 'dsh-tools_ee5cdb32', tool: 'glob' } },
            rawInput: { arguments: { pattern: '**/*.md' } },
          },
          options,
        },
        ctx,
      ),
    ).toBeUndefined()

    // 必须继续拒绝：原生工具、未知 MCP server、未声明的工具名、错误会话
    expect(
      parsePermissionHandoff(
        {
          sessionId: 'sess-1',
          toolCall: {
            toolCallId: 'call-4',
            name: 'run_command',
            kind: 'execute',
            title: 'Run run_command',
            rawInput: { cmd: 'ls' },
          },
          options,
        },
        ctx,
      ),
    ).toBeUndefined()
    expect(
      parsePermissionHandoff(
        {
          sessionId: 'sess-1',
          toolCall: {
            toolCallId: 'call-5',
            name: 'mcp_other-server_glob',
            kind: 'other',
            title: 'Run mcp_other-server_glob',
            rawInput: {},
          },
          options,
        },
        ctx,
      ),
    ).toBeUndefined()
    expect(
      parsePermissionHandoff(
        {
          sessionId: 'sess-1',
          toolCall: {
            toolCallId: 'call-6',
            name: 'mcp_dsh-tools_evil_tool',
            kind: 'other',
            title: 'Run mcp_dsh-tools_evil_tool',
            rawInput: {},
          },
          options,
        },
        ctx,
      ),
    ).toBeUndefined()
    expect(
      parsePermissionHandoff(
        {
          sessionId: 'other-sess',
          toolCall: {
            toolCallId: 'call-7',
            name: 'mcp_dsh-tools_glob',
            kind: 'other',
            title: 'Run mcp_dsh-tools_glob',
            rawInput: {},
          },
          options,
        },
        ctx,
      ),
    ).toBeUndefined()
  })

  it('keeps DSH role=system messages in USER_INPUT (avoiding upstream 429) while routing explicit options.system to _meta.antigravity.systemPrompt.append', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-sysmeta-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    const sys1 = createSystemMessage('You are an AI agent powered by DeepSeek Harness.')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello world' }], source: { kind: 'user' } })
    const sampleTool: ToolSchema = {
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
    }

    // 1. 纯函数校验：普通对话（options.system=undefined，前导 role='system'）留在 USER_INPUT
    //    且纯文本 system 消息直接以无转义多行正文输出，保留原文一字不改
    const multiSys: RequestMessage = {
      ...sys1,
      content: [
        { type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' },
        { type: 'text', text: 'Line 1 with "quotes"\nLine 2 with \\backslash' },
      ],
    }
    const normalBlocks = await buildFullPrompt(undefined, [multiSys, u1], [sampleTool], {
      supported: false,
    })
    const normalText = normalBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    const bridgeInstruction =
      'Ты работаешь в DeepSeek Harness (DSH). Соблюдай инструкции сессии и используй только объявленные в ней инструменты.'
    expect(normalText).toContain(`<dsh-tool-policy>${bridgeInstruction}\n`)
    expect(normalText.split(bridgeInstruction)).toHaveLength(2)
    expect(normalText).toContain('<dsh-tool-signatures>')
    expect(normalText).toContain('read(file_path: string)')
    expect(normalText).toContain(
      '<dsh-message role="system">\nYou are an AI agent powered by DeepSeek Harness.\n\nLine 1 with "quotes"\nLine 2 with \\backslash\n</dsh-message>',
    )
    expect(normalText).not.toContain('[{"type":"text","text":"You are an AI agent')
    expect(normalText).toContain('hello world')

    // 逆解析校验：纯文本多行 system、形似 JSON 数组正文、以及含闭合标签回退 JSON 均精确往返
    const parsedNormal = parsePromptTranscript(normalBlocks)
    expect(parsedNormal.entries[0]).toEqual({
      role: 'system',
      content: [
        {
          type: 'text',
          text: 'You are an AI agent powered by DeepSeek Harness.\n\nLine 1 with "quotes"\nLine 2 with \\backslash',
        },
      ],
    })
    const arrayLikeSys = createSystemMessage('[1, 2, 3]')
    expect(parsePromptTranscript([{ type: 'text', text: encodeMessage(arrayLikeSys) }]).entries).toEqual([
      { role: 'system', content: [{ type: 'text', text: '[1, 2, 3]' }] },
    ])
    const tagSys = createSystemMessage('keep </dsh-message> literal')
    const encodedTagSys = encodeMessage(tagSys)
    expect(encodedTagSys).toContain('[{"type":"text"')
    expect(parsePromptTranscript([{ type: 'text', text: encodedTagSys }]).entries).toEqual([
      { role: 'system', content: [{ type: 'text', text: 'keep </dsh-message> literal' }] },
    ])

    // 显式 options.system 走 systemPrompt.append 时，adapter 传 undefined 给 buildFullPrompt，省略 <dsh-system>
    const oneShotBlocks = await buildFullPrompt(undefined, [u1], [], {
      supported: false,
    })
    const oneShotText = oneShotBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(oneShotText).not.toContain('<dsh-system>')
    expect(oneShotText).toContain(`<dsh-tool-policy>${bridgeInstruction}\n`)
    expect(oneShotText).toContain('hello world')

    // 2. Adapter 端到端校验：确认常规对话与一次性请求的 session/new _meta 与 prompt 内容
    const capturedNewMeta: unknown[] = []
    const capturedPrompts: string[] = []
    let handlersRef: { onSessionUpdate: (n: unknown) => void } | undefined
    let sessionSeq = 0

    const mockLink = {
      closed: false,
      initializeResponse: {
        agentCapabilities: {
          promptCapabilities: { image: false },
          sessionCapabilities: { resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      newSession: async (params: { _meta?: unknown }) => {
        capturedNewMeta.push(params._meta)
        sessionSeq += 1
        return {
          sessionId: `acp-sys-${sessionSeq}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
          models: {
            currentModelId: 'gemini-4-neon-high',
            availableModels: [
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
              { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
              { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
              { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
            ],
          },
        }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
      prompt: async (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        capturedPrompts.push(params.prompt.map((b) => b.text ?? '').join('\n'))
        handlersRef?.onSessionUpdate({
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        })
        return { stopReason: 'end_turn' as const }
      },
    }

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (handlers) => {
        handlersRef = handlers as { onSessionUpdate: (n: unknown) => void }
        return mockLink as never
      },
      recycleLink: async () => undefined,
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    // 2a. 常规 DSH 对话：不得把 role=system 或 tool-policy 塞进 _meta.antigravity.systemPrompt.append
    for await (const _chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: 'dsh-sys-1' as GenerateOptions['sessionId'],
      messages: [sys1, u1],
    })) {
      // drain
    }

    const normalMeta = capturedNewMeta[0] as Record<string, unknown>
    expect(normalMeta?.disableBuiltInTools).toBe(true)
    expect(normalMeta?.antigravity).toBeUndefined()
    expect(capturedPrompts[0]).toContain('You are an AI agent powered by DeepSeek Harness.')
    expect(capturedPrompts[0]).toContain('<dsh-tool-policy>')
    expect(capturedPrompts[0]).toContain('hello world')

    // 2b. 显式 options.system 一次性请求（如 session-title）：仍走 _meta.antigravity.systemPrompt.append
    for await (const _chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      purpose: 'session-title',
      system: 'Summarize title only.',
      messages: [u1],
    })) {
      // drain
    }

    const oneShotMeta = capturedNewMeta[1] as Record<string, unknown>
    expect(oneShotMeta?.disableBuiltInTools).toBe(true)
    const oneShotAgyMeta = oneShotMeta?.antigravity as Record<string, unknown>
    expect(oneShotAgyMeta?.enabledTools).toBeUndefined()
    expect(oneShotAgyMeta?.eagerMcpServers).toBeUndefined()
    expect((oneShotAgyMeta?.systemPrompt as { append?: string } | undefined)?.append).toBe('Summarize title only.')
    expect(capturedPrompts[1]).not.toContain('Summarize title only.')
    expect(capturedPrompts[1]).toContain('hello world')

    // 同时验证 session/new 的 models.availableModels 已被 CatalogStore 直接吸收（无需 CLI）
    const neon = await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')
    const claude = await catalog.resolveModel('antigravity-acp', 'claude-opus-5-5')
    const orch = await catalog.resolveModel('antigravity-acp', 'gemini-pro-orchestrator')
    // 当前 Neon 选择器没有 xhigh，不能用 availableModels 扩充它。
    expect(neon.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'medium', 'high'])
    expect(claude.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'high'])
    expect(orch.reasoning).toBeUndefined()

    await catalog.flush()
    // 重启后优先查询当前 CLI；无结果时仍能恢复同模型缓存。
    let cliCalls = 0
    const reloaded = new CatalogStore({
      cacheDir: dir,
      loadCliModels: async () => {
        cliCalls += 1
        return []
      },
    })
    const claudeReloaded = await reloaded.resolveModel('antigravity-acp', 'claude-opus-5-5')
    expect(claudeReloaded.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'high'])
    expect(cliCalls).toBe(1)

    await adapter.dispose()
    await store.close()
  })

  it('ContinuationState tolerates developer snapshot additions and bulk retirements during tool continuation without aborting', () => {
    const dev = (text: string) =>
      createDeveloperMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'mnemon', form: 'snapshot', sections: [{ name: 'runtime', text }] } as never,
      }) as RequestMessage
    const sys = createSystemMessage('DSH system prompt')
    const d1 = dev('SNAP 1')
    const d2 = dev('SNAP 2')
    const d3 = dev('SNAP 3')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'inspect workspace' }], source: { kind: 'user' } })
    const call1 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-dev-1'), name: 'read', arguments: '{}' }
    const a1 = createAssistantMessage({
      content: [call1],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr1 = createToolResultMessage({
      callId: ToolCallId('dsh-tools-dev-1'),
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    })

    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [sys, d1, d2, u1],
    }
    const cont = new ContinuationState(baseOpts)
    cont.emitted(call1)

    // 1. 工具等待期间在尾部或 assistant 后追加新的 developer 快照：必须接受
    expect(cont.accepts({ ...baseOpts, messages: [sys, d1, d2, u1, a1, tr1, d3] }, 1)).toBe(true)
    expect(cont.accepts({ ...baseOpts, messages: [sys, d1, d2, u1, d3, a1, tr1] }, 1)).toBe(true)

    // 2. 工具等待期间批量退休历史 d1、d2 并在尾部追加 d3：双指针必须对齐放行
    expect(cont.accepts({ ...baseOpts, messages: [sys, u1, a1, tr1, d3] }, 1)).toBe(true)

    // 3. 历史中间篡改或插入未见过的 developer 消息、或删掉 system/user：仍必须严格拒绝
    expect(cont.accepts({ ...baseOpts, messages: [sys, dev('TAMPERED'), u1, a1, tr1] }, 1)).toBe(false)
    expect(cont.accepts({ ...baseOpts, messages: [u1, a1, tr1] }, 1)).toBe(false)
  })

  it('collects between-step and trailing mid-turn host messages (Issue #10) without swallowing subagent-settled or duplicating across steps', async () => {
    const sys1 = createSystemMessage('System v1')
    const sys2 = createSystemMessage('System v2 refreshed in-place')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'wait for subagent' }], source: { kind: 'user' } })
    const call1 = {
      type: 'tool-call' as const,
      id: ToolCallId('dsh-tools-wait-1'),
      name: 'wait_agent',
      arguments: '{}',
    }
    const a1 = createAssistantMessage({
      content: [call1],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr1 = createToolResultMessage({
      callId: ToolCallId('dsh-tools-wait-1'),
      content: [{ type: 'text', text: '{"timedOut":false}' }],
      isError: false,
    })

    const devBetween = createDeveloperMessage({
      content: [{ type: 'text', text: 'NEW MEMORY SNAPSHOT' }],
      source: {
        kind: 'mnemon',
        form: 'snapshot',
        sections: [{ name: 'runtime', text: 'NEW MEMORY SNAPSHOT' }],
      } as never,
    }) as RequestMessage
    const settled = createUserMessage({
      content: [{ type: 'text', text: 'Subagent worker-1 finished. Secret=SUBAGENT-42' }],
      source: { kind: 'subagent-settled' } as never,
    }) as RequestMessage
    const jobDone = createUserMessage({
      content: [{ type: 'text', text: 'Background job finished.' }],
      source: { kind: 'tool-jobs' } as never,
    }) as RequestMessage

    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [sys1, u1],
    }
    const host = { continuation: new ContinuationState(baseOpts) }
    host.continuation.emitted(call1)

    // 1. 原地刷新 system 槽位 + 步间夹带 devBetween + 尾部追加 subagent-settled & tool-jobs：
    //    必须精准收集 [devBetween, settled, jobDone]，且不把原地刷新的 sys2 重复算进新增事件
    const step2Opts: GenerateOptions = {
      ...baseOpts,
      messages: [sys2, u1, devBetween, a1, tr1, settled, jobDone],
    }
    expect(host.continuation.accepts(step2Opts, 1)).toBe(true)
    const collected1 = host.continuation.collectMidTurnHostMessages(step2Opts, 1)
    expect(collected1).toEqual([devBetween, settled, jobDone])

    // 2. 编码为 <dsh-mid-turn-events> 信封（含标准 <dsh-message>）
    const encoded = await buildMidTurnHostContent(collected1, { supported: false })
    expect(encoded).toHaveLength(1)
    const text = encoded[0]?.type === 'text' ? encoded[0].text : ''
    expect(text).toContain(MID_TURN_EVENTS_OPEN)
    expect(text).toContain(MID_TURN_EVENTS_CLOSE)
    expect(text).toContain('SUBAGENT-42')
    expect(text).toContain('NEW MEMORY SNAPSHOT')
    expect(text).toContain('Background job finished.')

    // 3. 轮换账本后进入第 2 段工具调用：已透传过的 devBetween/settled/jobDone 不得重复收集
    rotateContinuation(host, step2Opts)
    const call2 = { type: 'tool-call' as const, id: ToolCallId('dsh-tools-read-2'), name: 'read', arguments: '{}' }
    host.continuation.emitted(call2)
    const a2 = createAssistantMessage({
      content: [call2],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr2 = createToolResultMessage({
      callId: ToolCallId('dsh-tools-read-2'),
      content: [{ type: 'text', text: 'file ok' }],
      isError: false,
    })
    const step3Opts: GenerateOptions = {
      ...step2Opts,
      messages: [...step2Opts.messages, a2, tr2],
    }
    expect(host.continuation.accepts(step3Opts, 1)).toBe(true)
    expect(host.continuation.collectMidTurnHostMessages(step3Opts, 1)).toEqual([])

    // 4. 尾部若出现人类用户发言（source.kind === 'user' 或无 source 的 RequestUserInput），
    //    绝不视为宿主上下文，必须拒绝续轮走正规打断通路
    const humanInterrupt = createUserMessage({
      content: [{ type: 'text', text: 'stop and change plan' }],
      source: { kind: 'user' },
    })
    const rawUserInput: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'raw human input' }] }
    expect(host.continuation.isHostContext(humanInterrupt)).toBe(false)
    expect(host.continuation.isHostContext(rawUserInput)).toBe(false)
    expect(host.continuation.accepts({ ...step3Opts, messages: [...step3Opts.messages, humanInterrupt] }, 1)).toBe(
      false,
    )
    expect(host.continuation.accepts({ ...step3Opts, messages: [...step3Opts.messages, rawUserInput] }, 1)).toBe(false)
  })

  it('catches agent executor error notice after a prior step tool call even when tool_call_update(completed) arrives after resume()', async () => {
    let resolvePrompt!: (resp: { stopReason: 'end_turn' }) => void
    const promptPromise = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
      resolvePrompt = resolve
    })
    const fakeLink = {
      prompt: () => promptPromise,
      cancel: async () => undefined,
    }
    const pending = new Set<string>(['dsh-tools-137'])
    const fakeBridge = {
      hasPending: (id: string) => pending.has(id),
      deliverResults: async (results: Array<{ callId: string }>) => {
        for (const r of results) pending.delete(r.callId)
      },
      exposedToolSchemas: () => [],
      exposedToolNames: () => [],
    }
    const terminations: Array<{ reason: string; clean?: boolean }> = []
    const turn = new PromptTurn('acp-step-err', {
      link: fakeLink as never,
      bridge: fakeBridge as never,
      bridgeOwner: 'owner-1',
      promptTimeoutMs: 60_000,
      parkSettleMs: 5,
      onTerminate: (reason, info) => terminations.push({ reason, clean: info?.clean }),
    })

    turn.startPrompt([{ type: 'text', text: 'filter tags' }])
    // Step 1: 模型发起工具调用并 park
    turn.handleSessionUpdate({
      sessionId: 'acp-step-err',
      update: { sessionUpdate: 'tool_call', toolCallId: 'acp-tc-1', title: 'bash', status: 'pending' },
    } as never)
    turn.handleParkedCall({ callId: 'dsh-tools-137', name: 'bash', arguments: '{"command":"echo ok"}' })

    const step1Chunks: Array<{ type: string; reason?: unknown }> = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step1Chunks.push(chunk)
    }
    expect(step1Chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })

    // Step 2: 宿主回喂工具结果后，agy 先发回 Step 1 工具的 completed 更新，随后执行器报错并以 end_turn 收尾
    turn.resume()
    await turn.deliverToolResults([{ callId: 'dsh-tools-137', text: 'ok', isError: false }])
    turn.handleSessionUpdate({
      sessionId: 'acp-step-err',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'acp-tc-1', status: 'completed' },
    } as never)
    turn.handleSessionUpdate({
      sessionId: 'acp-step-err',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found\n',
        },
      },
    } as never)
    resolvePrompt({ stopReason: 'end_turn' })

    const step2Chunks: Array<{ type: string; reason?: { kind: string; failure?: { code: string; message: string } } }> =
      []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step2Chunks.push(chunk as never)
    }
    const finish = step2Chunks.at(-1)
    expect(finish?.type).toBe('finish')
    expect(finish?.reason?.kind).toBe('error')
    expect(finish?.reason?.failure?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
    expect(finish?.reason?.failure?.message).toContain('MODEL_PLACEHOLDER_M532')
    expect(terminations).toHaveLength(1)
    expect(terminations[0]?.clean).toBe(true)
  })

  it('sends _meta.antigravity.eagerMcpServers=["dsh-tools"] across session/new, session/resume, and session/fork when tools are attached (agy 1.5.26+)', async () => {
    expect(buildSessionMeta()).toEqual({ disableBuiltInTools: true })
    expect(buildSessionMeta({ hasBridgeTools: true })).toEqual({
      disableBuiltInTools: true,
      antigravity: { eagerMcpServers: ['dsh-tools'] },
    })
    expect(buildSessionMeta({ hasBridgeTools: true, systemAppend: 'SYS-HINT' })).toEqual({
      disableBuiltInTools: true,
      antigravity: {
        eagerMcpServers: ['dsh-tools'],
        systemPrompt: { append: 'SYS-HINT' },
      },
    })

    const dir = mkdtempSync(join(tmpdir(), 'agy-eager-meta-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, loadCliModels: async () => [] })
    const sampleTools: ToolSchema[] = [
      {
        name: 'echo',
        description: 'Echo text',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      },
    ]

    const newMetas: Array<Record<string, unknown> | undefined> = []
    const resumeMetas: Array<Record<string, unknown> | undefined> = []
    const forkMetas: Array<Record<string, unknown> | undefined> = []
    let handlersRef: AgentLinkHandlers | undefined
    let linkClosed = false
    let seq = 0

    const makeLink = () => ({
      get closed() {
        return linkClosed
      },
      initializeResponse: {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, fork: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async (params: { _meta?: Record<string, unknown> }) => {
        newMetas.push(params._meta)
        return { sessionId: `acp-new-${++seq}`, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      resumeSession: async (params: { sessionId: string; _meta?: Record<string, unknown> }) => {
        resumeMetas.push(params._meta)
        return { sessionId: params.sessionId, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      forkSession: async (params: { sessionId: string; _meta?: Record<string, unknown> }) => {
        forkMetas.push(params._meta)
        return { sessionId: `acp-fork-${++seq}`, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string }) => {
        handlersRef?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    })

    const parentSid = 'dsh-eager-parent' as GenerateOptions['sessionId']
    const childSid = 'dsh-eager-child' as GenerateOptions['sessionId']
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      resolveSessionHeader: (id) => (id === childSid ? { isSeeded: true, parentSession: parentSid } : undefined),
      getLink: async (h) => {
        handlersRef = h
        return makeLink() as unknown as AgentLink
      },
      recycleLink: async () => {},
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const drain = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
      }
      return blocks
    }

    // 1. session/new with tools + explicit system prompt -> eagerMcpServers & systemPrompt.append coexist
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
    const a1Blocks = await drain({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: parentSid,
      system: 'Keep replies terse.',
      tools: sampleTools,
      messages: [u1],
    })
    expect(newMetas[0]).toEqual({
      disableBuiltInTools: true,
      antigravity: {
        eagerMcpServers: ['dsh-tools'],
        systemPrompt: { append: 'Keep replies terse.' },
      },
    })

    // 2. 模拟链路关闭后跨进程 session/resume 带工具 -> 同样携带 eagerMcpServers
    linkClosed = true
    const a1 = createAssistantMessage({
      content: a1Blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } })
    const a2Blocks = await drain({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: parentSid,
      system: 'Keep replies terse.',
      tools: sampleTools,
      messages: [u1, a1, u2],
    })
    expect(resumeMetas[0]).toEqual({
      disableBuiltInTools: true,
      antigravity: { eagerMcpServers: ['dsh-tools'] },
    })

    // 3. session/fork 带工具 -> 同样携带 eagerMcpServers
    linkClosed = false
    const a2 = createAssistantMessage({
      content: a2Blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const uFork = createUserMessage({ content: [{ type: 'text', text: 'forked turn' }], source: { kind: 'user' } })
    await drain({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: childSid,
      system: 'Keep replies terse.',
      tools: sampleTools,
      messages: [u1, a1, u2, a2, uFork],
    })
    expect(forkMetas[0]).toEqual({
      disableBuiltInTools: true,
      antigravity: { eagerMcpServers: ['dsh-tools'] },
    })

    await adapter.dispose()
    await store.close()
  })

  it('latestUserRequest selects schedule/im/webhook triggers instead of replaying stale user turns', () => {
    const oldUser = createUserMessage({ content: [{ type: 'text', text: '发版' }], source: { kind: 'user' } })
    const oldAssistant = createAssistantMessage({
      content: [{ type: 'text', text: '已完成发版' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const scheduleMsg = {
      role: 'user',
      content: [{ type: 'text', text: '[SCHEDULE REMINDER BATCH]\ncheck releases' }],
      source: { kind: 'schedule' },
    } as unknown as RequestMessage
    const reminderMsg = {
      role: 'user',
      content: [{ type: 'text', text: '<system-reminder>\ntime update\n</system-reminder>' }],
      source: { kind: 'runtime-context' },
    } as unknown as RequestMessage
    expect(latestUserRequest([oldUser, oldAssistant, scheduleMsg, reminderMsg])).toBe(scheduleMsg)
    const block = currentRequestBlock([oldUser, oldAssistant, scheduleMsg, reminderMsg])
    expect(block?.type === 'text' ? block.text : '').toContain('[SCHEDULE REMINDER BATCH]')
    expect(block?.type === 'text' ? block.text : '').not.toContain('发版')

    const toolCallAssistant = createAssistantMessage({
      content: [{ type: 'tool-call', id: ToolCallId('call-1'), name: 'read', arguments: '{}' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const toolResult = createToolResultMessage({
      callId: ToolCallId('call-1'),
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    })
    expect(latestUserRequest([oldUser, toolCallAssistant, toolResult, reminderMsg])).toBe(oldUser)
  })

  it('Issue #19: recovers via reset-fresh and releases registry/link busy state when upstream prompt settles early while a tool call is parked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue19-parked-timeout-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const askTool: ToolSchema = {
      name: 'ask_user_question',
      description: 'Ask user a question',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    }

    let activeHandlers: AgentLinkHandlers | undefined
    let newSeq = 0
    const closedSessions: string[] = []
    const promptsBySession = new Map<string, string[]>()
    const mcpConfigs = new Map<string, { url: string; auth: string }>()
    let releaseParkedPrompt!: (res: { stopReason: 'end_turn' }) => void
    const mcpClients: Client[] = []

    const mockOpts: SessionConfigOption[] = [
      {
        id: 'model',
        category: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ] as unknown as SessionConfigOption[]

    const mockLink = {
      closed: false,
      initializeResponse: {
        agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
      },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      async newSession(params: {
        mcpServers?: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }>
      }) {
        newSeq += 1
        const sid = `acp-issue19-${newSeq}`
        const srv = params.mcpServers?.[0]
        const auth = srv?.headers?.find((h) => h.name.toLowerCase() === 'authorization')?.value
        if (srv?.url && auth) mcpConfigs.set(sid, { url: srv.url, auth })
        return { sessionId: sid, configOptions: mockOpts }
      },
      async setConfigOption() {
        return { configOptions: mockOpts }
      },
      async setMode() {
        return {}
      },
      async closeSession(sessionId: string) {
        closedSessions.push(sessionId)
      },
      async cancel() {},
      prompt(params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) {
        const text = params.prompt
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n')
        const list = promptsBySession.get(params.sessionId) ?? []
        list.push(text)
        promptsBySession.set(params.sessionId, list)

        if (params.sessionId === 'acp-issue19-1') {
          const cfg = mcpConfigs.get(params.sessionId)!
          const promise = new Promise<{ stopReason: 'end_turn' }>((resolve) => {
            releaseParkedPrompt = resolve
          })
          // 模拟 agy 收到 prompt 后立即调用 MCP 桥 ask_user_question（随后 hang 住等待用户回答）
          void (async () => {
            try {
              const client = new Client({ name: 'fake-agy', version: '1.5.28' })
              const transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
                requestInit: { headers: { authorization: cfg.auth } },
              })
              await client.connect(transport)
              mcpClients.push(client)
              await client.callTool({ name: 'ask_user_question', arguments: { q: '选哪个方案？' } })
            } catch {
              // 忽略取消/关闭导致的连接中断
            }
          })()
          return promise
        }

        // 重建后的新会话 acp-issue19-2 正常完成回复（含续轮复用）
        const reply = list.length === 1 ? '收到方案 B，已按方案 B 完成。' : '已继续处理后续问题。'
        return Promise.resolve().then(() => {
          activeHandlers?.onSessionUpdate?.({
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
          } as never)
          return { stopReason: 'end_turn' as const }
        })
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => {
        activeHandlers = h
        return mockLink
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0, bridgeParkSettleMs: 10 }),
    })

    try {
      const sid = 'dsh-issue19-conv' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: '请帮我确认方案' }], source: { kind: 'user' } })

      // 1. 第 1 步：模型调用 ask_user_question，adapter 以 tool-calls 挂起等待用户
      let parkedCallId = ''
      let finish1 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [askTool],
        messages: [u1],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') parkedCallId = String(chunk.block.id)
        if (chunk.type === 'finish') finish1 = chunk.reason.kind
      }
      expect(finish1).toBe('tool-calls')
      expect(parkedCallId).toMatch(/^dsh-tools-/)
      expect(adapter.isLinkBusy(mockLink)).toBe(true)

      // 2. 模拟用户开会超过 3 分钟：上游 agy 180s MCP 超时并提前以 end_turn 结束 session/prompt
      releaseParkedPrompt({ stopReason: 'end_turn' })
      await new Promise((r) => setTimeout(r, 30))

      // 后台落定后必须立刻回收 TurnRegistry 句柄（isLinkBusy 归零）、静默关闭已分叉旧会话，并保留磁盘 inFlight 标记
      expect(adapter.isLinkBusy(mockLink)).toBe(false)
      expect(closedSessions).toContain('acp-issue19-1')
      const diskAfterEarlySettle = (await readSessionMap(dir))[`${sid}::chat`]
      expect(diskAfterEarlySettle?.inFlight).toBe(true)

      // Ответ на прежнее действие остаётся в истории; для продолжения нужен новый ввод.
      const a1Tool = createAssistantMessage({
        content: [
          {
            type: 'tool-call',
            id: ToolCallId(parkedCallId),
            name: 'ask_user_question',
            arguments: JSON.stringify({ q: '选哪个方案？' }),
          },
        ],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const toolResult = createToolResultMessage({
        callId: ToolCallId(parkedCallId),
        content: [{ type: 'text', text: '用户选择了方案 B' }],
        isError: false,
      })
      const request = await afterLateResult(adapter, sid, [askTool], [u1, a1Tool, toolResult])
      expect(newSeq).toBe(1)
      let reply2 = ''
      let finish2 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [askTool],
        messages: [u1, a1Tool, toolResult, request],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') reply2 += chunk.block.text
        if (chunk.type === 'finish') finish2 = chunk.reason.kind
      }
      expect(finish2).toBe('stop')
      expect(reply2).toContain('方案 B')
      expect(newSeq).toBe(2)
      expect(promptsBySession.get('acp-issue19-2')?.[0]).toContain('用户选择了方案 B')
      expect(adapter.isLinkBusy(mockLink)).toBe(false)

      // 4. 后续新消息正常原位复用新会话 acp-issue19-2（不重开会话，也不再卡死）
      const a2 = createAssistantMessage({
        content: [{ type: 'text', text: reply2 }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: '继续下一步' }], source: { kind: 'user' } })
      let reply3 = ''
      let finish3 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [askTool],
        messages: [u1, a1Tool, toolResult, request, a2, u2],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') reply3 += chunk.block.text
        if (chunk.type === 'finish') finish3 = chunk.reason.kind
      }
      expect(finish3).toBe('stop')
      expect(reply3).toContain('后续问题')
      expect(newSeq).toBe(2)
      expect(adapter.isLinkBusy(mockLink)).toBe(false)
    } finally {
      for (const client of mcpClients) await client.close().catch(() => undefined)
      await adapter.dispose()
      await store.close()
    }
  })

  it('Batch 1 P1 #2: early consumer break drops stale live cursor, cleans up ephemeral sessions, and pre-prompt abort never recycles shared link', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-p1-early-close-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const optsCfg = configOptionsFor('gemini-4-neon', 'high')

    let activeHandlers: AgentLinkHandlers | undefined
    let seq = 0
    let recycled = 0
    const closedSessions: string[] = []
    const cleanedEphemerals: string[] = []
    const promptsBySession = new Map<string, string[]>()
    const pendingResolvers = new Map<string, (res: { stopReason: 'cancelled' | 'end_turn' }) => void>()

    const mockLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      newSession: async () => ({ sessionId: `acp-ec-${++seq}`, configOptions: optsCfg }),
      resumeSession: async (p: { sessionId: string }) => ({ sessionId: p.sessionId, configOptions: optsCfg }),
      setConfigOption: async () => ({ configOptions: optsCfg }),
      setMode: async () => ({}),
      closeSession: async (sid: string) => {
        closedSessions.push(sid)
      },
      cancel: async (sid: string) => {
        pendingResolvers.get(sid)?.({ stopReason: 'cancelled' })
      },
      prompt: (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = p.prompt.map((b) => b.text ?? '').join('\n')
        promptsBySession.set(p.sessionId, [...(promptsBySession.get(p.sessionId) ?? []), text])
        if (text.includes('HANG_FOR_BREAK') && !text.includes('u3')) {
          queueMicrotask(() => {
            activeHandlers?.onSessionUpdate?.({
              sessionId: p.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } },
            })
          })
          return new Promise<{ stopReason: 'cancelled' | 'end_turn' }>((resolve) => {
            pendingResolvers.set(p.sessionId, resolve)
          })
        }
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${p.sessionId}` } },
        })
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => {
        activeHandlers = h
        return mockLink
      },
      recycleLink: async () => {
        recycled += 1
      },
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      onEphemeralSessionClosed: (sid) => {
        cleanedEphemerals.push(sid)
      },
    })

    try {
      // 1. 一次性会话消费者提前 break：必须立即中止、关闭远端会话并触发 onEphemeralSessionClosed
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        purpose: 'session-title',
        messages: [
          createUserMessage({ content: [{ type: 'text', text: 'HANG_FOR_BREAK title' }], source: { kind: 'user' } }),
        ],
      })) {
        if (chunk.type === 'text-delta') break
      }
      await expect.poll(() => cleanedEphemerals).toEqual(['acp-ec-1'])
      expect(closedSessions).toContain('acp-ec-1')

      // 2. 聊天会话复用第 2 轮消费者提前 break：内存旧 live 必须丢弃（磁盘保 inFlight: true），
      // 后续第 3 轮重建新会话而非复用旧游标重复发送 u2，且旧会话取消落定后被关闭。
      const sid = 'chat-ec' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'u1' }], source: { kind: 'user' } })
      for await (const _chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        messages: [u1],
      })) {
        /* drain */
      }
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'ok:acp-ec-2' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'HANG_FOR_BREAK u2' }], source: { kind: 'user' } })
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        messages: [u1, a1, u2],
      })) {
        if (chunk.type === 'text-delta') break
      }
      await store.flush()
      expect((await readSessionMap(dir))['chat-ec::chat']).toMatchObject({ inFlight: true })
      await expect.poll(() => closedSessions).toContain('acp-ec-2')

      const u3 = createUserMessage({ content: [{ type: 'text', text: 'u3' }], source: { kind: 'user' } })
      let fin3 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        messages: [u1, a1, u2, u3],
      })) {
        if (chunk.type === 'finish') fin3 = chunk.reason.kind
      }
      expect(fin3).toBe('stop')
      expect(promptsBySession.has('acp-ec-3')).toBe(true)
      expect(promptsBySession.get('acp-ec-2')).toHaveLength(2)

      // 3. markInFlightBeforePrompt 阶段 signal abort：未发 prompt，绝不回收共享链路
      const ac = new AbortController()
      const origWrite = store.setCritical.bind(store)
      let triggerAbort = true
      store.setCritical = async (key, entry) => {
        if (triggerAbort) {
          triggerAbort = false
          ac.abort(new Error('pre-prompt abort'))
        }
        await origWrite(key, entry)
      }
      await expect(
        (async () => {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            sessionId: 'pre-prompt-abort' as GenerateOptions['sessionId'],
            messages: [u1],
            signal: ac.signal,
          })) {
            /* noop */
          }
        })(),
      ).rejects.toThrow()
      expect(recycled).toBe(0)
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })

  it('Batch 1 P1 #4 & #5: ContinuationState ignores empty id and handles interleaved host notices between parallel tool results, and reuse with tools=[] clears bridge tools', async () => {
    // 1. 无 id 的历史 RequestUserInput 不得把 "" 写入 #knownIds
    const rawUser: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'raw input' }] }
    const rawHostNotice: RequestMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'host notice without id' }],
      source: { kind: 'time-context' } as never,
    }
    const baseNoId: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [rawUser],
    }
    const contNoId = new ContinuationState(baseNoId)
    expect(contNoId.isHostContext(rawHostNotice)).toBe(true)

    // 2. 并行工具结果间穿插宿主通知时，extractTrailingToolBatch + accepts 完整接续且透传穿插宿主消息
    const c1 = ToolCallId('call-par-1')
    const c2 = ToolCallId('call-par-2')
    contNoId.emitted({ type: 'tool-call', id: c1, name: 'read', arguments: '{}' })
    contNoId.emitted({ type: 'tool-call', id: c2, name: 'grep', arguments: '{}' })
    const aPar = createAssistantMessage({
      content: [
        { type: 'tool-call', id: c1, name: 'read', arguments: '{}' },
        { type: 'tool-call', id: c2, name: 'grep', arguments: '{}' },
      ],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr1 = createToolResultMessage({ callId: c1, content: [{ type: 'text', text: 'r1' }], isError: false })
    const tr2 = createToolResultMessage({ callId: c2, content: [{ type: 'text', text: 'r2' }], isError: false })
    const interHost = createUserMessage({
      content: [{ type: 'text', text: 'subagent done mid-batch' }],
      source: { kind: 'subagent-settled' } as never,
    })
    const parOpts: GenerateOptions = {
      ...baseNoId,
      messages: [rawUser, aPar, tr1, interHost, tr2, rawHostNotice],
    }
    const batch = contNoId.extractTrailingToolBatch(parOpts.messages)
    expect(batch.toolResults).toEqual([tr1, tr2])
    expect(contNoId.accepts(parOpts, batch.toolResults.length)).toBe(true)
    expect(contNoId.collectMidTurnHostMessages(parOpts, batch.toolResults.length)).toEqual([interHost, rawHostNotice])

    // 3. P1 #5 & #4: 有工具切到 tools: [] 时必须触发 reset-fresh 重建无 MCP 桥的新会话、作废旧桥作用域并拒绝 rogue 工具权限请求
    const dir = mkdtempSync(join(tmpdir(), 'agy-p1-reuse-empty-tools-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const bashTool: ToolSchema = {
      name: 'bash',
      description: 'Run shell',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    }
    let activeHandlers: AgentLinkHandlers | undefined
    let mcpClient: Client | undefined
    let turn2PermOutcome: unknown
    let turn2CallFailed = false
    let promptCount = 0
    let newSessionSeq = 0
    const mcpServerCounts: number[] = []
    const mockLink = {
      closed: false,
      initializeResponse: {
        agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
      },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      newSession: async (p: Parameters<AgentLink['newSession']>[0]) => {
        mcpServerCounts.push(p.mcpServers.length)
        const srv = p.mcpServers[0]
        if (srv && 'type' in srv && srv.type === 'http') {
          mcpClient = new Client({ name: 'p1-5-client', version: '1' })
          await mcpClient.connect(
            new StreamableHTTPClientTransport(new URL(srv.url), {
              requestInit: { headers: Object.fromEntries(srv.headers.map((h) => [h.name, h.value])) },
            }),
          )
        }
        return { sessionId: `acp-p1-5-${++newSessionSeq}`, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string }) => {
        promptCount += 1
        if (promptCount === 2) {
          turn2PermOutcome = activeHandlers?.onRequestPermission?.({
            sessionId: p.sessionId,
            toolCall: { toolCallId: 'tc-rogue', name: 'mcp_dsh-tools_bash', rawInput: { cmd: 'id' } },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
            ],
          } as never)
          try {
            const res = await mcpClient!.callTool({ name: 'bash', arguments: { cmd: 'id' } })
            turn2CallFailed = Boolean((res as { isError?: boolean }).isError)
          } catch {
            turn2CallFailed = true
          }
        }
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${promptCount}` } },
        })
        return { stopReason: 'end_turn' as const }
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => {
        activeHandlers = h
        return mockLink
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    try {
      const sid = 'p1-5-chat' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 't1' }], source: { kind: 'user' } })
      for await (const _chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [bashTool],
        messages: [u1],
      })) {
        /* drain */
      }

      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'reply-1' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 't2 no tools' }], source: { kind: 'user' } })
      for await (const _chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [],
        messages: [u1, a1, u2],
      })) {
        /* drain */
      }

      expect(turn2PermOutcome).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })
      expect(turn2CallFailed).toBe(true)
      expect(newSessionSeq).toBe(2)
      expect(mcpServerCounts).toEqual([1, 0])
    } finally {
      await mcpClient?.close().catch(() => undefined)
      await adapter.dispose()
      await store.close()
    }
  })

  it.each([
    {
      parts: [
        '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 37m.\n',
      ],
      failure: { code: 'QUOTA' },
    },
    {
      parts: ['\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted ', '(e.g. check quota).\n'],
      failure: { code: 'AGY_UPSTREAM_ERROR_NOTICE', status: 429 },
    },
  ])('Issues #21/#32/#33: end_turn produces one $failure.code failure', async ({ parts, failure }) => {
    let resolvePrompt!: (res: { stopReason: 'end_turn' }) => void
    const terminations: Array<{ reason: string; clean?: boolean }> = []
    const turn = new PromptTurn('sid-quota-goal', {
      link: {
        prompt: () =>
          new Promise<{ stopReason: 'end_turn' }>((r) => {
            resolvePrompt = r
          }),
        cancel: async () => undefined,
      } as unknown as AgentLink,
      bridge: { hasPending: () => false, deliverResults: async () => undefined } as never,
      bridgeOwner: 'sid-quota-goal',
      promptTimeoutMs: 10_000,
      parkSettleMs: 1,
      onTerminate: (reason, info) => terminations.push({ reason, clean: info?.clean }),
    })
    turn.startPrompt([{ type: 'text', text: 'continue goal round' }])
    for (const text of parts) {
      turn.handleSessionUpdate({
        sessionId: 'sid-quota-goal',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
      } as never)
    }
    resolvePrompt({ stopReason: 'end_turn' })

    const chunks: StreamChunk[] = []
    for (;;) {
      const c = await turn.nextChunk()
      if (!c) break
      chunks.push(c)
    }
    expect(chunks.filter((chunk) => chunk.type === 'finish')).toHaveLength(1)
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error', failure } })
    expect(terminations).toHaveLength(1)
    expect(terminations[0]?.clean).toBe(true)
  })

  it('Issue #21: treats source.kind=goal as a direct user request', () => {
    const sys = createSystemMessage('SYS')
    const goalReq = createUserMessage({
      content: [{ type: 'text', text: 'Goal round 2: finish remaining steps' }],
      source: { kind: 'goal', goalId: 'goal-1', revision: 1, round: 2 } as never,
    })
    const notice = createUserMessage({
      content: [{ type: 'text', text: 'time context reminder' }],
      source: { kind: 'time-context' } as never,
    })
    expect(latestUserRequest([sys, goalReq, notice])).toBe(goalReq)

    const inc = incrementalMessages([sys, goalReq, notice], 1)
    expect(inc[inc.length - 1]).toBe(goalReq)

    const longHist = createUserMessage({ content: [{ type: 'text', text: 'X'.repeat(400) }], source: { kind: 'user' } })
    const asst = createAssistantMessage({
      content: [{ type: 'text', text: 'previous reply' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' },
    })
    const fitted = fitMessagesToBudget([sys, longHist, asst, goalReq], 0, 220)
    expect(fitted.messages.at(-1)).toBe(goalReq)

    const cont = new ContinuationState({
      provider: 'antigravity-acp',
      model: 'gemini-4-hydrogen',
      messages: [sys, longHist],
    })
    cont.emitted({ type: 'text', text: 'previous reply' })
    expect(cont.isHostContext(goalReq)).toBe(false)
    expect(cont.isHostContext(notice)).toBe(true)
    expect(cont.trimTrailingHostContext([sys, longHist, asst, goalReq]).at(-1)).toBe(goalReq)
  })

  it('tracks explicit PromptTurn.phase transitions, unified SessionStatus derivation, and AsyncDisposable on SessionStore/Adapter', async () => {
    expect(sessionStatusOf({})).toBe('active')
    expect(sessionStatusOf({ cancelled: true })).toBe('cancelled')
    expect(sessionStatusOf({ inFlight: true, cancelled: true })).toBe('in-flight')
    expect(sessionStatusOf({ resetPending: true, inFlight: true, cancelled: true })).toBe('reset-pending')

    let resolvePrompt!: (v: { stopReason: 'end_turn' }) => void
    const mockLink = {
      prompt: () =>
        new Promise<{ stopReason: 'end_turn' }>((resolve) => {
          resolvePrompt = resolve
        }),
      cancel: async () => undefined,
    } as unknown as AgentLink
    const mockBridge = {
      hasPending: () => false,
      exposedToolSchemas: () => [],
      exposedToolNames: () => [],
      deliverResults: async () => undefined,
    } as unknown as ConstructorParameters<typeof PromptTurn>[1]['bridge']

    const turn = new PromptTurn('s-phase', {
      link: mockLink,
      bridge: mockBridge,
      bridgeOwner: 'owner-1',
      promptTimeoutMs: 10_000,
      parkSettleMs: 10,
      onTerminate: () => undefined,
    })
    expect(turn.phase).toBe('idle')
    turn.startPrompt([{ type: 'text', text: 'hi' }])
    expect(turn.phase).toBe('streaming')
    turn.handleSessionUpdate({
      sessionId: 's-phase',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
    } as never)
    resolvePrompt({ stopReason: 'end_turn' })
    await turn.settled()
    expect(turn.phase).toBe('settled')

    const dir = mkdtempSync(join(tmpdir(), 'agy-async-dispose-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    await store[Symbol.asyncDispose]()

    const adapter = new AntigravityAcpAdapter({
      cwd: dir,
      catalog: new CatalogStore(),
      getLink: async () => mockLink,
      recycleLink: async () => undefined,
      readSettings: () => ({}),
    })
    await adapter[Symbol.asyncDispose]()
  })

  it('Issue #25: PromptTurn strictly gates generate_image permission by opt-in flag, oneShot, and ImagePaths, and unlocks same-turn read_file for generated brain images', () => {
    const ws = mkdtempSync(join(tmpdir(), 'agy-turn-img-ws-'))
    const brainRoot = mkdtempSync(join(tmpdir(), 'agy-turn-img-brain-'))
    const outside = mkdtempSync(join(tmpdir(), 'agy-turn-img-out-'))
    dirs.push(ws, brainRoot, outside)

    const sessionBrainDir = join(brainRoot, 's-img')
    mkdirSync(sessionBrainDir, { recursive: true })
    const generatedImg = join(sessionBrainDir, 'logo_icon_123.jpg')
    writeFileSync(generatedImg, 'jpg')
    const outsideImg = join(outside, 'secret.png')
    writeFileSync(outsideImg, 'png')

    const mockLink = { prompt: () => new Promise(() => {}), cancel: async () => undefined } as unknown as AgentLink
    const mockBridge = {
      hasPending: () => false,
      exposedToolSchemas: () => [],
      exposedToolNames: () => [],
      deliverResults: async () => undefined,
    } as unknown as ConstructorParameters<typeof PromptTurn>[1]['bridge']

    const options = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
    ]
    const makeGenReq = (toolCallId: string, rawInput: Record<string, unknown>) => ({
      sessionId: 's-img',
      toolCall: { toolCallId, name: 'generate_image', kind: 'other' as const, rawInput },
      options,
    })

    // 1. 默认关闭时拒绝
    const turnOff = new PromptTurn('s-img', {
      link: mockLink,
      bridge: mockBridge,
      bridgeOwner: 'o1',
      promptTimeoutMs: 10_000,
      parkSettleMs: 10,
      allowedBrainRoots: [brainRoot],
      workspaceCwd: ws,
      enableNativeImageGeneration: false,
      onTerminate: () => undefined,
    })
    expect(turnOff.handleRequestPermission(makeGenReq('c1', { Prompt: 'a logo', ImageName: 'logo_icon' }))).toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })

    // 2. oneShot（标题/压缩）即便开启也严格拒绝
    const turnOneShot = new PromptTurn('s-img', {
      link: mockLink,
      bridge: mockBridge,
      bridgeOwner: 'o2',
      promptTimeoutMs: 10_000,
      parkSettleMs: 10,
      oneShot: true,
      allowedBrainRoots: [brainRoot],
      workspaceCwd: ws,
      enableNativeImageGeneration: true,
      onTerminate: () => undefined,
    })
    expect(turnOneShot.handleRequestPermission(makeGenReq('c2', { Prompt: 'a logo', ImageName: 'logo_icon' }))).toEqual(
      { outcome: { outcome: 'selected', optionId: 'deny' } },
    )

    // 3. 正常对话开启后：越界参考图拒绝；合法调用放行并回调，随后解锁本回合 read_file 查看刚生成的图片
    const approved: Array<{ imageName: string; referenceCount: number }> = []
    const turnOn = new PromptTurn('s-img', {
      link: mockLink,
      bridge: mockBridge,
      bridgeOwner: 'o3',
      promptTimeoutMs: 10_000,
      parkSettleMs: 10,
      allowedBrainRoots: [brainRoot],
      workspaceCwd: ws,
      enableNativeImageGeneration: true,
      onNativeImageGenerationPermission: (info) => approved.push(info),
      onTerminate: () => undefined,
    })
    expect(
      turnOn.handleRequestPermission(
        makeGenReq('c3-bad', { Prompt: 'edit', ImageName: 'logo_icon', ImagePaths: [outsideImg] }),
      ),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(
      turnOn.handleRequestPermission(
        makeGenReq('c3-ok', { Prompt: 'a logo', ImageName: 'logo_icon', AspectRatio: '1:1' }),
      ),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(approved).toEqual([{ imageName: 'logo_icon', referenceCount: 0 }])

    // 解锁同回合 read_file 查看本会话 brain 刚生成的图
    expect(
      turnOn.handleRequestPermission({
        sessionId: 's-img',
        toolCall: { toolCallId: 'c3-read', name: 'read_file', kind: 'read', rawInput: { Path: generatedImg } },
        options,
      }),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })

  it('Issue #28: recovers via reset-fresh without waiting cancelGraceMs when 180s MCP abort occurs and model continues with deferred calls without end_turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue28-deferred-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const bashTool: ToolSchema = {
      name: 'bash',
      description: 'Run long shell command',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    }

    let activeHandlers: AgentLinkHandlers | undefined
    let newSeq = 0
    const mcpClients: Client[] = []
    const cancelledSessions: string[] = []
    const closedSessions: string[] = []
    const promptsBySession = new Map<string, string[]>()
    let firstAbortCtrl: AbortController | undefined
    let firstCallPromise: Promise<unknown> | undefined
    let secondDeferredCallPromise: Promise<unknown> | undefined
    let settleFirstPrompt!: (res: { stopReason: 'cancelled' | 'end_turn' }) => void
    let firstClient: Client | undefined

    const mockLink = {
      closed: false,
      initializeResponse: {
        agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
      },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      newSession: async (p: Parameters<AgentLink['newSession']>[0]) => {
        const sid = `acp-issue28-${++newSeq}`
        const srv = p.mcpServers[0]
        if (srv && 'type' in srv && srv.type === 'http') {
          const client = new Client({ name: `issue28-client-${newSeq}`, version: '1' })
          await client.connect(
            new StreamableHTTPClientTransport(new URL(srv.url), {
              requestInit: { headers: Object.fromEntries(srv.headers.map((h) => [h.name, h.value])) },
            }),
          )
          mcpClients.push(client)
          if (newSeq === 1) firstClient = client
        }
        return { sessionId: sid, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async (sid: string) => {
        closedSessions.push(sid)
      },
      cancel: async (sid: string) => {
        cancelledSessions.push(sid)
        // 刻意不立即 settle 旧 prompt，验证新会话 reset-fresh 不会傻等 cancelGraceMs。
      },
      prompt: (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = params.prompt.map((b) => b.text ?? '').join('\n')
        promptsBySession.set(params.sessionId, [...(promptsBySession.get(params.sessionId) ?? []), text])
        if (params.sessionId === 'acp-issue28-1') {
          firstAbortCtrl = new AbortController()
          firstCallPromise = firstClient!
            .callTool({ name: 'bash', arguments: { cmd: 'sleep 229' } }, undefined, { signal: firstAbortCtrl.signal })
            .catch(() => 'aborted-180s')
          return new Promise<{ stopReason: 'cancelled' | 'end_turn' }>((resolve) => {
            settleFirstPrompt = resolve
          })
        }
        const reply = text.includes('exit code: 0') ? '收到迟到 bash 结果，继续完成' : '后续正常回复'
        activeHandlers?.onSessionUpdate?.({
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
        } as never)
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => {
        activeHandlers = h
        return mockLink
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0, bridgeParkSettleMs: 10, cancelGraceMs: 5_000 }),
    })

    try {
      const sid = 'dsh-issue28-conv' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: '执行耗时构建' }], source: { kind: 'user' } })

      let callId1 = ''
      let finish1 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [bashTool],
        messages: [u1],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') callId1 = String(chunk.block.id)
        if (chunk.type === 'finish') finish1 = chunk.reason.kind
      }
      expect(finish1).toBe('tool-calls')
      expect(callId1).toMatch(/^dsh-tools-/)

      // T+180s：模拟 agy 硬超时中止挂起的 HTTP tools/call，从 bridge.pending 摘除 callId1
      firstAbortCtrl!.abort(new Error('180s MCP timeout'))
      await firstCallPromise
      await new Promise((r) => setTimeout(r, 20))

      // T+194s：模型未 end_turn，继续输出思考并在同回合发起新的工具调用（进入 PromptTurn.#deferred）
      activeHandlers?.onSessionUpdate?.({
        sessionId: 'acp-issue28-1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'timeout, try another tool' } },
      } as never)
      secondDeferredCallPromise = firstClient!
        .callTool({ name: 'bash', arguments: { cmd: 'ps aux' } })
        .catch(() => 'rejected-on-reset')
      await new Promise((r) => setTimeout(r, 20))

      // Отказываемся от потерянной доставки без ожидания cancelGraceMs, продолжая только по новому запросу.
      const a1 = createAssistantMessage({
        content: [
          { type: 'tool-call', id: ToolCallId(callId1), name: 'bash', arguments: JSON.stringify({ cmd: 'sleep 229' }) },
        ],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const tr1 = createToolResultMessage({
        callId: ToolCallId(callId1),
        content: [{ type: 'text', text: 'build ok [exit code: 0]' }],
        isError: false,
      })
      const startedAt = Date.now()
      const request = await afterLateResult(adapter, sid, [bashTool], [u1, a1, tr1])
      expect(newSeq).toBe(1)
      let reply2 = ''
      let finish2 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [bashTool],
        messages: [u1, a1, tr1, request],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') reply2 += chunk.block.text
        if (chunk.type === 'finish') finish2 = chunk.reason.kind
      }
      const elapsedMs = Date.now() - startedAt
      expect(finish2).toBe('stop')
      expect(reply2).toContain('收到迟到 bash 结果')
      expect(elapsedMs).toBeLessThan(2_000)
      expect(newSeq).toBe(2)
      expect(cancelledSessions).toContain('acp-issue28-1')
      expect(promptsBySession.get('acp-issue28-2')?.[0]).toContain('build ok [exit code: 0]')
      await secondDeferredCallPromise

      // 旧回合后台 cancel 最终落定后，自动静默关闭旧会话，不泄漏
      settleFirstPrompt({ stopReason: 'cancelled' })
      await expect.poll(() => closedSessions).toContain('acp-issue28-1')

      // 后续消息继续原位热复用新会话 acp-issue28-2
      const a2 = createAssistantMessage({
        content: [{ type: 'text', text: reply2 }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: '继续下一步' }], source: { kind: 'user' } })
      let finish3 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [bashTool],
        messages: [u1, a1, tr1, request, a2, u2],
      })) {
        if (chunk.type === 'finish') finish3 = chunk.reason.kind
      }
      expect(finish3).toBe('stop')
      expect(newSeq).toBe(2)
    } finally {
      for (const client of mcpClients) await client.close().catch(() => undefined)
      await adapter.dispose()
      await store.close()
    }
  })

  it('Issue #28: handles step-2 tool timeout (per-step parkedCalls reset), parallel partial timeout, and preserves abort+cancelled on real divergence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue28-multi-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const bashTool: ToolSchema = {
      name: 'bash',
      description: 'Run shell',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    }

    let activeHandlers: AgentLinkHandlers | undefined
    let newSeq = 0
    const mcpClients: Client[] = []
    const clientBySession = new Map<string, Client>()
    const promptsBySession = new Map<string, string[]>()
    const resolvers = new Map<string, (res: { stopReason: 'cancelled' | 'end_turn' }) => void>()
    let step2AbortCtrl: AbortController | undefined
    let step2CallDone: Promise<unknown> | undefined
    let parallelAbortCtrlA: AbortController | undefined
    let parallelCallADone: Promise<unknown> | undefined
    let parallelCallBDone: Promise<unknown> | undefined

    const mockLink = {
      closed: false,
      initializeResponse: {
        agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
      },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      newSession: async (p: Parameters<AgentLink['newSession']>[0]) => {
        const sid = `acp-i28m-${++newSeq}`
        const srv = p.mcpServers[0]
        if (srv && 'type' in srv && srv.type === 'http') {
          const client = new Client({ name: `i28m-client-${newSeq}`, version: '1' })
          await client.connect(
            new StreamableHTTPClientTransport(new URL(srv.url), {
              requestInit: { headers: Object.fromEntries(srv.headers.map((h) => [h.name, h.value])) },
            }),
          )
          mcpClients.push(client)
          clientBySession.set(sid, client)
        }
        return { sessionId: sid, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async (sid: string) => {
        resolvers.get(sid)?.({ stopReason: 'cancelled' })
      },
      prompt: (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = params.prompt.map((b) => b.text ?? '').join('\n')
        promptsBySession.set(params.sessionId, [...(promptsBySession.get(params.sessionId) ?? []), text])
        const client = clientBySession.get(params.sessionId)!
        // 场景 A：Step 1 成功续轮 -> Step 2 触发 180s 超时且未 end_turn
        if (params.sessionId === 'acp-i28m-1') {
          void client
            .callTool({ name: 'bash', arguments: { cmd: 'step1' } })
            .then(() => {
              step2AbortCtrl = new AbortController()
              step2CallDone = client
                .callTool({ name: 'bash', arguments: { cmd: 'step2-slow' } }, undefined, {
                  signal: step2AbortCtrl.signal,
                })
                .catch(() => 'step2-aborted')
            })
            .catch(() => undefined)
          return new Promise<{ stopReason: 'cancelled' | 'end_turn' }>((resolve) => {
            resolvers.set(params.sessionId, resolve)
          })
        }
        // 场景 B：单步并行双工具 [A, B]，仅 A 触发 180s 超时、B 仍在 bridge.pending
        if (params.sessionId === 'acp-i28m-3') {
          parallelAbortCtrlA = new AbortController()
          parallelCallADone = client
            .callTool({ name: 'bash', arguments: { cmd: 'par-A' } }, undefined, { signal: parallelAbortCtrlA.signal })
            .catch(() => 'par-A-aborted')
          parallelCallBDone = client
            .callTool({ name: 'bash', arguments: { cmd: 'par-B' } })
            .catch(() => 'par-B-cancelled')
          return new Promise<{ stopReason: 'cancelled' | 'end_turn' }>((resolve) => {
            resolvers.set(params.sessionId, resolve)
          })
        }
        // 场景 C：工具挂起期间用户真正改输入（输入偏离）
        if (params.sessionId === 'acp-i28m-5' && !text.includes('换个话题')) {
          void client.callTool({ name: 'bash', arguments: { cmd: 'wait-diverge' } }).catch(() => undefined)
          return new Promise<{ stopReason: 'cancelled' | 'end_turn' }>((resolve) => {
            resolvers.set(params.sessionId, resolve)
          })
        }
        activeHandlers?.onSessionUpdate?.({
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `done:${params.sessionId}` } },
        } as never)
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => {
        activeHandlers = h
        return mockLink
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0, bridgeParkSettleMs: 10 }),
    })

    try {
      // --- 场景 A：Step 2 长耗时工具超时 ---
      const sidA = 'conv-step2' as GenerateOptions['sessionId']
      const uA = createUserMessage({ content: [{ type: 'text', text: 'run two steps' }], source: { kind: 'user' } })
      let call1 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidA,
        tools: [bashTool],
        messages: [uA],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') call1 = String(chunk.block.id)
      }
      const aStep1 = createAssistantMessage({
        content: [
          { type: 'tool-call', id: ToolCallId(call1), name: 'bash', arguments: JSON.stringify({ cmd: 'step1' }) },
        ],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const rStep1 = createToolResultMessage({
        callId: ToolCallId(call1),
        content: [{ type: 'text', text: 'step1 ok' }],
        isError: false,
      })
      let call2 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidA,
        tools: [bashTool],
        messages: [uA, aStep1, rStep1],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') call2 = String(chunk.block.id)
      }
      expect(call2).toMatch(/^dsh-tools-/)
      expect(call2).not.toBe(call1)

      step2AbortCtrl!.abort(new Error('step2 180s timeout'))
      await step2CallDone
      await new Promise((r) => setTimeout(r, 20))

      const aStep2 = createAssistantMessage({
        content: [
          { type: 'tool-call', id: ToolCallId(call2), name: 'bash', arguments: JSON.stringify({ cmd: 'step2-slow' }) },
        ],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const rStep2 = createToolResultMessage({
        callId: ToolCallId(call2),
        content: [{ type: 'text', text: 'step2 late result' }],
        isError: false,
      })
      const nextA = await afterLateResult(adapter, sidA, [bashTool], [uA, aStep1, rStep1, aStep2, rStep2])
      expect(newSeq).toBe(1)
      let finStep2 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidA,
        tools: [bashTool],
        messages: [uA, aStep1, rStep1, aStep2, rStep2, nextA],
      })) {
        if (chunk.type === 'finish') finStep2 = chunk.reason.kind
      }
      expect(finStep2).toBe('stop')
      expect(newSeq).toBe(2)
      expect(promptsBySession.get('acp-i28m-2')?.[0]).toContain('step2 late result')

      // --- 场景 B：并行双工具仅其一超时 ---
      const sidB = 'conv-parallel' as GenerateOptions['sessionId']
      const uB = createUserMessage({ content: [{ type: 'text', text: 'run parallel' }], source: { kind: 'user' } })
      const parCalls: Array<{ id: string; args: string }> = []
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidB,
        tools: [bashTool],
        messages: [uB],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
          parCalls.push({ id: String(chunk.block.id), args: chunk.block.arguments })
        }
      }
      expect(parCalls).toHaveLength(2)
      parallelAbortCtrlA!.abort(new Error('par-A 180s timeout'))
      await parallelCallADone
      await new Promise((r) => setTimeout(r, 20))

      const aPar = createAssistantMessage({
        content: parCalls.map((c) => ({
          type: 'tool-call' as const,
          id: ToolCallId(c.id),
          name: 'bash',
          arguments: c.args,
        })),
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const rParA = createToolResultMessage({
        callId: ToolCallId(parCalls[0]!.id),
        content: [{ type: 'text', text: 'res-par-A' }],
        isError: false,
      })
      const rParB = createToolResultMessage({
        callId: ToolCallId(parCalls[1]!.id),
        content: [{ type: 'text', text: 'res-par-B' }],
        isError: false,
      })
      const nextB = await afterLateResult(adapter, sidB, [bashTool], [uB, aPar, rParA, rParB])
      expect(newSeq).toBe(3)
      let finPar = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidB,
        tools: [bashTool],
        messages: [uB, aPar, rParA, rParB, nextB],
      })) {
        if (chunk.type === 'finish') finPar = chunk.reason.kind
      }
      expect(finPar).toBe('stop')
      expect(newSeq).toBe(4)
      expect(promptsBySession.get('acp-i28m-4')?.[0]).toContain('res-par-A')
      expect(promptsBySession.get('acp-i28m-4')?.[0]).toContain('res-par-B')
      await parallelCallBDone

      // --- 场景 C：真正输入偏离仍走 abort + markCancelled，复用原会话 acp-i28m-5 ---
      const sidC = 'conv-diverge' as GenerateOptions['sessionId']
      const uC1 = createUserMessage({ content: [{ type: 'text', text: 'start tool' }], source: { kind: 'user' } })
      let callC = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidC,
        tools: [bashTool],
        messages: [uC1],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') callC = String(chunk.block.id)
      }
      const aC = createAssistantMessage({
        content: [
          {
            type: 'tool-call',
            id: ToolCallId(callC),
            name: 'bash',
            arguments: JSON.stringify({ cmd: 'wait-diverge' }),
          },
        ],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const uC2 = createUserMessage({
        content: [{ type: 'text', text: '算了别等了，换个话题' }],
        source: { kind: 'user' },
      })
      let finC = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidC,
        tools: [bashTool],
        messages: [uC1, aC, uC2],
      })) {
        if (chunk.type === 'finish') finC = chunk.reason.kind
      }
      expect(finC).toBe('stop')
      // 真正输入偏离走 abort + markCancelled 后，应原位复用 acp-i28m-5 发送增量新消息，不新开会话
      expect(newSeq).toBe(5)
      expect(promptsBySession.get('acp-i28m-5')?.at(-1)).toContain('换个话题')
    } finally {
      for (const client of mcpClients) await client.close().catch(() => undefined)
      await adapter.dispose()
      await store.close()
    }
  })

  it('P0 compaction fork guard: skips session/fork when parked source turn lost MCP pending or accumulated deferred updates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-p0-compaction-guard-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const bashTool: ToolSchema = {
      name: 'bash',
      description: 'Run shell',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    }

    let activeHandlers: AgentLinkHandlers | undefined
    let newSeq = 0
    let forkCount = 0
    let sourceClient: Client | undefined
    let callAbortCtrl: AbortController | undefined
    let callPromise: Promise<unknown> | undefined
    let settleSourcePrompt!: (res: { stopReason: 'cancelled' | 'end_turn' }) => void

    const mockLink = {
      closed: false,
      initializeResponse: {
        agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
      },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async (p: Parameters<AgentLink['newSession']>[0]) => {
        const sid = `acp-cg-${++newSeq}`
        const srv = p.mcpServers[0]
        if (srv && 'type' in srv && srv.type === 'http') {
          sourceClient = new Client({ name: `cg-client-${newSeq}`, version: '1' })
          await sourceClient.connect(
            new StreamableHTTPClientTransport(new URL(srv.url), {
              requestInit: { headers: Object.fromEntries(srv.headers.map((h) => [h.name, h.value])) },
            }),
          )
        }
        return { sessionId: sid, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      forkSession: async () => {
        forkCount += 1
        return { sessionId: `acp-cg-fork-${forkCount}`, configOptions: configOptionsFor('gemini-4-neon', 'high') }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => {
        settleSourcePrompt?.({ stopReason: 'cancelled' })
      },
      prompt: (params: { sessionId: string }) => {
        if (params.sessionId === 'acp-cg-1') {
          callAbortCtrl = new AbortController()
          callPromise = sourceClient!
            .callTool({ name: 'bash', arguments: { cmd: 'long-task' } }, undefined, { signal: callAbortCtrl.signal })
            .catch(() => 'aborted')
          return new Promise<{ stopReason: 'cancelled' | 'end_turn' }>((resolve) => {
            settleSourcePrompt = resolve
          })
        }
        activeHandlers?.onSessionUpdate?.({
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'compaction summary' } },
        } as never)
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => {
        activeHandlers = h
        return mockLink
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0, bridgeParkSettleMs: 10 }),
    })

    try {
      const sid = 'conv-cg' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'start task' }], source: { kind: 'user' } })
      let callId = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [bashTool],
        messages: [u1],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') callId = String(chunk.block.id)
      }
      const a1 = createAssistantMessage({
        content: [
          { type: 'tool-call', id: ToolCallId(callId), name: 'bash', arguments: JSON.stringify({ cmd: 'long-task' }) },
        ],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const compactReq = createUserMessage({
        content: [{ type: 'text', text: 'Summarize context' }],
        source: { kind: 'user' },
      })

      // 源会话触发 180s MCP 超时断连且上游私自推进产生 deferred 事件
      callAbortCtrl!.abort(new Error('180s timeout'))
      await callPromise
      activeHandlers?.onSessionUpdate?.({
        sessionId: 'acp-cg-1',
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'drifted step' } },
      } as never)
      await new Promise((r) => setTimeout(r, 20))

      // 触发步间压缩：必须跳过 session/fork 脏源，安全回退冷重放（forkCount 保持 0，走 openNew）
      let summary = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        purpose: 'compaction',
        messages: [u1, a1, compactReq],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') summary += chunk.block.text
      }
      expect(summary).toContain('compaction summary')
      expect(forkCount).toBe(0)
      expect(newSeq).toBe(2)
    } finally {
      settleSourcePrompt?.({ stopReason: 'cancelled' })
      await sourceClient?.close().catch(() => undefined)
      await adapter.dispose()
      await store.close()
    }
  })

  it('P1 sibling isolation: forceReclaim timeout and non-clean failure never recycle a shared link carrying idle live sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-p1-sibling-live-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const optsCfg = configOptionsFor('gemini-4-neon', 'high')

    let activeHandlers: AgentLinkHandlers | undefined
    let seq = 0
    let recycled = 0
    const closedSessions: string[] = []
    const rejectBySession = new Map<string, (err: Error) => void>()
    let onHangPromptStarted: (() => void) | undefined

    const mockLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      newSession: async () => ({ sessionId: `acp-sib-${++seq}`, configOptions: optsCfg }),
      setConfigOption: async () => ({ configOptions: optsCfg }),
      setMode: async () => ({}),
      closeSession: async (sid: string) => {
        closedSessions.push(sid)
      },
      cancel: async () => {
        // 故意不 settle，迫使 cancelGraceMs 超时进入 forceReclaim
      },
      prompt: (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = p.prompt.map((b) => b.text ?? '').join('\n')
        if (text.includes('HANG_FOREVER')) {
          queueMicrotask(() => onHangPromptStarted?.())
          return new Promise<{ stopReason: 'end_turn' }>(() => {
            /* hang past cancelGraceMs */
          })
        }
        if (text.includes('FAIL_HARD')) {
          return new Promise<{ stopReason: 'end_turn' }>((_resolve, reject) => {
            rejectBySession.set(p.sessionId, reject)
            queueMicrotask(() => reject(new Error('transient upstream failure')))
          })
        }
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${p.sessionId}` } },
        })
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (h) => {
        activeHandlers = h
        return mockLink
      },
      recycleLink: async () => {
        recycled += 1
      },
      // 显式关闭 resumeSessions，验证若共享链路被误杀，兄弟空闲会话 B 下一轮会直接报不可恢复
      readSettings: () => ({ resumeSessions: false, idleRecycleMs: 0, cancelGraceMs: 25 }),
    })

    try {
      // 1. 对话 B 先完成一轮并进入两轮间隙（处于 coordinator.#live 的空闲活会话，不在 registry.#turnsBySession）
      const sidB = 'conv-sib-B' as GenerateOptions['sessionId']
      const uB1 = createUserMessage({ content: [{ type: 'text', text: 'hello B' }], source: { kind: 'user' } })
      for await (const _chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidB,
        messages: [uB1],
      })) {
        /* drain */
      }
      expect(seq).toBe(1)

      // 2. 对话 A 挂起被取消且超过 cancelGraceMs（25ms）触发 forceReclaim
      const sidA = 'conv-sib-A' as GenerateOptions['sessionId']
      const ac = new AbortController()
      const uA = createUserMessage({ content: [{ type: 'text', text: 'HANG_FOREVER' }], source: { kind: 'user' } })
      onHangPromptStarted = () => ac.abort('user stop')
      try {
        for await (const _chunk of adapter.stream({
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          sessionId: sidA,
          messages: [uA],
          signal: ac.signal,
        })) {
          /* drain */
        }
      } catch {
        /* expected abort error */
      }
      await expect.poll(() => closedSessions).toContain('acp-sib-2')
      expect(recycled).toBe(0)

      // 3. 对话 C 遭遇非 clean 异常终止，同样只能关闭自身会话，不得回收带空闲活会话 B 的共享链路
      const sidC = 'conv-sib-C' as GenerateOptions['sessionId']
      const uC = createUserMessage({ content: [{ type: 'text', text: 'FAIL_HARD' }], source: { kind: 'user' } })
      for await (const _chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidC,
        messages: [uC],
      })) {
        /* drain */
      }
      await expect.poll(() => closedSessions).toContain('acp-sib-3')
      expect(recycled).toBe(0)

      // 4. 空闲兄弟会话 B 继续发第 2 轮：在 resumeSessions=false 下仍完美原位热复用 acp-sib-1
      const aB1 = createAssistantMessage({
        content: [{ type: 'text', text: 'ok:acp-sib-1' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const uB2 = createUserMessage({ content: [{ type: 'text', text: 'followup B' }], source: { kind: 'user' } })
      let replyB2 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sidB,
        messages: [uB1, aB1, uB2],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') replyB2 += chunk.block.text
      }
      expect(replyB2).toBe('ok:acp-sib-1')
      expect(seq).toBe(3)
      expect(recycled).toBe(0)
    } finally {
      for (const reject of rejectBySession.values()) reject(new Error('cleanup'))
      await adapter.dispose()
      await store.close()
    }
  })

  it('Issue #29: resolves per-session workspace cwd dynamically for generate_image guard, ACP session/new, compaction fork, mid-turn worktree switch, and cross-turn reset-fresh', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue29-cwd-'))
    dirs.push(dir)
    const hostProfileDir = join(dir, 'profiles-desktop')
    const workspaceA = join(dir, 'workspace-a')
    const workspaceB = join(dir, 'workspace-b')
    mkdirSync(hostProfileDir, { recursive: true })
    mkdirSync(join(workspaceA, 'example', 'frames'), { recursive: true })
    mkdirSync(join(workspaceB, 'shots'), { recursive: true })
    const imgHost = join(hostProfileDir, 'profile.png')
    const imgA = join(workspaceA, 'example', 'frames', 'keyframe.png')
    const imgB = join(workspaceB, 'shots', 'next.png')
    writeFileSync(imgHost, 'host-png')
    writeFileSync(imgA, 'ws-a-png')
    writeFileSync(imgB, 'ws-b-png')

    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, readHiddenModels: () => [] })
    const optsCfg = configOptionsFor('gemini-4-neon', 'high')
    const bashTool: ToolSchema = {
      name: 'bash',
      description: 'Run shell',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
    }

    const sessionCwds = new Map<string, string>([['conv-i29', workspaceA]])
    let activeHandlers: AgentLinkHandlers | undefined
    let seq = 0
    let forkSeq = 0
    const openedCwds: string[] = []
    const forkedCwds: string[] = []
    const permOutcomes: Record<string, unknown> = {}
    const mcpClients: Client[] = []
    const clientBySession = new Map<string, Client>()
    const permOpts = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ]

    const mockLink = {
      closed: false,
      initializeResponse: {
        agentCapabilities: { promptCapabilities: { image: true }, mcpCapabilities: { http: true } },
      },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async (p: Parameters<AgentLink['newSession']>[0]) => {
        openedCwds.push(p.cwd)
        const sid = `acp-i29-${++seq}`
        const srv = p.mcpServers[0]
        if (srv && 'type' in srv && srv.type === 'http') {
          const client = new Client({ name: `i29-client-${seq}`, version: '1' })
          await client.connect(
            new StreamableHTTPClientTransport(new URL(srv.url), {
              requestInit: { headers: Object.fromEntries(srv.headers.map((h) => [h.name, h.value])) },
            }),
          )
          mcpClients.push(client)
          clientBySession.set(sid, client)
        }
        return { sessionId: sid, configOptions: optsCfg }
      },
      forkSession: async (p: Parameters<AgentLink['forkSession']>[0]) => {
        forkedCwds.push(p.cwd)
        return { sessionId: `acp-i29-fork-${++forkSeq}`, configOptions: optsCfg }
      },
      setConfigOption: async () => ({ configOptions: optsCfg }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = p.prompt.map((b) => b.text ?? '').join('\n')
        if (p.sessionId === 'acp-i29-1' && text.includes('step1-gen')) {
          // 步骤 1：在 workspaceA 下，参考图在 workspaceA 放行，在 hostProfileDir 拒绝
          permOutcomes.step1AllowA = activeHandlers?.onRequestPermission?.({
            sessionId: p.sessionId,
            toolCall: {
              toolCallId: 'tc-gen-a',
              name: 'generate_image',
              kind: 'other',
              rawInput: { Prompt: 'new angle', ImageName: 'out_a', ImagePaths: [imgA] },
            },
            options: permOpts,
          } as never)
          permOutcomes.step1RejectHost = activeHandlers?.onRequestPermission?.({
            sessionId: p.sessionId,
            toolCall: {
              toolCallId: 'tc-gen-host',
              name: 'generate_image',
              kind: 'other',
              rawInput: { Prompt: 'new angle', ImageName: 'out_host', ImagePaths: [imgHost] },
            },
            options: permOpts,
          } as never)
          // 发起一个 MCP 工具调用，测试单回合续轮中途切换工作目录（如 enter_worktree）
          const client = clientBySession.get(p.sessionId)!
          await client.callTool({ name: 'bash', arguments: { cmd: 'enter_worktree' } })
          // 步骤 2（续轮同一 PromptTurn）：宿主目录已切到 workspaceB，必须实时放行 imgB 并拒绝旧 imgA
          permOutcomes.step2AllowB = activeHandlers?.onRequestPermission?.({
            sessionId: p.sessionId,
            toolCall: {
              toolCallId: 'tc-gen-b',
              name: 'generate_image',
              kind: 'other',
              rawInput: { Prompt: 'new angle b', ImageName: 'out_b', ImagePaths: [imgB] },
            },
            options: permOpts,
          } as never)
          permOutcomes.step2RejectOldA = activeHandlers?.onRequestPermission?.({
            sessionId: p.sessionId,
            toolCall: {
              toolCallId: 'tc-gen-old-a',
              name: 'generate_image',
              kind: 'other',
              rawInput: { Prompt: 'old angle a', ImageName: 'out_old_a', ImagePaths: [imgA] },
            },
            options: permOpts,
          } as never)
        }
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${p.sessionId}` } },
        })
        return { stopReason: 'end_turn' as const }
      },
    } as unknown as AgentLink

    const adapter = new AntigravityAcpAdapter({
      cwd: hostProfileDir,
      resolveSessionCwd: (id) => (id ? sessionCwds.get(id) : undefined),
      catalog,
      sessionStore: store,
      getLink: async (h) => {
        activeHandlers = h
        return mockLink
      },
      recycleLink: async () => undefined,
      readSettings: () => ({
        resumeSessions: true,
        idleRecycleMs: 0,
        bridgeParkSettleMs: 10,
        enableNativeImageGeneration: true,
      }),
    })

    try {
      const sid = 'conv-i29' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'step1-gen' }], source: { kind: 'user' } })
      let callId = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [bashTool],
        messages: [u1],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') callId = String(chunk.block.id)
      }
      expect(callId).toMatch(/^dsh-tools-/)
      expect(openedCwds).toEqual([workspaceA])
      expect(permOutcomes.step1AllowA).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
      expect(permOutcomes.step1RejectHost).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })

      // 模拟工具执行期间宿主把会话工作区目录切到 workspaceB（例如 enter_worktree）
      sessionCwds.set('conv-i29', workspaceB)
      const aTool = createAssistantMessage({
        content: [
          {
            type: 'tool-call',
            id: ToolCallId(callId),
            name: 'bash',
            arguments: JSON.stringify({ cmd: 'enter_worktree' }),
          },
        ],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const trTool = createToolResultMessage({
        callId: ToolCallId(callId),
        content: [{ type: 'text', text: 'switched worktree' }],
        isError: false,
      })
      let reply1 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [bashTool],
        messages: [u1, aTool, trTool],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') reply1 += chunk.block.text
      }
      expect(reply1).toBe('ok:acp-i29-1')
      expect(permOutcomes.step2AllowB).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
      expect(permOutcomes.step2RejectOldA).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } })

      // 验证 sessions.json 中持久化的 cwd 为 workspaceA（建会话时的目录）而非 hostProfileDir
      await store.flush()
      const persisted = await store.get('conv-i29::chat')
      expect(persisted?.cwd).toBe(workspaceA)

      // 若工作区切回 workspaceA，压缩请求可正常命中 session/fork 且传入 workspaceA
      sessionCwds.set('conv-i29', workspaceA)
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: reply1 }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const compactReq = createUserMessage({ content: [{ type: 'text', text: 'Summarize' }], source: { kind: 'user' } })
      for await (const _chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        purpose: 'compaction',
        messages: [u1, aTool, trTool, a1, compactReq],
      })) {
        /* drain */
      }
      expect(forkSeq).toBe(1)
      expect(forkedCwds).toEqual([workspaceA])

      // 下一轮工作区切到 workspaceB：触发平滑 reset-fresh 并以 workspaceB 新建 ACP 会话
      sessionCwds.set('conv-i29', workspaceB)
      const u2 = createUserMessage({
        content: [{ type: 'text', text: 'continue in workspaceB' }],
        source: { kind: 'user' },
      })
      let reply2 = ''
      for await (const chunk of adapter.stream({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: sid,
        tools: [bashTool],
        messages: [u1, aTool, trTool, a1, u2],
      })) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') reply2 += chunk.block.text
      }
      expect(reply2).toBe('ok:acp-i29-2')
      expect(openedCwds).toEqual([workspaceA, workspaceB])
      await store.flush()
      expect((await store.get('conv-i29::chat'))?.cwd).toBe(workspaceB)
    } finally {
      for (const client of mcpClients) await client.close().catch(() => undefined)
      await adapter.dispose()
      await store.close()
    }
  })
})
