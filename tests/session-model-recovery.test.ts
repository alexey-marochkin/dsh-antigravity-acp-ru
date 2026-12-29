/**
 * 模型目录缓存、热切换、目录收缩自愈与污染链路退位回归测试。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  createAssistantMessage,
  createUserMessage,
  LlmError,
  ReasoningEffortId,
  resolveRetryPolicy,
} from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it } from 'vitest'
import type { ResolvedAccount } from '../src/accounts/types.js'
import { AGY_ABORTED_CODE } from '../src/core/abort.js'
import type { AgentLink, AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { AGY_LINK_ERROR, AgentLinkError } from '../src/protocol/agent-link.js'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import { AGY_ADAPTER_ERROR, AntigravityAcpAdapter } from '../src/session/adapter.js'
import {
  AGY_ACP_ARGON_MAX_CONTEXT_WINDOW,
  AGY_ACP_CLAUDE_MAX_CONTEXT_WINDOW,
  AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW,
  CatalogStore,
  effectiveMaxContextWindowFor,
} from '../src/session/catalog-store.js'
import { DEFAULT_SESSION_OPEN_TIMEOUT_MS } from '../src/session/session-lifecycle.js'
import {
  outputHash,
  prefixHash,
  ROUTE_FINGERPRINT_VERSION,
  reusableSessionKey,
  routeFingerprint,
} from '../src/session/session-reuse.js'
import { createFileSessionStore } from '../src/session/session-store.js'
import { AGY_TURN_ERROR } from '../src/session/turn-runner.js'
import { configOptionsFor, type GenerateOptions } from './helpers/session-fixtures.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session catalog, model routing & poisoned-link recovery', () => {
  it('CatalogStore isolates thought_level per model, uses CLI tiers without guessing defaults and ignores non-authoritative currentValue', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-'))
    dirs.push(cacheDir)

    const store = new CatalogStore({
      cacheDir,
      loadCliModels: async () => [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', tiers: ['low', 'medium', 'high'] },
        { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', tiers: [] },
      ],
    })
    await store.refreshCliModels(true)

    // 聊天会话在 Hydrogen 上选了 xhigh
    store.observeConfigOptions(
      configOptionsFor('gemini-4-hydrogen', 'xhigh', [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ]),
      { authoritative: true },
    )

    // Hydrogen 拿到 xhigh 且 defaultEffort=xhigh
    const hydrogen = await store.resolveModel('antigravity-acp', 'gemini-4-hydrogen')
    expect(hydrogen.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(hydrogen.reasoning?.defaultEffort?.toString()).toBe('xhigh')

    // Claude Sonnet 5.5 绝不能被 Hydrogen 的 xhigh 污染！
    const claude = await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')
    expect(claude.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'medium', 'high'])
    expect(claude.reasoning?.defaultEffort).toBeUndefined()

    // 无档位模型 Orchestrator 必须省略 reasoning
    const orchestrator = await store.resolveModel('antigravity-acp', 'gemini-pro-orchestrator')
    expect(orchestrator.reasoning).toBeUndefined()

    // 后台标题请求在 Hydrogen 上用了 low（authoritative: false）：绝不能覆盖 Hydrogen 的 xhigh
    store.observeConfigOptions(
      configOptionsFor('gemini-4-hydrogen', 'low', [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ]),
      { authoritative: false },
    )
    expect(
      (await store.resolveModel('antigravity-acp', 'gemini-4-hydrogen')).reasoning?.defaultEffort?.toString(),
    ).toBe('xhigh')

    // 从磁盘重新加载缓存后，分模型 thought_level 同样恢复
    await store.flush()
    const reloaded = new CatalogStore({ cacheDir })
    expect(
      (await reloaded.resolveModel('antigravity-acp', 'gemini-4-hydrogen')).reasoning?.defaultEffort?.toString(),
    ).toBe('xhigh')
  })

  it('CatalogStore coalesces concurrent first-time model resolutions into a single agy models run', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-'))
    dirs.push(cacheDir)

    const makeGate = () => {
      let resolve!: () => void
      const promise = new Promise<void>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }

    let runs = 0
    let entered = makeGate()
    let gate: ReturnType<typeof makeGate> | undefined = makeGate()
    const store = new CatalogStore({
      cacheDir,
      loadCliModels: async () => {
        runs += 1
        entered.resolve()
        if (gate) await gate.promise
        return [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', tiers: ['low', 'medium', 'high'] },
        ]
      },
    })

    // DSH 的 buildModelCatalog 会对目录里每个模型并发 resolveModel
    const pending = Array.from({ length: 32 }, () => store.resolveModel('antigravity-acp', 'gemini-4-neon'))
    await entered.promise
    expect(runs).toBe(1)
    gate.resolve()
    await Promise.all(pending)
    expect(runs).toBe(1)
    expect((await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).reasoning?.efforts.length).toBe(3)
    expect(runs).toBe(1)

    // 并发 force 刷新同样只跑一次；完成后可再次刷新
    entered = makeGate()
    gate = makeGate()
    const forced = Promise.all([store.refreshCliModels(true), store.refreshCliModels(true)])
    await entered.promise
    expect(runs).toBe(2)
    gate.resolve()
    await forced
    expect(runs).toBe(2)

    entered = makeGate()
    gate = undefined
    await store.refreshCliModels(true)
    expect(runs).toBe(3)
  })

  it('CatalogStore clears in-flight refresh on failure and discards stale results across clearCliModels()', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-race-'))
    dirs.push(cacheDir)

    type CliRow = { id: string; name: string; tiers: string[] }
    const makeGate = () => {
      let resolve!: () => void
      const promise = new Promise<void>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }
    const makeDeferred = <T>() => {
      let resolve!: (value: T) => void
      let reject!: (reason?: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    let runs = 0
    let changedCount = 0
    const gates = [makeDeferred<CliRow[]>(), makeDeferred<CliRow[]>(), makeDeferred<CliRow[]>()]
    const entered = [makeGate(), makeGate(), makeGate()]

    const store = new CatalogStore({
      cacheDir,
      onCatalogChanged: () => {
        changedCount += 1
      },
      loadCliModels: async () => {
        const idx = runs
        runs += 1
        entered[idx]!.resolve()
        return await gates[idx]!.promise
      },
    })

    // 1. 首次并发刷新失败后应清空在途状态，不阻断后续重试
    const failedBatch = Promise.all([
      store.resolveModel('antigravity-acp', 'model-a'),
      store.resolveModel('antigravity-acp', 'model-a'),
    ])
    await entered[0]!.promise
    expect(runs).toBe(1)
    gates[0]!.reject(new Error('agy cli unavailable'))
    await failedBatch
    expect(runs).toBe(1)
    expect(changedCount).toBe(0)

    // 2. 在途刷新期间切账号/改路径触发 clearCliModels()：应立即允许新一轮加载，
    //    旧结果晚到时必须丢弃，且不得清掉新刷新的在途句柄
    const staleRun = store.resolveModel('antigravity-acp', 'model-a')
    await entered[1]!.promise
    expect(runs).toBe(2)

    store.clearCliModels()

    const freshRun1 = store.resolveModel('antigravity-acp', 'model-b')
    await entered[2]!.promise
    expect(runs).toBe(3)

    // 旧刷新先返回：应被世代守卫丢弃，不写状态、不触发 onCatalogChanged
    gates[1]!.resolve([{ id: 'model-a', name: 'Stale A', tiers: ['low', 'medium', 'high', 'xhigh'] }])
    await staleRun
    expect(changedCount).toBe(0)

    // 旧刷新退出后，新刷新仍处于单飞状态，后续并发调用应复用第 3 次而非拉起第 4 次
    const freshRun2 = store.resolveModel('antigravity-acp', 'model-b')
    gates[2]!.resolve([{ id: 'model-b', name: 'Fresh B', tiers: ['low', 'high'] }])
    const [resolved1, resolved2] = await Promise.all([freshRun1, freshRun2])
    expect(runs).toBe(3)
    expect(changedCount).toBe(1)
    expect(resolved1.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'high'])
    expect(resolved2.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'high'])
    expect((await store.listAllModels('antigravity-acp')).map((m) => m.id)).toEqual(['model-b'])
  })

  it('CatalogStore returns model-family fallback contextWindow before observation without polluting cache, caps reported window per family, and preserves raw observed values on disk', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-ctx-'))
    dirs.push(cacheDir)

    expect(effectiveMaxContextWindowFor('gemini-4-neon')).toBe(AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW)
    expect(effectiveMaxContextWindowFor('gemini-pro-orchestrator')).toBe(AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW)
    expect(effectiveMaxContextWindowFor('gemini-pro-orchestrator-argon')).toBe(AGY_ACP_ARGON_MAX_CONTEXT_WINDOW)
    expect(effectiveMaxContextWindowFor('claude-sonnet-5-5')).toBe(AGY_ACP_CLAUDE_MAX_CONTEXT_WINDOW)
    expect(effectiveMaxContextWindowFor('claude-opus-5-5')).toBe(AGY_ACP_CLAUDE_MAX_CONTEXT_WINDOW)

    expect(effectiveMaxContextWindowFor('gateway-claude-custom')).toBeUndefined()

    const store = new CatalogStore({ cacheDir })
    store.observeConfigOptions(
      [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
          ],
        },
      ],
      { authoritative: true },
    )

    // 未跑过真实回合前，resolveModel 按模型族提供默认上限（对齐 agy 1.5.32+ OVERRIDE=100% 实测值），不拉高未知模型
    expect((await store.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(786_432)
    expect((await store.resolveModel('antigravity-acp', 'gemini-pro-orchestrator-argon')).context?.contextWindow).toBe(
      983_040,
    )
    expect((await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(872_000)
    expect((await store.resolveModel('antigravity-acp', 'gpt-oss-120b-medium')).context?.contextWindow).toBe(128_000)

    for (const id of ['gateway-claude-custom', 'gemini-future', 'gateway-new']) {
      expect((await store.resolveModel('antigravity-acp', id)).context?.contextWindow).toBe(128_000)
      store.noteContextWindow(id, 1_048_576)
      expect((await store.resolveModel('antigravity-acp', id)).context?.contextWindow).toBe(1_048_576)
    }
    // 兜底值不得写入 catalog.json 伪装为实测值
    await store.flush()
    const savedBefore = JSON.parse(readFileSync(join(cacheDir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string; contextWindow?: number }>
    }
    expect(savedBefore.models.find((m) => m.id === 'claude-sonnet-5-5')?.contextWindow).toBeUndefined()

    // 上游标称 1M 按模型族封顶为真实 Checkpoint 上限（786,432 / 872,000 / 983,040），catalog.json 保留原始观测值；低于上限的观测值原样透传
    store.noteContextWindow('gemini-4-neon', 1_048_576)
    store.noteContextWindow('gemini-pro-orchestrator-argon', 1_048_576)
    store.noteContextWindow('claude-opus-5-5', 1_000_000)
    store.noteContextWindow('claude-sonnet-5-5', 400_000)
    expect((await store.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(786_432)
    expect((await store.resolveModel('antigravity-acp', 'gemini-pro-orchestrator-argon')).context?.contextWindow).toBe(
      983_040,
    )
    expect((await store.resolveModel('antigravity-acp', 'claude-opus-5-5')).context?.contextWindow).toBe(872_000)
    expect((await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(400_000)
    await store.flush()
    const savedAfter = JSON.parse(readFileSync(join(cacheDir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string; contextWindow?: number }>
    }
    expect(savedAfter.models.find((m) => m.id === 'gemini-4-neon')?.contextWindow).toBe(1_048_576)
    expect(savedAfter.models.find((m) => m.id === 'claude-opus-5-5')?.contextWindow).toBe(1_000_000)
    const reloaded = new CatalogStore({ cacheDir })
    expect((await reloaded.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(786_432)
    expect(
      (await reloaded.resolveModel('antigravity-acp', 'gemini-pro-orchestrator-argon')).context?.contextWindow,
    ).toBe(983_040)
    expect((await reloaded.resolveModel('antigravity-acp', 'claude-opus-5-5')).context?.contextWindow).toBe(872_000)
    expect((await reloaded.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(400_000)
  })

  it('hot-switches effort and model in-place on live reuse and cross-process resume without replay or defaultEffort pollution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-inplace-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    const EFFORTS_NEON = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra High' },
    ]
    const EFFORTS_CLAUDE = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ]
    const makeOpts = (model: string, effort: string) => [
      {
        id: 'model',
        name: 'Model',
        type: 'select' as const,
        category: 'model' as const,
        currentValue: model,
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thinking Level',
        type: 'select' as const,
        category: 'thought_level' as const,
        currentValue: effort,
        options: model === 'claude-opus-5-5' ? EFFORTS_CLAUDE : EFFORTS_NEON,
      },
    ]

    let currentModel = 'gemini-4-neon'
    let currentEffort = 'high' // agent server default
    let newSessionCalls = 0
    let resumeSessionCalls = 0
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = []
    const promptPayloads: Array<{ sessionId: string; text: string }> = []
    let handlersRef: { onSessionUpdate: (n: unknown) => void } | undefined

    const makeMockLink = () => ({
      closed: false,
      initializeResponse: {
        agentCapabilities: {
          promptCapabilities: { image: false },
          sessionCapabilities: { resume: {} },
        },
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      newSession: async () => {
        newSessionCalls += 1
        currentModel = 'gemini-4-neon'
        currentEffort = 'high'
        return { sessionId: `acp-sess-${newSessionCalls}`, configOptions: makeOpts(currentModel, currentEffort) }
      },
      resumeSession: async (params: { sessionId: string }) => {
        resumeSessionCalls += 1
        return { sessionId: params.sessionId, configOptions: makeOpts(currentModel, currentEffort) }
      },
      setConfigOption: async (params: { sessionId: string; configId: string; value: string }) => {
        setConfigCalls.push(params)
        if (params.configId === 'model') currentModel = params.value
        if (params.configId === 'thought_level') currentEffort = params.value
        return { configOptions: makeOpts(currentModel, currentEffort) }
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
      prompt: async (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = params.prompt.map((b) => b.text ?? '').join('\n')
        promptPayloads.push({ sessionId: params.sessionId, text })
        handlersRef?.onSessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `reply:${currentModel}:${currentEffort}` },
          },
        })
        return { stopReason: 'end_turn' as const }
      },
    })

    const link1 = makeMockLink()
    let activeLink = link1
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      getLink: async (handlers) => {
        handlersRef = handlers as { onSessionUpdate: (n: unknown) => void }
        return activeLink as never
      },
      recycleLink: async () => undefined,
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
      }
      return blocks
    }

    const sid = 'dsh-inplace-1' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn-1' }], source: { kind: 'user' } })
    // Turn 1: gemini-4-neon + medium（显式覆写为 medium，不应把全局 defaultEffort 从 high 改写成 medium！）
    const b1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('medium'),
      sessionId: sid,
      messages: [u1],
    })
    expect(newSessionCalls).toBe(1)
    expect((await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).reasoning?.defaultEffort?.toString()).toBe(
      'high',
    )

    // Turn 2: 思考档位 medium → high（live 原位切换，零 newSession、零冷重放）
    const a1 = createAssistantMessage({ content: b1, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn-2' }], source: { kind: 'user' } })
    const b2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2],
    })
    expect(newSessionCalls).toBe(1)
    expect(promptPayloads[1]?.sessionId).toBe('acp-sess-1')
    expect(promptPayloads[1]?.text).not.toContain('<dsh-conversation-history>')
    expect(promptPayloads[1]?.text).toContain('turn-2')
    expect(setConfigCalls).toContainEqual({ sessionId: 'acp-sess-1', configId: 'thought_level', value: 'high' })

    // Turn 3: 模型切到 claude-opus-5-5 + low（live 原位跨家族切换，零 newSession、零冷重放，也不污染全局 defaultEffort）
    const a2 = createAssistantMessage({ content: b2, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'turn-3' }], source: { kind: 'user' } })
    const b3 = await run({
      provider: 'antigravity-acp',
      model: 'claude-opus-5-5',
      reasoningEffort: ReasoningEffortId('low'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3],
    })
    expect(newSessionCalls).toBe(1)
    expect(promptPayloads[2]?.sessionId).toBe('acp-sess-1')
    expect(promptPayloads[2]?.text).not.toContain('<dsh-conversation-history>')
    expect(promptPayloads[2]?.text).toContain('turn-3')
    expect((await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).reasoning?.defaultEffort?.toString()).toBe(
      'high',
    )

    // Turn 4: 尝试给 claude-opus-5-5 设不支持的 xhigh → 抛 AGY_EFFORT_UNSUPPORTED，但保留原会话与准确状态
    const a3 = createAssistantMessage({
      content: b3,
      source: { provider: 'antigravity-acp', model: 'claude-opus-5-5' },
    })
    const u4 = createUserMessage({ content: [{ type: 'text', text: 'turn-4' }], source: { kind: 'user' } })
    await expect(
      run({
        provider: 'antigravity-acp',
        model: 'claude-opus-5-5',
        reasoningEffort: ReasoningEffortId('xhigh'),
        sessionId: sid,
        messages: [u1, a1, u2, a2, u3, a3, u4],
      }),
    ).rejects.toThrow(/xhigh/)

    // Turn 5: 模拟进程重启 / 空闲回收（清内存，仅保留 sessions.json），切回 gemini-4-neon + xhigh → 走 session/resume 原位切换，零冷重放！
    await store.flush()
    adapter.releaseConversation(String(sid))
    activeLink = makeMockLink()
    const b4 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('xhigh'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3, a3, u4],
    })
    expect(newSessionCalls).toBe(1)
    expect(resumeSessionCalls).toBe(1)
    expect(promptPayloads[3]?.sessionId).toBe('acp-sess-1')
    expect(promptPayloads[3]?.text).not.toContain('<dsh-conversation-history>')
    expect(promptPayloads[3]?.text).toContain('turn-4')
    expect((b4[0] as { text?: string })?.text).toBe('reply:gemini-4-neon:xhigh')
    // 全局 defaultEffort 仍为 high，未被 xhigh 污染
    expect((await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).reasoning?.defaultEffort?.toString()).toBe(
      'high',
    )

    // sessions.json 已落盘为新 route（gemini-4-neon + xhigh）
    await store.flush()
    const persisted = await store.get(`${String(sid)}::chat`)
    expect(persisted?.route).toBe(
      routeFingerprint({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('xhigh'),
        system: undefined,
      }),
    )

    await adapter.dispose()
    await store.close()
  })

  it('forces session/set_config_option on reuse after upstream model-not-found or shrunken model list to prevent silent model drift', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-model-drift-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    let handlersRef: { onSessionUpdate: (n: unknown) => void } | undefined
    let newSessionCalls = 0
    let degraded = false
    let failNextChatWithModelNotFound = false
    let activeModelOnServer = 'gemini-4-neon'
    let activeEffortOnServer = 'high'
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = []

    const makeOpts = (model: string, effort: string, shrink: boolean): SessionConfigOption[] => [
      {
        type: 'select',
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: model,
        options: shrink
          ? [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }]
          : [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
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
          { value: 'high', name: 'High' },
        ],
      },
    ]

    const fakeLink = {
      closed: false,
      setHandlers: (h: unknown) => {
        handlersRef = h as { onSessionUpdate: (n: unknown) => void }
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      newSession: async () => {
        newSessionCalls += 1
        const defaultModel = degraded ? 'gemini-4-hydrogen' : 'gemini-4-neon'
        if (degraded) activeModelOnServer = 'gemini-4-hydrogen'
        return {
          sessionId: `acp-drift-${newSessionCalls}`,
          configOptions: makeOpts(defaultModel, 'high', degraded),
        }
      },
      resumeSession: async (params: { sessionId: string }) => ({
        sessionId: params.sessionId,
        configOptions: makeOpts(activeModelOnServer, activeEffortOnServer, degraded),
      }),
      setConfigOption: async (params: { sessionId: string; configId: string; value: string }) => {
        setConfigCalls.push(params)
        if (degraded && params.configId === 'model' && params.value === 'gemini-4-neon') {
          throw new Error('ACP 请求被拒绝 (session/set_config_option): Unknown model ID: gemini-4-neon')
        }
        if (params.configId === 'model') activeModelOnServer = params.value
        if (params.configId === 'thought_level') activeEffortOnServer = params.value
        return { configOptions: makeOpts(activeModelOnServer, activeEffortOnServer, degraded) }
      },
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
      prompt: async (params: { sessionId: string }) => {
        if (failNextChatWithModelNotFound) {
          failNextChatWithModelNotFound = false
          activeModelOnServer = 'gemini-4-hydrogen'
          handlersRef?.onSessionUpdate({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found\n',
              },
            },
          })
          return { stopReason: 'end_turn' as const }
        }
        handlersRef?.onSessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `ok:${activeModelOnServer}:${activeEffortOnServer}` },
          },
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
        return fakeLink as never
      },
      recycleLink: async () => undefined,
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishReason: { kind: string; failure?: { code: string; message: string } } | undefined
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishReason = chunk.reason as never
      }
      return { blocks, finishReason }
    }

    const sid = 'dsh-drift-1' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn-1' }], source: { kind: 'user' } })
    const r1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1],
    })
    expect(r1.finishReason?.kind).toBe('stop')
    expect(r1.blocks[0]).toEqual({ type: 'text', text: 'ok:gemini-4-neon:high' })
    expect(setConfigCalls).toHaveLength(0)

    // 场景 A：后台 one-shot（如 session-title / timeline）触发 session/new 时上游列表短暂收缩为 count=1（缺 gemini-4-neon）
    degraded = true
    await expect(
      run({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        purpose: 'session-title',
        messages: [createUserMessage({ content: [{ type: 'text', text: 'summarize' }], source: { kind: 'user' } })],
      }),
    ).rejects.toThrow('Unknown model ID: gemini-4-neon')

    // 随后上游恢复完整模型列表，但主会话服务端状态已漂移到 gemini-4-hydrogen；
    // 复用主会话时即使本地缓存仍是 gemini-4-neon，也必须强制重发 session/set_config_option 拉回！
    degraded = false
    const a1 = createAssistantMessage({
      content: r1.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn-2' }], source: { kind: 'user' } })
    setConfigCalls.length = 0
    const r2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2],
    })
    expect(r2.finishReason?.kind).toBe('stop')
    expect(r2.blocks[0]).toEqual({ type: 'text', text: 'ok:gemini-4-neon:high' })
    expect(setConfigCalls).toEqual([
      { sessionId: 'acp-drift-1', configId: 'model', value: 'gemini-4-neon' },
      { sessionId: 'acp-drift-1', configId: 'thought_level', value: 'high' },
    ])

    // 场景 B：主会话自身在回合中遭遇 ⚠ agent executor error: ... unknown model key MODEL_PLACEHOLDER_M532: model not found
    // 必须按 AGY_UPSTREAM_ERROR_NOTICE 失败收尾，且下一轮「继续」复用时强制重发 set_config_option 拉回原模型
    const a2 = createAssistantMessage({
      content: r2.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'turn-3' }], source: { kind: 'user' } })
    failNextChatWithModelNotFound = true
    setConfigCalls.length = 0
    const r3 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3],
    })
    expect(r3.finishReason?.kind).toBe('error')
    expect(r3.finishReason?.failure?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)

    const u4 = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
    setConfigCalls.length = 0
    const r4 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3, u4],
    })
    expect(r4.finishReason?.kind).toBe('stop')
    expect(r4.blocks[0]).toEqual({ type: 'text', text: 'ok:gemini-4-neon:high' })
    expect(setConfigCalls).toEqual([
      { sessionId: 'acp-drift-1', configId: 'model', value: 'gemini-4-neon' },
      { sessionId: 'acp-drift-1', configId: 'thought_level', value: 'high' },
    ])

    await adapter.dispose()
    await store.close()
  })

  it('enforces default mode, self-heals -32002 on reuse config sync, warns on autoReview native bypass, and cleans ephemeral aux sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-hardening-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    let handlers: AgentLinkHandlers | undefined
    let newCalls = 0
    let failNextSetConfigWithNotFound = false
    const setModes: Array<{ sessionId: string; modeId: string }> = []
    const cleanedEphemerals: string[] = []
    const warnings: string[] = []

    const fakeLink = {
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => {
        newCalls += 1
        return {
          sessionId: `acp-hard-${newCalls}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
          modes: {
            currentModeId: 'auto',
            availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'accept-edits' }],
          },
        }
      },
      setConfigOption: async (req: { sessionId: string; value: string }) => {
        if (failNextSetConfigWithNotFound) {
          failNextSetConfigWithNotFound = false
          throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'session not found', {
            jsonRpc: { code: -32002, message: 'session not found' },
          })
        }
        return { configOptions: configOptionsFor('gemini-4-neon', req.value === 'medium' ? 'medium' : 'high') }
      },
      setMode: async (req: { sessionId: string; modeId: string }) => {
        setModes.push(req)
        return {}
      },
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string }) => {
        for (const decision of ['approved', 'denied', 'pending', undefined, ' approved ', 'escalated', 'APPROVED']) {
          handlers?.onSessionUpdate?.({
            sessionId: req.sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `native-bypass-${newCalls}-${decision}`,
              name: 'read_file',
              _meta: {
                antigravity: {
                  autoReview: { decision, mode: 'auto', trigger: { type: 'workspace_read' } },
                },
              },
            },
          } as never)
        }
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${req.sessionId}` } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    }

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async (h) => {
        handlers = h
        return fakeLink as never
      },
      recycleLink: async () => {},
      sessionStore: store,
      onEphemeralSessionClosed: (sid) => {
        cleanedEphemerals.push(sid)
      },
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      log: {
        info: () => {},
        warn: (msg) => {
          warnings.push(msg)
        },
      },
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishReason: { kind: string } | undefined
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishReason = chunk.reason
      }
      return { blocks, finishReason }
    }

    const chatSid = 'dsh-hard-1' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const r1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: chatSid,
      messages: [u1],
    })
    expect(r1.finishReason?.kind).toBe('stop')
    // 1. 强制将 auto 拉回 default
    expect(setModes).toContainEqual({ sessionId: 'acp-hard-1', modeId: 'default' })
    // 2. 捕获并告警非桥原生工具的 autoReview 放行
    expect(warnings.filter((w) => w.includes('autoReview'))).toEqual([expect.stringContaining('read_file')])

    // 3. 复用会话切档位时若服务端返 -32002：自动清理失效映射并新建 acp-hard-2 完成回合
    const a1 = createAssistantMessage({
      content: r1.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'switch effort' }], source: { kind: 'user' } })
    failNextSetConfigWithNotFound = true
    const r2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('medium'),
      sessionId: chatSid,
      messages: [u1, a1, u2],
    })
    expect(r2.finishReason?.kind).toBe('stop')
    expect(newCalls).toBe(2)
    expect(warnings.some((w) => w.includes('-32002'))).toBe(true)

    // 4. 一次性辅助会话结束后自动回调磁盘清理
    const rAux = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      purpose: 'session-title',
      messages: [u1],
    })
    expect(rAux.finishReason?.kind).toBe('stop')
    await new Promise((r) => setTimeout(r, 10))
    expect(cleanedEphemerals).toEqual(['acp-hard-3'])

    await adapter.dispose()
    await store.close()
  })

  it('discoverModels coalesces concurrent probes, never leaks link busy count on abort, and prepareCall drains retired link', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-discover-race-'))
    dirs.push(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    let newSessionCalls = 0
    let idleNotified = 0
    let releaseNewSession!: () => void
    let newSessionEntered!: () => void
    const newSessionGate = new Promise<void>((r) => {
      newSessionEntered = r
    })
    const newSessionBlocker = new Promise<void>((r) => {
      releaseNewSession = r
    })

    let getLinkCalls = 0
    let releaseGetLink!: () => void
    const getLinkBlocker = new Promise<void>((r) => {
      releaseGetLink = r
    })

    const fakeLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => {
        newSessionCalls += 1
        if (newSessionCalls === 1) {
          newSessionEntered()
          await newSessionBlocker
        }
        return {
          sessionId: `probe-${newSessionCalls}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
        }
      },
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async () => ({ stopReason: 'end_turn' as const }),
    }

    let blockNextGetLink = false
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      canReadImages: () => true,
      getLink: async () => {
        getLinkCalls += 1
        if (blockNextGetLink) {
          blockNextGetLink = false
          await getLinkBlocker
        }
        return fakeLink as unknown as AgentLink
      },
      recycleLink: async () => {},
      onLinkIdle: () => {
        idleNotified += 1
      },
      readSettings: () => ({}),
    })

    // 1. 并发 discoverModels 单飞，且单方取消不误伤同行者
    const ac1 = new AbortController()
    const p1 = adapter.discoverModels(ac1.signal)
    const p2 = adapter.discoverModels()
    await newSessionGate
    expect(newSessionCalls).toBe(1)
    ac1.abort(new Error('caller 1 aborted'))
    await expect(p1).rejects.toThrow(/取消/)
    releaseNewSession()
    const models = await p2
    expect(newSessionCalls).toBe(1)
    expect(models.some((m) => m.id === 'gemini-4-neon')).toBe(true)
    expect(adapter.isLinkBusy(fakeLink as unknown as AgentLink)).toBe(false)

    // 2. 在 getLink() 返回瞬间 signal 已中止：不得泄漏 #streamsByLink，链路必须保持非繁忙
    blockNextGetLink = true
    const ac2 = new AbortController()
    const pAborted = adapter.discoverModels(ac2.signal)
    await new Promise((r) => setTimeout(r, 10))
    ac2.abort(new Error('abort right after getLink'))
    releaseGetLink()
    await expect(pAborted).rejects.toThrow(/取消/)
    await new Promise((r) => setTimeout(r, 10))
    expect(adapter.isLinkBusy(fakeLink as unknown as AgentLink)).toBe(false)

    // 3. prepareCall 冷探针后会通知 onLinkIdle，确保切账号期间退位的链路及时排空
    const beforeIdle = idleNotified
    const catalog2 = new CatalogStore({ cacheDir: dir })
    const adapter2 = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: catalog2,
      canReadImages: () => true,
      getLink: async () => fakeLink as unknown as AgentLink,
      recycleLink: async () => {},
      onLinkIdle: () => {
        idleNotified += 1
      },
      readSettings: () => ({}),
    })
    await adapter2.prepareCall('antigravity-acp', 'gemini-4-neon')
    expect(idleNotified).toBeGreaterThan(beforeIdle)
    expect(getLinkCalls).toBeGreaterThanOrEqual(2)

    await adapter.dispose()
    await adapter2.dispose()
  })

  it('Issue #15: CatalogStore refuses passive ACP shrinkage downgrade, auto-heals pre-corrupted catalog.json via CLI, and prunes deprecated models on force refresh', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-issue15-cat-'))
    dirs.push(cacheDir)
    const warns: string[] = []
    const fullOpts = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'xhigh', name: 'Extra High' },
        ],
      },
    ] as unknown as SessionConfigOption[]

    const shrunkenOpts = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-hydrogen',
        options: [
          { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
      },
    ] as unknown as SessionConfigOption[]

    let cliRows = [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', tiers: ['low', 'medium', 'high'] },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', tiers: ['low', 'high'] },
    ]
    let cliCalls = 0

    const cat = new CatalogStore({
      cacheDir,
      loadCliModels: async () => {
        cliCalls += 1
        return cliRows
      },
      log: { warn: (m) => warns.push(m) },
    })

    // 1. 观测完整 4 家族并落盘
    cat.observeConfigOptions(fullOpts, { authoritative: true })
    cat.observeAvailableModels({
      models: {
        availableModels: [
          { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon' },
          { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen' },
        ],
      },
    })
    await cat.flush()

    // 2. 模拟污染 ACP 进程返回残缺的 2 家族：必须保留 4 家族并打 warn，不得把残缺结果覆写进 catalog.json
    cat.observeConfigOptions(shrunkenOpts, { authoritative: false })
    cat.observeAvailableModels({
      models: { availableModels: [{ modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen' }] },
    })
    await cat.flush()
    expect(warns.some((w) => w.includes('观测到 ACP 模型目录收缩'))).toBe(true)
    const diskAfterShrink = JSON.parse(readFileSync(join(cacheDir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string }>
      acpFamilyTiers: Record<string, string[]>
    }
    expect(diskAfterShrink.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'claude-opus-5-5']),
    )
    expect(diskAfterShrink.acpFamilyTiers['gemini-4-neon']).toEqual(['xhigh'])

    // 3. 模拟升级前磁盘已存在被污染的 catalog.json（models 只有 2 个但 modelThoughtLevels 残留 neon）：
    // 重建 CatalogStore 调用 listAllModels 必须自动感知并拉一次 CLI 补齐全部 4 家族
    const corruptedDir = mkdtempSync(join(tmpdir(), 'agy-issue15-corrupted-'))
    dirs.push(corruptedDir)
    writeFileSync(
      join(corruptedDir, 'catalog.json'),
      JSON.stringify({
        format: 3,
        models: [
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
        modelThoughtLevels: {
          'gemini-4-neon': {
            configId: 'thought_level',
            currentValue: 'high',
            options: [{ value: 'high', name: 'High' }],
          },
        },
      }),
    )
    cliCalls = 0
    const healed = new CatalogStore({
      cacheDir: corruptedDir,
      loadCliModels: async () => {
        cliCalls += 1
        return cliRows
      },
    })
    const healedList = await healed.listAllModels('antigravity-acp')
    expect(cliCalls).toBe(1)
    expect(healedList.map((m) => m.id)).toEqual(
      expect.arrayContaining(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'claude-opus-5-5']),
    )

    // 4. 用户显式强制刷新（force: true）且官方 CLI 确实下线了 gemini-4-carbon：权威收敛并落盘
    cliRows = cliRows.filter((row) => row.id !== 'gemini-4-carbon')
    await cat.refreshCliModels(true)
    await cat.flush()
    const diskAfterPrune = JSON.parse(readFileSync(join(cacheDir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string }>
    }
    expect(diskAfterPrune.models.map((m) => m.id)).not.toContain('gemini-4-carbon')
    expect(diskAfterPrune.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['gemini-4-neon', 'gemini-4-hydrogen', 'claude-opus-5-5']),
    )
  })

  it('Issue #15: retires poisoned ACP link on missing model across resume/reuse/concurrent turns, guards against restart storms, and preserves sessions.json unless -32002', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue15-adapt-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, loadCliModels: async () => [] })
    const warns: string[] = []

    const makeOpts = (activeModel: string, includeNeon: boolean): SessionConfigOption[] =>
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: activeModel,
          options: includeNeon
            ? [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
              ]
            : [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
        },
        {
          id: 'thought_level',
          name: 'Thought Level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ] as unknown as SessionConfigOption[]

    type MockLink = {
      readonly tag: string
      closed: boolean
      includeNeon: boolean
      failResumeWithNotFound?: boolean
      setConfigCalls: Array<{ sessionId: string; configId: string; value: string }>
      resumeCalls: number
      newCalls: number
      setHandlers: (h: AgentLinkHandlers) => void
      supportsSystemPromptAppend: () => boolean
      supportsResumeSession: () => boolean
      supportsForkSession: () => boolean
      newSession: () => Promise<{ sessionId: string; configOptions: SessionConfigOption[] }>
      resumeSession: (p: { sessionId: string }) => Promise<{ sessionId: string; configOptions: SessionConfigOption[] }>
      setConfigOption: (p: {
        sessionId: string
        configId: string
        value: string
      }) => Promise<{ configOptions: SessionConfigOption[] }>
      setMode: () => Promise<Record<string, never>>
      closeSession: () => Promise<void>
      cancel: () => Promise<void>
      prompt: (p: { sessionId: string }) => Promise<{ stopReason: 'end_turn' }>
    }

    let activeHandlers: AgentLinkHandlers | undefined
    let linkSeq = 0
    const createMockLink = (includeNeon: boolean): MockLink => {
      const tag = `link-${++linkSeq}`
      let currentModel = includeNeon ? 'gemini-4-neon' : 'gemini-4-hydrogen'
      const link: MockLink = {
        tag,
        closed: false,
        includeNeon,
        setConfigCalls: [],
        resumeCalls: 0,
        newCalls: 0,
        setHandlers: (h) => {
          activeHandlers = h
        },
        supportsSystemPromptAppend: () => true,
        supportsResumeSession: () => true,
        supportsForkSession: () => true,
        newSession: async () => {
          link.newCalls += 1
          return { sessionId: `acp-${tag}-${link.newCalls}`, configOptions: makeOpts(currentModel, link.includeNeon) }
        },
        resumeSession: async (p) => {
          link.resumeCalls += 1
          if (link.failResumeWithNotFound) {
            throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'session not found', {
              jsonRpc: { code: -32002, message: 'session not found' },
            })
          }
          return { sessionId: p.sessionId, configOptions: makeOpts(currentModel, link.includeNeon) }
        },
        setConfigOption: async (p) => {
          link.setConfigCalls.push(p)
          if (
            p.configId === 'model' &&
            ((!link.includeNeon && p.value === 'gemini-4-neon') || p.value === 'gemini-4-ghost')
          ) {
            throw new AgentLinkError(
              AGY_LINK_ERROR.AGENT_REFUSED,
              `ACP 请求被拒绝 (session/set_config_option): Unknown model ID: ${p.value}`,
              { jsonRpc: { code: -32602, message: `Unknown model ID: ${p.value}` } },
            )
          }
          if (p.configId === 'model') currentModel = p.value
          return { configOptions: makeOpts(currentModel, link.includeNeon) }
        },
        setMode: async () => ({}),
        closeSession: async () => {},
        cancel: async () => {},
        prompt: async (p) => {
          activeHandlers?.onSessionUpdate?.({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `reply:${tag}:${currentModel}` },
            },
          } as never)
          return { stopReason: 'end_turn' }
        },
      }
      return link
    }

    // 依次提供：健康链路 1（建会话）→ 污染链路 2（缺 neon，模拟重启后坏进程）→ 健康链路 3（退位自愈后）→ 缺 ghost 链路 4/5
    const queue: MockLink[] = [
      createMockLink(true), // link-1: healthy
      createMockLink(false), // link-2: poisoned (missing neon)
      createMockLink(true), // link-3: healthy replacement after retire
      createMockLink(true), // link-4: replacement when testing genuinely missing model
      createMockLink(true), // link-5: should NOT be reached due to cooldown
    ]
    let currentLink = queue.shift()!
    const retiredLinks: string[] = []

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      modelRecoveryCooldownMs: 60_000,
      log: { info: () => undefined, warn: (m) => warns.push(m) },
      getLink: async (h) => {
        activeHandlers = h
        return currentLink as unknown as AgentLink
      },
      recycleLink: async () => undefined,
      retireLink: async (link) => {
        const mock = link as unknown as MockLink
        if (currentLink !== mock) return false
        retiredLinks.push(mock.tag)
        currentLink = queue.shift()!
        return true
      },
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishReason: { kind: string; failure?: { code?: string; message?: string } } | undefined
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishReason = chunk.reason
      }
      return { blocks, finishReason }
    }

    const sid = 'dsh-issue15-1' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
    const r1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1],
    })
    expect(r1.finishReason?.kind).toBe('stop')
    expect(r1.blocks[0]).toEqual({ type: 'text', text: 'reply:link-1:gemini-4-neon' })
    await catalog.flush()

    // 1. 模拟进程重启后落到污染链路 link-2（缺 neon）：
    //    session/resume 必须前置发现缺失、零污染 CatalogStore、不发无效 set_config_option、退位 link-2 并在 link-3 一次恢复成功！
    const link1 = currentLink
    link1.closed = true
    const link2 = queue.shift()!
    currentLink = link2
    const a1 = createAssistantMessage({
      content: r1.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } })
    const r2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2],
    })
    expect(r2.finishReason?.kind).toBe('stop')
    expect(r2.blocks[0]).toEqual({ type: 'text', text: 'reply:link-3:gemini-4-neon' })
    expect(retiredLinks).toEqual(['link-2'])
    expect(link2.setConfigCalls).toHaveLength(0) // 前置拦截，未发无效 set_config_option
    expect((await catalog.listAllModels('antigravity-acp')).map((m) => m.id)).toContain('gemini-4-neon')

    // 2. 真下线/不存在的模型（gemini-4-ghost）：仅允许退位重建 1 次，冷却期内二次请求不再重启进程；
    //    且 session/resume 失败（非 -32002）绝不得删除 sessions.json 中的会话映射！
    const link3 = currentLink
    link3.closed = true
    const a2 = createAssistantMessage({
      content: r2.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'turn 3 ghost' }], source: { kind: 'user' } })
    await expect(
      run({
        provider: 'antigravity-acp',
        model: 'gemini-4-ghost',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: sid,
        messages: [u1, a1, u2, a2, u3],
      }),
    ).rejects.toThrow(/Unknown model ID: gemini-4-ghost/)
    expect(retiredLinks).toEqual(['link-2', 'link-3'])
    // 磁盘映射必须仍健在！
    expect((await store.get(`${String(sid)}::chat`))?.sessionId).toBe('acp-link-1-1')

    // 冷却期内再次请求同一个不存在的模型：不得再次退位 link-4（防风暴），且仍保留映射
    await expect(
      run({
        provider: 'antigravity-acp',
        model: 'gemini-4-ghost',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: sid,
        messages: [u1, a1, u2, a2, u3],
      }),
    ).rejects.toThrow(/Unknown model ID: gemini-4-ghost/)
    expect(retiredLinks).toEqual(['link-2', 'link-3'])
    expect(currentLink.tag).toBe('link-4')
    expect((await store.get(`${String(sid)}::chat`))?.sessionId).toBe('acp-link-1-1')

    // 3. 切回正常的 gemini-4-neon 立刻能从保留下来的 sessions.json 映射接续！
    const u3Ok = createUserMessage({ content: [{ type: 'text', text: 'turn 3 ok' }], source: { kind: 'user' } })
    const r3 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3Ok],
    })
    expect(r3.finishReason?.kind).toBe('stop')
    expect(r3.blocks[0]).toEqual({ type: 'text', text: 'reply:link-4:gemini-4-neon' })

    // 4. 只有远端明确返回 -32002（会话确实不存在）时，才将 sessions.json 映射标记为 resetPending（不再 resume，但跨重启可 reset-fresh 自愈，Issue #23）
    currentLink.closed = true
    currentLink.failResumeWithNotFound = true
    const a3 = createAssistantMessage({
      content: r3.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u4 = createUserMessage({ content: [{ type: 'text', text: 'turn 4 gone' }], source: { kind: 'user' } })
    await expect(
      run({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: sid,
        messages: [u1, a1, u2, a2, u3Ok, a3, u4],
      }),
    ).rejects.toThrow(/-32002/)
    expect(await store.get(`${String(sid)}::chat`)).toMatchObject({ sessionId: 'acp-link-1-1', resetPending: true })

    // 5. 并发两个对话撞上同一污染链路 link-5（缺 neon），以及活会话 reuse 切模型撞 Unknown model ID：
    //    两者必须共享同一次退位并汇聚到新健康链路，且不中断会话延续
    const poisonedConcurrent = createMockLink(false)
    const healthyReplacement = createMockLink(true)
    currentLink = poisonedConcurrent
    queue.length = 0
    queue.push(healthyReplacement)
    const adapter2 = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      sessionStore: store,
      modelRecoveryCooldownMs: 60_000,
      log: { info: () => undefined, warn: (m) => warns.push(m) },
      getLink: async (h) => {
        activeHandlers = h
        return currentLink as unknown as AgentLink
      },
      recycleLink: async () => undefined,
      retireLink: async (link) => {
        const mock = link as unknown as MockLink
        if (currentLink !== mock) return false
        retiredLinks.push(mock.tag)
        currentLink = queue.shift()!
        return true
      },
      resolveAccount: () => ({ id: 'primary', revision: 2 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })
    const run2 = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishReason: { kind: string } | undefined
      for await (const chunk of adapter2.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') finishReason = chunk.reason
      }
      return { blocks, finishReason }
    }
    const [c1, c2] = await Promise.all([
      run2({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: 'dsh-conc-a' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'a' }], source: { kind: 'user' } })],
      }),
      run2({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: 'dsh-conc-b' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'b' }], source: { kind: 'user' } })],
      }),
    ])
    expect(c1.finishReason?.kind).toBe('stop')
    expect(c2.finishReason?.kind).toBe('stop')
    expect(c1.blocks[0]).toEqual({ type: 'text', text: `reply:${healthyReplacement.tag}:gemini-4-neon` })
    expect(c2.blocks[0]).toEqual({ type: 'text', text: `reply:${healthyReplacement.tag}:gemini-4-neon` })
    // 并发双请求对同一污染链路只退位 1 次
    expect(retiredLinks.filter((t) => t === poisonedConcurrent.tag)).toHaveLength(1)

    // 6. 内存活会话 reuse 原位切到 neon 时旧链路缺 neon：优雅退位并通过 session/resume 在新健康链路接续
    const poisonedReuse = createMockLink(false)
    const healthyReuse = createMockLink(true)
    currentLink = poisonedReuse
    queue.length = 0
    queue.push(healthyReuse)
    const uReuse1 = createUserMessage({ content: [{ type: 'text', text: 'hydrogen turn' }], source: { kind: 'user' } })
    const rReuse1 = await run2({
      provider: 'antigravity-acp',
      model: 'gemini-4-hydrogen',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'dsh-reuse-heal' as GenerateOptions['sessionId'],
      messages: [uReuse1],
    })
    expect(rReuse1.blocks[0]).toEqual({ type: 'text', text: `reply:${poisonedReuse.tag}:gemini-4-hydrogen` })
    const aReuse1 = createAssistantMessage({
      content: rReuse1.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' },
    })
    const uReuse2 = createUserMessage({ content: [{ type: 'text', text: 'switch to neon' }], source: { kind: 'user' } })
    const rReuse2 = await run2({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'dsh-reuse-heal' as GenerateOptions['sessionId'],
      messages: [uReuse1, aReuse1, uReuse2],
    })
    expect(rReuse2.finishReason?.kind).toBe('stop')
    expect(rReuse2.blocks[0]).toEqual({ type: 'text', text: `reply:${healthyReuse.tag}:gemini-4-neon` })
    expect(healthyReuse.resumeCalls).toBe(1)
    expect(retiredLinks).toContain(poisonedReuse.tag)

    await adapter2.dispose()

    await adapter.dispose()
    await store.close()
  })

  it('Issue #15 tail-end guards: cold-start empty cache unions CLI models once and discoverModels retires poisoned link on shrinkage', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-issue15-tail-'))
    dirs.push(cacheDir)

    // 1. 全新环境无 catalog.json，首次被动 ACP 观测仅返回残缺 2 个家族时，
    //    listAllModels 自动单飞补拉一次 CLI 模型清单补全并集，避免首启即锁定残缺目录。
    let cliLoads = 0
    const coldCatalog = new CatalogStore({
      cacheDir,
      loadCliModels: async () => {
        cliLoads += 1
        return [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['high', 'xhigh'] },
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', tiers: ['low', 'high'] },
        ]
      },
    })
    coldCatalog.observeConfigOptions(
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-hydrogen',
          options: [
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
      ],
      { authoritative: false },
    )
    const unioned = await coldCatalog.listAllModels('antigravity-acp')
    expect(unioned.map((m) => m.id)).toEqual(['gemini-4-hydrogen', 'claude-opus-5-5', 'gemini-4-neon'])
    expect(cliLoads).toBe(1)

    // 2. discoverModels 探针观测到常驻进程目录收缩时，主动调用 retireLink 优雅退位污染进程
    let retiredCount = 0
    const shrinkCatalog = new CatalogStore({ cacheDir: mkdtempSync(join(tmpdir(), 'agy-disc-shrink-')) })
    shrinkCatalog.observeConfigOptions(
      [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          ],
        },
      ],
      { authoritative: true },
    )
    const poisonedLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      newSession: async () => ({
        sessionId: 'probe-shrink',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-4-hydrogen',
            options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
          },
        ],
      }),
      closeSession: async () => undefined,
      close: async () => undefined,
    } as unknown as AgentLink
    const probeAdapter = new AntigravityAcpAdapter({
      catalog: shrinkCatalog,
      getLink: async () => poisonedLink,
      recycleLink: async () => undefined,
      retireLink: async (link) => {
        if (link === poisonedLink) retiredCount += 1
      },
      readSettings: () => ({ idleRecycleMs: 0 }),
    })
    const visible = await probeAdapter.discoverModels()
    expect(visible.map((m) => m.id)).toContain('gemini-4-neon')
    expect(retiredCount).toBe(1)
    await probeAdapter.dispose()
  })

  it('Batch 2 P2 #13 & #14: CatalogStore prunes thoughtLevels on force refresh, does not downgrade force=true into force=false, and clearCliModels triggers re-union with disk cache', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-b2-catalog-'))
    dirs.push(cacheDir)
    const calls: boolean[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    const cliRows = [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'high'] }]
    const catalog = new CatalogStore({
      cacheDir,
      loadCliModels: async (force) => {
        calls.push(force === true)
        if (calls.length === 1) await firstGate
        return cliRows
      },
    })
    // 预置两个模型（其中 retired-model 曾记录 thoughtLevel 和 contextWindow）
    catalog.observeConfigOptions(
      [
        {
          id: 'model',
          category: 'model',
          name: 'Model',
          type: 'select',
          currentValue: 'retired-model',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'retired-model', name: 'Retired Model' },
          ],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          name: 'Thought',
          type: 'select',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ] as never,
      { authoritative: true, modelId: 'retired-model' },
    )
    catalog.noteContextWindow('retired-model', 200_000)
    await catalog.flush()

    // P2 #14: 并发 force=false 在途时调用 refreshCliModels(true) 不得降级并入 force=false
    const nonForced = catalog.refreshCliModels(false)
    const forced = catalog.refreshCliModels(true)
    releaseFirst()
    await Promise.all([nonForced, forced])
    expect(calls).toEqual([false, true])
    await catalog.flush()

    // P2 #13: 重载 catalog.json 时 retired-model 的 thoughtLevel 已被同步清除，不会误判 shrinkDetected
    const reloaded = new CatalogStore({
      cacheDir,
      loadCliModels: async () => [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'high'] },
        { id: 'new-account-model', name: 'New Account Model', tiers: ['high'] },
      ],
    })
    const initial = await reloaded.listAllModels('antigravity-acp')
    expect(reloaded.shrinkDetected).toBe(false)
    expect(initial.map((m) => m.id)).toEqual(['gemini-4-neon'])

    // P2 #14: clearCliModels() 后即使有磁盘缓存，下次 listAllModels() 仍主动拉取新账号 CLI 模型并集
    reloaded.clearCliModels()
    const afterClear = await reloaded.listAllModels('antigravity-acp')
    expect(afterClear.map((m) => m.id)).toEqual(['gemini-4-neon', 'new-account-model'])
  })

  it('MCP preload readiness gate recovers via same-link retry, link retirement cold-start, and aborts with AGY_MCP_PRELOAD_FAILED instead of running 0-tool turns', async () => {
    const listMcpTools = async (mcpServers: Parameters<AgentLink['newSession']>[0]['mcpServers']): Promise<void> => {
      const srv = mcpServers[0]
      if (!srv || !('type' in srv) || srv.type !== 'http') throw new Error('missing http mcp server')
      const client = new Client({ name: 'test-preload', version: '1.0.0' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(srv.url), {
          requestInit: { headers: Object.fromEntries(srv.headers.map((h) => [h.name, h.value])) },
        }),
      )
      await client.listTools()
      await client.close()
    }

    const tool = { name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } }

    // 1. Same-link self-healing: 1st session/new skips tools/list, 2nd on same link succeeds with rotated token
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-mcp-gate-1-'))
      dirs.push(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const seenTokens: string[] = []
      const closedSessions: string[] = []
      const cleanedEphemeral: string[] = []
      let newCalls = 0
      let promptCalls = 0
      let handlers: AgentLinkHandlers | undefined

      const link = {
        closed: false,
        initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
        supportsSystemPromptAppend: () => false,
        supportsResumeSession: () => true,
        supportsForkSession: () => false,
        newSession: async (p: Parameters<AgentLink['newSession']>[0]) => {
          newCalls += 1
          const srv = p.mcpServers[0]
          if (srv && 'headers' in srv) seenTokens.push(srv.headers[0]?.value ?? '')
          if (newCalls === 2) await listMcpTools(p.mcpServers)
          return { sessionId: `sess-same-${newCalls}`, configOptions: configOptionsFor('gemini-4-neon', 'medium') }
        },
        setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'medium') }),
        setMode: async () => ({}),
        closeSession: async (sid: string) => {
          closedSessions.push(sid)
        },
        cancel: async () => undefined,
        prompt: async (p: { sessionId: string }) => {
          promptCalls += 1
          handlers?.onSessionUpdate?.({
            sessionId: p.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
          })
          return { stopReason: 'end_turn' as const }
        },
        close: async () => undefined,
      } as unknown as AgentLink

      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        verifyMcpPreload: true,
        getLink: async (h) => {
          handlers = h
          return link
        },
        recycleLink: async () => undefined,
        onEphemeralSessionClosed: (sid) => cleanedEphemeral.push(sid),
        readSettings: () => ({ idleRecycleMs: 0 }),
      })

      try {
        for await (const _chunk of adapter.stream({
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          sessionId: 'conv-same-retry' as never,
          messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
          tools: [tool],
        })) {
          // drain
        }
        expect(newCalls).toBe(2)
        expect(promptCalls).toBe(1)
        expect(seenTokens).toHaveLength(2)
        expect(seenTokens[0]).not.toBe(seenTokens[1])
        expect(closedSessions).toEqual(['sess-same-1'])
        expect(cleanedEphemeral).toEqual(['sess-same-1'])
      } finally {
        await adapter.dispose()
      }
    }

    // 2. Link retirement recovery & terminal AGY_MCP_PRELOAD_FAILED (never runs prompt with 0 tools)
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-mcp-gate-2-'))
      dirs.push(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      let retiredLinks = 0
      let promptCalls = 0
      let linkSeq = 0
      let activeLink!: AgentLink

      const makeBrokenLink = (id: number): AgentLink =>
        ({
          closed: false,
          initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
          supportsSystemPromptAppend: () => false,
          supportsResumeSession: () => true,
          supportsForkSession: () => false,
          newSession: async () => ({
            sessionId: `broken-link-${id}`,
            configOptions: configOptionsFor('gemini-4-neon', 'medium'),
          }),
          setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'medium') }),
          setMode: async () => ({}),
          closeSession: async () => undefined,
          cancel: async () => undefined,
          prompt: async () => {
            promptCalls += 1
            return { stopReason: 'end_turn' as const }
          },
          close: async () => undefined,
        }) as unknown as AgentLink

      activeLink = makeBrokenLink(++linkSeq)
      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        verifyMcpPreload: true,
        getLink: async () => activeLink,
        recycleLink: async () => undefined,
        retireLink: async (link) => {
          if (link === activeLink) {
            retiredLinks += 1
            activeLink = makeBrokenLink(++linkSeq)
            return true
          }
          return false
        },
        readSettings: () => ({ idleRecycleMs: 0 }),
      })

      try {
        let caught: unknown
        try {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            sessionId: 'conv-hard-fail' as never,
            messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
            tools: [tool],
          })) {
            // drain
          }
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(LlmError)
        expect((caught as LlmError).code).toBe(AGY_ADAPTER_ERROR.MCP_PRELOAD_FAILED)
        expect(retiredLinks).toBe(1)
        expect(promptCalls).toBe(0)
      } finally {
        await adapter.dispose()
      }
    }

    // 3. session/resume MCP preload gate: retries once after closing broken resumed session, succeeds on 2nd resume
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-mcp-gate-3-'))
      dirs.push(cacheDir)
      const store = createFileSessionStore(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'reply 1' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } })
      const route = routeFingerprint({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
      })
      const chatKey = reusableSessionKey({ sessionId: 'conv-resume-gate' as never })!
      store.set(chatKey, {
        sessionId: 'acp-resumed-1',
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        route,
        updatedAt: Date.now(),
      })
      let resumeCalls = 0
      let closeCalls = 0
      let promptCalls = 0
      let handlers: AgentLinkHandlers | undefined

      const link = {
        closed: false,
        initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
        supportsSystemPromptAppend: () => false,
        supportsResumeSession: () => true,
        supportsForkSession: () => false,
        resumeSession: async (p: Parameters<AgentLink['resumeSession']>[0]) => {
          resumeCalls += 1
          if (resumeCalls === 2) await listMcpTools(p.mcpServers ?? [])
          return { sessionId: p.sessionId, configOptions: configOptionsFor('gemini-4-neon', 'medium') }
        },
        setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'medium') }),
        setMode: async () => ({}),
        closeSession: async () => {
          closeCalls += 1
        },
        cancel: async () => undefined,
        prompt: async (p: { sessionId: string }) => {
          promptCalls += 1
          handlers?.onSessionUpdate?.({
            sessionId: p.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed ok' } },
          })
          return { stopReason: 'end_turn' as const }
        },
        close: async () => undefined,
      } as unknown as AgentLink

      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        sessionStore: store,
        verifyMcpPreload: true,
        getLink: async (h) => {
          handlers = h
          return link
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })

      try {
        for await (const _chunk of adapter.stream({
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          sessionId: 'conv-resume-gate' as never,
          messages: [u1, a1, u2],
          tools: [tool],
        })) {
          // drain
        }
        expect(resumeCalls).toBe(2)
        expect(closeCalls).toBe(1)
        expect(promptCalls).toBe(1)
      } finally {
        await adapter.dispose()
        await store.close()
      }
    }
  })

  it('classifies empty upstream model catalog + MCP fail-closed (httpReq=0) as retryable TRANSPORT with cooldown-guarded retirement across new, resume, no-tool, and stale-cache paths', async () => {
    const modeOnlyConfigOptions: SessionConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }],
      },
    ]
    const tool = { name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } }
    const listMcpTools = async (mcpServers: Parameters<AgentLink['newSession']>[0]['mcpServers']): Promise<void> => {
      const srv = mcpServers[0]
      if (!srv || !('type' in srv) || srv.type !== 'http') throw new Error('missing http mcp server')
      const client = new Client({ name: 'test-preload-recover', version: '1.0.0' })
      await client.connect(
        new StreamableHTTPClientTransport(new URL(srv.url), {
          requestInit: { headers: Object.fromEntries(srv.headers.map((h) => [h.name, h.value])) },
        }),
      )
      await client.listTools()
      await client.close()
    }

    // 1. session/new with tools: empty model catalog + httpReq=0 -> no 0ms same-link retry, retires once within cooldown, throws retryable TRANSPORT
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-upstream-transport-1-'))
      dirs.push(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const cleanedEphemeral: string[] = []
      let newCalls = 0
      let retiredLinks = 0
      let promptCalls = 0
      let linkSeq = 0
      let activeLink!: AgentLink

      const makeOfflineLink = (id: number): AgentLink =>
        ({
          closed: false,
          initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
          supportsSystemPromptAppend: () => false,
          supportsResumeSession: () => true,
          supportsForkSession: () => false,
          newSession: async () => {
            newCalls += 1
            return { sessionId: `offline-${id}-${newCalls}`, configOptions: modeOnlyConfigOptions }
          },
          setConfigOption: async () => ({ configOptions: modeOnlyConfigOptions }),
          setMode: async () => ({}),
          closeSession: async () => undefined,
          cancel: async () => undefined,
          prompt: async () => {
            promptCalls += 1
            return { stopReason: 'end_turn' as const }
          },
          close: async () => undefined,
        }) as unknown as AgentLink

      activeLink = makeOfflineLink(++linkSeq)
      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        verifyMcpPreload: true,
        upstreamUnavailableCooldownMs: 60_000,
        getLink: async () => activeLink,
        recycleLink: async () => undefined,
        retireLink: async (link) => {
          if (link === activeLink) {
            retiredLinks += 1
            activeLink = makeOfflineLink(++linkSeq)
            return true
          }
          return false
        },
        onEphemeralSessionClosed: (sid) => cleanedEphemeral.push(sid),
        readSettings: () => ({ idleRecycleMs: 0 }),
      })

      try {
        // First failure: fails fast in 1 session/new (no futile same-link retry), retires link once, throws TRANSPORT
        let caught1: unknown
        try {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            sessionId: 'conv-offline-1' as never,
            messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
            tools: [tool],
          })) {
            // drain
          }
        } catch (err) {
          caught1 = err
        }
        expect(caught1).toBeInstanceOf(LlmError)
        expect((caught1 as LlmError).code).toBe(AGY_ADAPTER_ERROR.TRANSPORT)
        expect((caught1 as LlmError).message).toContain('loadCodeAssist')
        expect((caught1 as LlmError).message).toContain('httpReq=0')
        expect(newCalls).toBe(1)
        expect(retiredLinks).toBe(1)
        expect(promptCalls).toBe(0)
        expect(cleanedEphemeral).toEqual(['offline-1-1'])

        // Second failure within cooldown: throws TRANSPORT without storm-retiring the newly started link
        let caught2: unknown
        try {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            sessionId: 'conv-offline-1' as never,
            messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
            tools: [tool],
          })) {
            // drain
          }
        } catch (err) {
          caught2 = err
        }
        expect(caught2).toBeInstanceOf(LlmError)
        expect((caught2 as LlmError).code).toBe(AGY_ADAPTER_ERROR.TRANSPORT)
        expect(newCalls).toBe(2)
        expect(retiredLinks).toBe(1)
        expect(promptCalls).toBe(0)
      } finally {
        await adapter.dispose()
      }
    }

    // 2. session/resume during outage: throws TRANSPORT (not SESSION_UNRECOVERABLE), keeps persisted mapping, and resumes cleanly on retry
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-upstream-transport-resume-'))
      dirs.push(cacheDir)
      const store = createFileSessionStore(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'reply 1' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } })
      const route = routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon' })
      const chatKey = reusableSessionKey({ sessionId: 'conv-resume-offline' as never })!
      store.set(chatKey, {
        sessionId: 'acp-resumed-offline',
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        route,
        updatedAt: Date.now(),
      })

      let resumeCalls = 0
      let newCalls = 0
      let retiredLinks = 0
      let online = false
      let handlers: AgentLinkHandlers | undefined
      let activeLink!: AgentLink

      const makeResumeLink = (): AgentLink =>
        ({
          closed: false,
          initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
          supportsSystemPromptAppend: () => false,
          supportsResumeSession: () => true,
          supportsForkSession: () => false,
          newSession: async () => {
            newCalls += 1
            return { sessionId: 'unexpected-new', configOptions: configOptionsFor('gemini-4-neon', 'medium') }
          },
          resumeSession: async (p: Parameters<AgentLink['resumeSession']>[0]) => {
            resumeCalls += 1
            if (!online) return { sessionId: p.sessionId, configOptions: modeOnlyConfigOptions }
            await listMcpTools(p.mcpServers ?? [])
            return { sessionId: p.sessionId, configOptions: configOptionsFor('gemini-4-neon', 'medium') }
          },
          setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'medium') }),
          setMode: async () => ({}),
          closeSession: async () => undefined,
          cancel: async () => undefined,
          prompt: async (p: { sessionId: string }) => {
            handlers?.onSessionUpdate?.({
              sessionId: p.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered ok' } },
            })
            return { stopReason: 'end_turn' as const }
          },
          close: async () => undefined,
        }) as unknown as AgentLink

      activeLink = makeResumeLink()
      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        sessionStore: store,
        verifyMcpPreload: true,
        getLink: async (h) => {
          handlers = h
          return activeLink
        },
        recycleLink: async () => undefined,
        retireLink: async (link) => {
          if (link === activeLink) {
            retiredLinks += 1
            activeLink = makeResumeLink()
            return true
          }
          return false
        },
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })

      try {
        let caught: unknown
        try {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            sessionId: 'conv-resume-offline' as never,
            messages: [u1, a1, u2],
            tools: [tool],
          })) {
            // drain
          }
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(LlmError)
        expect((caught as LlmError).code).toBe(AGY_ADAPTER_ERROR.TRANSPORT)
        expect(retiredLinks).toBe(1)
        expect((await store.get(chatKey))?.sessionId).toBe('acp-resumed-offline')

        // Network recovers before DSH retry: resumes the original ACP session without cold replay
        online = true
        for await (const _chunk of adapter.stream({
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          sessionId: 'conv-resume-offline' as never,
          messages: [u1, a1, u2],
          tools: [tool],
        })) {
          // drain
        }
        expect(resumeCalls).toBe(2)
        expect(newCalls).toBe(0)
      } finally {
        await adapter.dispose()
        await store.close()
      }
    }

    // 3. No-tool turn during outage: throws TRANSPORT instead of non-retryable AGY_NO_MODEL_SELECTOR
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-upstream-transport-notool-'))
      dirs.push(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const link = {
        closed: false,
        initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
        supportsSystemPromptAppend: () => false,
        supportsResumeSession: () => true,
        supportsForkSession: () => false,
        newSession: async () => ({ sessionId: 'offline-notool-1', configOptions: modeOnlyConfigOptions }),
        setConfigOption: async () => ({ configOptions: modeOnlyConfigOptions }),
        setMode: async () => ({}),
        closeSession: async () => undefined,
        cancel: async () => undefined,
        prompt: async () => ({ stopReason: 'end_turn' as const }),
        close: async () => undefined,
      } as unknown as AgentLink

      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        getLink: async () => link,
        recycleLink: async () => undefined,
        readSettings: () => ({ idleRecycleMs: 0 }),
      })

      try {
        let caught: unknown
        try {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            sessionId: 'conv-offline-notool' as never,
            messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
            tools: [],
          })) {
            // drain
          }
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(LlmError)
        expect((caught as LlmError).code).toBe(AGY_ADAPTER_ERROR.TRANSPORT)
      } finally {
        await adapter.dispose()
      }
    }

    // 4. Warm-model-cache old link fails MCP preload -> retires -> cold fresh link hits empty catalog + httpReq=0 -> transitions cleanly to TRANSPORT
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-upstream-transport-transition-'))
      dirs.push(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      let linkSeq = 0
      let retiredLinks = 0
      let activeLink!: AgentLink

      const makeTransitionLink = (id: number): AgentLink =>
        ({
          closed: false,
          initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
          supportsSystemPromptAppend: () => false,
          supportsResumeSession: () => true,
          supportsForkSession: () => false,
          newSession: async () => ({
            sessionId: `trans-${id}`,
            // Old link #1 has stale cached model list; fresh link #2 has empty catalog during outage
            configOptions: id === 1 ? configOptionsFor('gemini-4-neon', 'medium') : modeOnlyConfigOptions,
          }),
          setConfigOption: async () => ({ configOptions: modeOnlyConfigOptions }),
          setMode: async () => ({}),
          closeSession: async () => undefined,
          cancel: async () => undefined,
          prompt: async () => ({ stopReason: 'end_turn' as const }),
          close: async () => undefined,
        }) as unknown as AgentLink

      activeLink = makeTransitionLink(++linkSeq)
      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        verifyMcpPreload: true,
        getLink: async () => activeLink,
        recycleLink: async () => undefined,
        retireLink: async (link) => {
          if (link === activeLink) {
            retiredLinks += 1
            activeLink = makeTransitionLink(++linkSeq)
            return true
          }
          return false
        },
        readSettings: () => ({ idleRecycleMs: 0 }),
      })

      try {
        let caught: unknown
        try {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            sessionId: 'conv-transition' as never,
            messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
            tools: [tool],
          })) {
            // drain
          }
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(LlmError)
        expect((caught as LlmError).code).toBe(AGY_ADAPTER_ERROR.TRANSPORT)
        expect(retiredLinks).toBe(1)
      } finally {
        await adapter.dispose()
      }
    }
  })

  it('keeps shared acp-server alive during concurrent in-flight session/resume when a background session/new retires the link, awaits session/close before retiring, and drains once both settle', async () => {
    const modeOnlyConfigOptions: SessionConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'default',
        options: [{ value: 'default', name: 'Default' }],
      },
    ]
    const initResult = {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, fork: {} },
        mcpCapabilities: { http: true },
        _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
      authMethods: [],
    }
    const makeFakeSubprocess = (
      onRequest: (
        msg: { id?: number | string; method: string; params?: Record<string, unknown> },
        send: (payload: Record<string, unknown>) => void,
      ) => void,
    ) => {
      const events: string[] = []
      let killedCount = 0
      const subprocess = {
        spawn() {
          const stdin = new PassThrough()
          const stdout = new PassThrough()
          const stderr = new PassThrough()
          let closed = false
          let resolveExit!: () => void
          const exitDone = new Promise<void>((r) => {
            resolveExit = r
          })
          const send = (payload: Record<string, unknown>) => {
            if (closed) return
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`)
          }
          let buf = ''
          stdin.setEncoding('utf8')
          stdin.on('data', (chunk: string) => {
            buf += chunk
            for (;;) {
              const nl = buf.indexOf('\n')
              if (nl === -1) break
              const line = buf.slice(0, nl).trim()
              buf = buf.slice(nl + 1)
              if (!line) continue
              const msg = JSON.parse(line) as {
                id?: number | string
                method: string
                params?: Record<string, unknown>
              }
              events.push(`recv:${msg.method}`)
              if (msg.method === 'initialize') {
                send({ id: msg.id, result: initResult })
              } else if (msg.method === 'session/close') {
                send({ id: msg.id, result: {} })
              } else {
                onRequest(msg, send)
              }
            }
          })
          const terminate = (signal = 'SIGTERM') => {
            if (closed) return
            closed = true
            killedCount += 1
            events.push(`killed:${signal}`)
            stdout.end()
            stderr.end()
            resolveExit()
          }
          return {
            pid: 91001,
            stdin,
            stdout,
            stderr,
            terminate: async () => terminate('SIGTERM'),
            kill: () => terminate('SIGKILL'),
            waitForExit: async () => {
              await exitDone
              return true
            },
          } as unknown as SubprocessHandle
        },
      } as unknown as SubprocessRuntime
      return { subprocess, events, getKilledCount: () => killedCount }
    }

    // 1. 并发场景 A：后台 timeline-report 先返回空模型目录触发 retireLink；
    //    主对话 session/resume 仍在途，isLinkBusy 必须为 true，不得误杀共享进程；
    //    主对话随后亦拿到空模型目录时，两者均归类为可重试 TRANSPORT，且在全部收尾后优雅回收旧进程。
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-concurrent-retire-a-'))
      dirs.push(cacheDir)
      const store = createFileSessionStore(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const tokenDir = join(cacheDir, '.gemini', 'antigravity-cli')
      mkdirSync(tokenDir, { recursive: true })
      writeFileSync(join(tokenDir, 'antigravity-oauth-token'), 'test-token\n')
      const account: ResolvedAccount = { id: 'acc-1', alias: 'acc-1', revision: 1, home: cacheDir, dir: cacheDir }
      const u1 = createUserMessage({ content: [{ type: 'text', text: '发版' }], source: { kind: 'user' } })
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'v2.4.7 已发版' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: '继续排查' }], source: { kind: 'user' } })
      const chatKey = reusableSessionKey({ sessionId: 'conv-concurrent-a' as never })!
      store.set(chatKey, {
        sessionId: '239993f3-7b3d-479b-99db-d24a2bc3acaf',
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon' }),
        updatedAt: Date.now(),
      })

      let resumeStartedResolve!: () => void
      const resumeStarted = new Promise<void>((r) => {
        resumeStartedResolve = r
      })
      let bgNewStartedResolve!: () => void
      const bgNewStarted = new Promise<void>((r) => {
        bgNewStartedResolve = r
      })
      let replyResume!: () => void
      let replyBgNew!: () => void

      const { subprocess, events, getKilledCount } = makeFakeSubprocess((msg, send) => {
        if (msg.method === 'session/resume') {
          replyResume = () => {
            send({ id: msg.id, result: { configOptions: modeOnlyConfigOptions } })
          }
          resumeStartedResolve()
        } else if (msg.method === 'session/new') {
          replyBgNew = () => {
            send({
              id: msg.id,
              result: { sessionId: 'bg-ephemeral-1', configOptions: modeOnlyConfigOptions },
            })
          }
          bgNewStartedResolve()
        }
      })

      let adapterRef: AntigravityAcpAdapter | undefined
      const runtime = new AcpRuntimeManager({
        subprocess,
        readConfig: () => ({ agyCliPath: process.execPath, requestTimeoutMs: 5_000, handshakeTimeoutMs: 5_000 }),
        resolveAccount: () => account,
        disableManagedAgent: true,
        disableIsolatedCliSettings: true,
        checkLowIntegrity: async () => false,
        isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
      })
      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        sessionStore: store,
        getLink: (h, sig) => runtime.getLink(h, sig),
        recycleLink: (link) => runtime.recycle(link),
        retireLink: (link) => runtime.retireLink(link),
        onLinkIdle: () => {
          void runtime.drainRetired().catch(() => undefined)
        },
        resolveAccount: () => account,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      adapterRef = adapter

      try {
        const mainChatPromise = (async () => {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            sessionId: 'conv-concurrent-a' as never,
            messages: [u1, a1, u2],
          })) {
            // drain
          }
        })().catch((e) => e)
        const bgPromise = (async () => {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            purpose: 'timeline-report',
            sessionId: 'conv-concurrent-a' as never,
            messages: [createUserMessage({ content: [{ type: 'text', text: 'report' }], source: { kind: 'user' } })],
          })) {
            // drain
          }
        })().catch((e) => e)

        await Promise.all([resumeStarted, bgNewStarted])
        const sharedLink = await runtime.getLink({})
        expect(adapter.isLinkBusy(sharedLink)).toBe(true)

        // 后台先拿到空目录并触发 retireLink：必须先完成 session/close，且绝不能杀死仍在途的共享进程
        replyBgNew()
        const bgErr = await bgPromise
        expect(bgErr).toBeInstanceOf(LlmError)
        expect((bgErr as LlmError).code).toBe(AGY_ADAPTER_ERROR.TRANSPORT)
        expect(events).toContain('recv:session/close')
        expect(getKilledCount()).toBe(0)
        expect(adapter.isLinkBusy(sharedLink)).toBe(true)

        // 主对话随后收到空目录 -> 也归类为 TRANSPORT（绝不误报 AGY_SESSION_UNRECOVERABLE）
        replyResume()
        const mainErr = await mainChatPromise
        expect(mainErr).toBeInstanceOf(LlmError)
        expect((mainErr as LlmError).code).toBe(AGY_ADAPTER_ERROR.TRANSPORT)

        // 两者均结束后链路归零，已退位旧进程被优雅回收，且 session/close 先于 SIGTERM
        await new Promise((r) => setTimeout(r, 20))
        expect(adapter.isLinkBusy(sharedLink)).toBe(false)
        expect(getKilledCount()).toBe(1)
        expect(events.indexOf('recv:session/close')).toBeLessThan(events.indexOf('killed:SIGTERM'))
        const persisted = await store.get(chatKey)
        expect(persisted?.sessionId).toBe('239993f3-7b3d-479b-99db-d24a2bc3acaf')
        expect(persisted?.resetPending).toBeUndefined()
      } finally {
        await adapter.dispose()
        await runtime.dispose()
        await store.close()
      }
    }

    // 2. 并发场景 B：已退位链路上的主对话 session/resume 若成功返回，交接至 PromptTurn 期间零空窗不被误杀，
    //    完整跑完回合后才由 onLinkIdle 回收已退位进程。
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-concurrent-retire-b-'))
      dirs.push(cacheDir)
      const store = createFileSessionStore(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const tokenDir = join(cacheDir, '.gemini', 'antigravity-cli')
      mkdirSync(tokenDir, { recursive: true })
      writeFileSync(join(tokenDir, 'antigravity-oauth-token'), 'test-token\n')
      const account: ResolvedAccount = { id: 'acc-1', alias: 'acc-1', revision: 1, home: cacheDir, dir: cacheDir }
      const u1 = createUserMessage({ content: [{ type: 'text', text: 't1' }], source: { kind: 'user' } })
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'r1' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 't2' }], source: { kind: 'user' } })
      const chatKey = reusableSessionKey({ sessionId: 'conv-concurrent-b' as never })!
      store.set(chatKey, {
        sessionId: 'acp-handoff-ok',
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon' }),
        updatedAt: Date.now(),
      })

      let resumeStartedResolve!: () => void
      const resumeStarted = new Promise<void>((r) => {
        resumeStartedResolve = r
      })
      let bgNewStartedResolve!: () => void
      const bgNewStarted = new Promise<void>((r) => {
        bgNewStartedResolve = r
      })
      let replyResume!: () => void
      let replyBgNew!: () => void

      const { subprocess, getKilledCount } = makeFakeSubprocess((msg, send) => {
        if (msg.method === 'session/resume') {
          replyResume = () => {
            send({ id: msg.id, result: { configOptions: configOptionsFor('gemini-4-neon', 'medium') } })
          }
          resumeStartedResolve()
        } else if (msg.method === 'session/new') {
          replyBgNew = () => {
            send({
              id: msg.id,
              result: { sessionId: 'bg-ephemeral-2', configOptions: modeOnlyConfigOptions },
            })
          }
          bgNewStartedResolve()
        } else if (msg.method === 'session/set_mode') {
          send({ id: msg.id, result: {} })
        } else if (msg.method === 'session/set_config_option') {
          send({ id: msg.id, result: { configOptions: configOptionsFor('gemini-4-neon', 'medium') } })
        } else if (msg.method === 'session/prompt') {
          send({
            method: 'session/update',
            params: {
              sessionId: 'acp-handoff-ok',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'handoff ok' } },
            },
          })
          send({ id: msg.id, result: { stopReason: 'end_turn' } })
        }
      })

      let adapterRef: AntigravityAcpAdapter | undefined
      const runtime = new AcpRuntimeManager({
        subprocess,
        readConfig: () => ({ agyCliPath: process.execPath, requestTimeoutMs: 5_000, handshakeTimeoutMs: 5_000 }),
        resolveAccount: () => account,
        disableManagedAgent: true,
        disableIsolatedCliSettings: true,
        checkLowIntegrity: async () => false,
        isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
      })
      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        sessionStore: store,
        getLink: (h, sig) => runtime.getLink(h, sig),
        recycleLink: (link) => runtime.recycle(link),
        retireLink: (link) => runtime.retireLink(link),
        onLinkIdle: () => {
          void runtime.drainRetired().catch(() => undefined)
        },
        resolveAccount: () => account,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      adapterRef = adapter

      try {
        const mainChatPromise = (async () => {
          let text = ''
          for await (const chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            sessionId: 'conv-concurrent-b' as never,
            messages: [u1, a1, u2],
          })) {
            if (chunk.type === 'text-delta') text += chunk.text
          }
          return text
        })()
        const bgPromise = (async () => {
          for await (const _chunk of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-4-neon',
            purpose: 'timeline-report',
            sessionId: 'conv-concurrent-b' as never,
            messages: [createUserMessage({ content: [{ type: 'text', text: 'report' }], source: { kind: 'user' } })],
          })) {
            // drain
          }
        })().catch((e) => e)

        await Promise.all([resumeStarted, bgNewStarted])
        replyBgNew()
        await bgPromise
        expect(getKilledCount()).toBe(0)

        replyResume()
        expect(await mainChatPromise).toBe('handoff ok')
        await new Promise((r) => setTimeout(r, 20))
        expect(getKilledCount()).toBe(1)
      } finally {
        await adapter.dispose()
        await runtime.dispose()
        await store.close()
      }
    }
  })

  it('gives session/new a 60s cold-boot timeout budget and maps transient link closed / timeout errors across openNew, resume, and reuse into DSH-retryable TRANSPORT / TIMEOUT while preserving user abort and sessions.json', async () => {
    const defaultRetry = resolveRetryPolicy(undefined, 'retryPolicy')
    expect(defaultRetry.mode).toBe('normal')
    const retryableCodes = defaultRetry.mode === 'normal' ? defaultRetry.retryableCodes : []
    expect(retryableCodes).toContain(AGY_ADAPTER_ERROR.TIMEOUT)
    expect(retryableCodes).toContain(AGY_ADAPTER_ERROR.TRANSPORT)

    // 1. openNew: 传给 link.newSession 的 timeoutMs 为 60_000ms（大于 agy 30.3s 冷启动），
    //    超时映射为 TIMEOUT，断链映射为 TRANSPORT，用户主动取消仍为 ABORTED
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-opennew-transient-'))
      dirs.push(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const observedTimeouts: Array<number | undefined> = []
      let mode: 'timeout' | 'closed' | 'abort' = 'timeout'
      const fakeLink = {
        closed: false,
        initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
        supportsSystemPromptAppend: () => false,
        supportsResumeSession: () => true,
        supportsForkSession: () => false,
        newSession: async (_req: unknown, opts?: { timeoutMs?: number; signal?: AbortSignal }) => {
          observedTimeouts.push(opts?.timeoutMs)
          if (mode === 'timeout') {
            throw new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, 'ACP 请求超时（60000ms）: session/new')
          }
          if (mode === 'closed') {
            throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 链路已关闭')
          }
          return await new Promise<never>((_resolve, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => reject(new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, 'ACP 请求被中止: session/new')),
              { once: true },
            )
          })
        },
        closeSession: async () => undefined,
        close: async () => undefined,
      } as unknown as AgentLink

      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        getLink: async () => fakeLink,
        recycleLink: async () => undefined,
        readSettings: () => ({ idleRecycleMs: 0, promptTimeoutMs: 1_800_000 }),
      })

      try {
        const msg = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })

        mode = 'timeout'
        await expect(
          (async () => {
            for await (const _ of adapter.stream({
              provider: 'antigravity-acp',
              model: 'gemini-helium',
              sessionId: 'conv-open-timeout' as never,
              messages: [msg],
            })) {
              // drain
            }
          })(),
        ).rejects.toMatchObject({ code: AGY_ADAPTER_ERROR.TIMEOUT })
        expect(observedTimeouts[0]).toBe(DEFAULT_SESSION_OPEN_TIMEOUT_MS)
        expect(DEFAULT_SESSION_OPEN_TIMEOUT_MS).toBe(60_000)

        mode = 'closed'
        await expect(
          (async () => {
            for await (const _ of adapter.stream({
              provider: 'antigravity-acp',
              model: 'gemini-helium',
              sessionId: 'conv-open-closed' as never,
              messages: [msg],
            })) {
              // drain
            }
          })(),
        ).rejects.toMatchObject({ code: AGY_ADAPTER_ERROR.TRANSPORT })

        // 在途 session/new 期间用户主动取消必须抛 ABORTED（绝不可被改判为可重试 TIMEOUT）
        mode = 'abort'
        const ac = new AbortController()
        const abortStream = (async () => {
          for await (const _ of adapter.stream({
            provider: 'antigravity-acp',
            model: 'gemini-helium',
            sessionId: 'conv-open-abort' as never,
            messages: [msg],
            signal: ac.signal,
          })) {
            // drain
          }
        })()
        await new Promise((r) => setTimeout(r, 10))
        ac.abort(new Error('user stop'))
        await expect(abortStream).rejects.toMatchObject({ code: AGY_ABORTED_CODE })
      } finally {
        await adapter.dispose()
      }
    }

    // 2. resume: 遭遇 LINK_CLOSED / REQUEST_TIMEOUT 时映射为 TRANSPORT / TIMEOUT（绝不误报 AGY_SESSION_UNRECOVERABLE），
    //    且保留持久化映射供重试直接接回原会话。
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-resume-transient-'))
      dirs.push(cacheDir)
      const store = createFileSessionStore(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const u1 = createUserMessage({ content: [{ type: 'text', text: 't1' }], source: { kind: 'user' } })
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'r1' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 't2' }], source: { kind: 'user' } })
      const chatKey = reusableSessionKey({ sessionId: 'conv-resume-transient' as never })!
      store.set(chatKey, {
        sessionId: 'acp-keep-intact',
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon' }),
        updatedAt: Date.now(),
      })

      let phase: 'closed' | 'timeout' | 'ok' = 'closed'
      let handlers: AgentLinkHandlers | undefined
      const fakeLink = {
        closed: false,
        initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
        supportsSystemPromptAppend: () => false,
        supportsResumeSession: () => true,
        supportsForkSession: () => false,
        resumeSession: async (p: { sessionId: string }) => {
          if (phase === 'closed') throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 链路已关闭')
          if (phase === 'timeout') {
            throw new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, 'ACP 请求超时（120000ms）: session/resume')
          }
          return { sessionId: p.sessionId, configOptions: configOptionsFor('gemini-4-neon', 'medium') }
        },
        setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'medium') }),
        setMode: async () => ({}),
        closeSession: async () => undefined,
        cancel: async () => undefined,
        prompt: async (p: { sessionId: string }) => {
          handlers?.onSessionUpdate?.({
            sessionId: p.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed ok' } },
          })
          return { stopReason: 'end_turn' as const }
        },
        close: async () => undefined,
      } as unknown as AgentLink

      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        sessionStore: store,
        getLink: async (h) => {
          handlers = h
          return fakeLink
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })

      try {
        const opts: GenerateOptions = {
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          sessionId: 'conv-resume-transient' as never,
          messages: [u1, a1, u2],
        }
        phase = 'closed'
        await expect(
          (async () => {
            for await (const _ of adapter.stream(opts)) {
              // drain
            }
          })(),
        ).rejects.toMatchObject({ code: AGY_ADAPTER_ERROR.TRANSPORT })
        expect((await store.get(chatKey))?.resetPending).toBeUndefined()

        phase = 'timeout'
        await expect(
          (async () => {
            for await (const _ of adapter.stream(opts)) {
              // drain
            }
          })(),
        ).rejects.toMatchObject({ code: AGY_ADAPTER_ERROR.TIMEOUT })
        expect((await store.get(chatKey))?.resetPending).toBeUndefined()

        phase = 'ok'
        let text = ''
        for await (const chunk of adapter.stream(opts)) {
          if (chunk.type === 'text-delta') text += chunk.text
        }
        expect(text).toBe('resumed ok')
      } finally {
        await adapter.dispose()
        await store.close()
      }
    }

    // 3. reuse 阶段 session/set_config_option 遭遇 LINK_CLOSED 时映射为 TRANSPORT、丢弃死内存句柄但保留磁盘映射，
    //    下一轮重试可经 session/resume 无缝接回原会话。
    {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-reuse-transient-'))
      dirs.push(cacheDir)
      const store = createFileSessionStore(cacheDir)
      const catalog = new CatalogStore({ cacheDir })
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } })
      let handlers: AgentLinkHandlers | undefined
      let setConfigCalls = 0
      let resumeCalls = 0
      let activeLink: AgentLink
      const makeLink = (failConfigWithClosed: boolean): AgentLink =>
        ({
          closed: false,
          initializeResponse: { agentCapabilities: { mcpCapabilities: { http: true } } },
          supportsSystemPromptAppend: () => false,
          supportsResumeSession: () => true,
          supportsForkSession: () => false,
          newSession: async () => ({
            sessionId: 'acp-reuse-1',
            configOptions: configOptionsFor('gemini-4-neon', 'medium'),
          }),
          resumeSession: async (p: { sessionId: string }) => {
            resumeCalls += 1
            return { sessionId: p.sessionId, configOptions: configOptionsFor('gemini-4-neon', 'high') }
          },
          setConfigOption: async () => {
            setConfigCalls += 1
            if (failConfigWithClosed) {
              throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 链路已关闭')
            }
            return { configOptions: configOptionsFor('gemini-4-neon', 'high') }
          },
          setMode: async () => ({}),
          closeSession: async () => undefined,
          cancel: async () => undefined,
          prompt: async (p: { sessionId: string }) => {
            handlers?.onSessionUpdate?.({
              sessionId: p.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
            })
            return { stopReason: 'end_turn' as const }
          },
          close: async () => undefined,
        }) as unknown as AgentLink

      activeLink = makeLink(true)
      const adapter = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog,
        sessionStore: store,
        getLink: async (h) => {
          handlers = h
          return activeLink
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })

      try {
        // 首轮建立 live 会话（medium）
        for await (const _ of adapter.stream({
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          reasoningEffort: ReasoningEffortId('medium'),
          sessionId: 'conv-reuse-transient' as never,
          messages: [u1],
        })) {
          // drain
        }
        const a1 = createAssistantMessage({
          content: [{ type: 'text', text: 'ok' }],
          source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
        })
        // 第 2 轮切档位（high）在 reuse set_config_option 时断链 -> TRANSPORT + 丢弃死 live 句柄保留磁盘映射
        await expect(
          (async () => {
            for await (const _ of adapter.stream({
              provider: 'antigravity-acp',
              model: 'gemini-4-neon',
              reasoningEffort: ReasoningEffortId('high'),
              sessionId: 'conv-reuse-transient' as never,
              messages: [u1, a1, u2],
            })) {
              // drain
            }
          })(),
        ).rejects.toMatchObject({ code: AGY_ADAPTER_ERROR.TRANSPORT })
        expect(setConfigCalls).toBe(1)

        // 重试时换上健康链路，直接经 session/resume 接回原会话
        activeLink = makeLink(false)
        let text = ''
        for await (const chunk of adapter.stream({
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          reasoningEffort: ReasoningEffortId('high'),
          sessionId: 'conv-reuse-transient' as never,
          messages: [u1, a1, u2],
        })) {
          if (chunk.type === 'text-delta') text += chunk.text
        }
        expect(text).toBe('ok')
        expect(resumeCalls).toBe(1)
      } finally {
        await adapter.dispose()
        await store.close()
      }
    }
  })
})
