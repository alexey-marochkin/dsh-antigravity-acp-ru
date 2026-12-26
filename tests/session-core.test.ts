/**
 * 会话核心纯逻辑与持久化回归测试（零 mock / 零假 ACP agent）。
 *
 * 所有涉及真实 ACP 进程、MCP 桥、工具续轮、取消宽限、多账号切换与并发的端到端测试
 * 均在 `tests/real-session-core.test.ts` 中使用本机真实 `agy acp` 与真实凭据运行。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ReasoningEffortId,
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ContentBlock, GenerateOptions, RequestMessage, ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { AntigravityAcpAdapter, classifyTurnOutcome } from '../src/session/adapter.js'
import { CatalogStore, defaultContextWindowFor } from '../src/session/catalog-store.js'
import { applySessionSelection, findModelSelector, findThoughtLevelSelector, normalizeEffort } from '../src/session/model-router.js'
import { describePermissionRequest, parsePermissionHandoff } from '../src/session/permission.js'
import { SessionCoordinator, evaluateRecordContinuity } from '../src/session/session-coordinator.js'
import {
  ContinuationState,
  ROUTE_FINGERPRINT_VERSION,
  outputHash,
  prefixHash,
  prefixMatches,
  rotateContinuation,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
} from '../src/session/session-reuse.js'
import { createFileSessionStore, pruneSessionMap, readSessionMap, writeSessionMap } from '../src/session/session-store.js'
import {
  buildFullPrompt,
  hasPriorConversation,
  hasPriorProviderConversation,
  lastAssistantFromOtherProvider,
  parsePromptTranscript,
} from '../src/session/transcript.js'
import { describeUpstreamErrorNotice } from '../src/session/turn-runner.js'
import { normalizeAcpUsage } from '../src/session/usage-accounting.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function configOptionsFor(
  modelId: string,
  effort: 'low' | 'medium' | 'high' | 'xhigh',
  efforts: Array<{ value: string; name: string }> = [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
): SessionConfigOption[] {
  return [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: modelId,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
        { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      ],
    },
    {
      type: 'select',
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      currentValue: effort,
      options: efforts,
    },
  ]
}

describe('v1.0 session core pure invariants (zero mocks)', () => {
  it('session-store persists routeVersion, routeBase, and accountId strictly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-smap-'))
    dirs.push(dir)
    const msg = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const entry = {
      sessionId: 'acp-sess-1',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([msg]),
      outputHash: outputHash([{ type: 'text', text: 'hi' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'acc_work_1',
      updatedAt: Date.now(),
    }
    expect(await writeSessionMap(dir, { 'dsh-1::chat': entry })).toBe(true)
    const reloaded = await readSessionMap(dir)
    expect(reloaded['dsh-1::chat']?.routeVersion).toBe(ROUTE_FINGERPRINT_VERSION)
    expect(reloaded['dsh-1::chat']?.routeBase).toBe(entry.routeBase)
    expect(reloaded['dsh-1::chat']?.accountId).toBe('acc_work_1')

    // 非法 routeBase 或空白 accountId 必须被拒收（不静默接受脏数据）
    await writeSessionMap(dir, { 'dsh-bad-rb::chat': { ...entry, routeBase: 'not-a-hash' } })
    await writeSessionMap(dir, { 'dsh-bad-acc::chat': { ...entry, accountId: '   ' } })
    const checked = await readSessionMap(dir)
    expect(checked['dsh-bad-rb::chat']).toBeUndefined()
    expect(checked['dsh-bad-acc::chat']).toBeUndefined()
  })

  it('ContinuationState ignores dynamic tool additions mid-turn and rotateContinuation advances ledger', () => {
    const toolA: ToolSchema = { name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }
    const toolB: ToolSchema = { name: 'bcdp_click', description: 'click', parameters: { type: 'object', properties: {} } }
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
        createToolResultMessage({ callId: ToolCallId('dsh-tools-1'), content: [{ type: 'text', text: 'ok' }], isError: false }),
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
        createToolResultMessage({ callId: ToolCallId('dsh-tools-2'), content: [{ type: 'text', text: 'clicked' }], isError: false }),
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
    const a1 = createAssistantMessage({ content: [call1], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const tr1 = createToolResultMessage({ callId: ToolCallId('dsh-tools-sys-1'), content: [{ type: 'text', text: '{"timedOut":true}' }], isError: false })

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
    const reply1 = createAssistantMessage({ content: [{ type: 'text', text: 'done' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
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
    expect(evaluateRecordContinuity(record, { ...base, messages: [sysV2, u1, reply1, u2] }, '/work', 'primary'))
      .toEqual({ ok: true, needsConfigUpdate: false })
  })

  it('evaluateRecordContinuity allows in-place effort/model switch without replay, resets on account/cwd/inFlight/compaction, rejects system change', () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'again' }], source: { kind: 'user' } })
    const base = { provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'SYS' }
    const effort = (id: string) => ReasoningEffortId(id)
    const record = {
      sessionId: 'acp-e',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([u1]),
      outputHash: outputHash(a1.content),
      route: routeFingerprint({ ...base, reasoningEffort: effort('high') }),
      routeBase: routeBaseFingerprint(base),
      routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'primary',
    }

    // 1. 仅思考档位变化 → 允许原位复用/resume（免重放），标 needsConfigUpdate: true
    expect(evaluateRecordContinuity(record, { ...base, reasoningEffort: effort('low'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toEqual({ ok: true, needsConfigUpdate: true })
    // 2. 切换账号 → reset-fresh（不跨账号 resume）
    expect(evaluateRecordContinuity(record, { ...base, reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/work', 'acc_2'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 3. 同 provider 切换模型（system 不变）→ 允许原位复用/resume（免重放），标 needsConfigUpdate: true
    expect(evaluateRecordContinuity(record, { ...base, model: 'claude-sonnet-5-5', reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toEqual({ ok: true, needsConfigUpdate: true })
    // 4. 换系统提示 → unrecoverable
    expect(evaluateRecordContinuity(record, { ...base, system: 'OTHER', reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'unrecoverable' })
    // 5. 旧映射同时缺少 routeBase / routeSystem 时保持保守语义
    const legacy = { ...record } as Record<string, unknown>
    delete legacy.routeBase
    delete legacy.routeSystem
    expect(evaluateRecordContinuity(legacy as never, { ...base, reasoningEffort: effort('low'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'unrecoverable' })
    // 6. 工作目录变化 → reset-fresh（换启动目录后不判死老会话）
    expect(evaluateRecordContinuity(record, { ...base, reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/other-work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 7. 上一轮在途中断（inFlight: true）→ reset-fresh（不复用脏会话也不判死）
    expect(evaluateRecordContinuity({ ...record, inFlight: true }, { ...base, reasoningEffort: effort('high'), messages: [u1, a1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })

    // Записи версии 3 могли сохранить каталог под прежним именем моста.
    expect(evaluateRecordContinuity({ ...record, routeVersion: 3 }, { ...base, messages: [u1, a1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })

    const executorFailure = { ...record, outputHash: outputHash([{ type: 'text', text: 'Agent execution error: unexpected end of JSON input' }]) }
    expect(evaluateRecordContinuity(executorFailure, { ...base, messages: [u1, a1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 8. 上下文压缩（/compact）使消息条数 ≤ sentCount 且含 compact-checkpoint → reset-fresh（不得误判死）
    const compactedRecord = { ...record, sentCount: 413 }
    const checkpoint = createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'compact-checkpoint' } as never,
    }) as RequestMessage
    expect(evaluateRecordContinuity(compactedRecord, { ...base, reasoningEffort: effort('high'), messages: [checkpoint, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 无 compact-checkpoint 且条数未增长仍保持 unrecoverable
    expect(evaluateRecordContinuity(compactedRecord, { ...base, reasoningEffort: effort('high'), messages: [u1, u2] }, '/work', 'primary'))
      .toMatchObject({ ok: false, kind: 'unrecoverable' })
  })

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
    const a1 = createAssistantMessage({ content: [{ type: 'text', text: 'ok' }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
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
    expect(missingDecision).toMatchObject({ kind: 'reset-fresh' })
    const afterRestart = new SessionCoordinator('/work', createFileSessionStore(dir))
    const cold = { key: 'sess-1::chat', options: opts, hasPriorHistory: true, resumeEnabled: true, hasValidBridgeScope: () => true }
    expect(await afterRestart.decide(cold)).toMatchObject({ kind: 'reset-fresh' })
    const result = createToolResultMessage({ callId: ToolCallId('t1'), content: [{ type: 'text', text: 'done' }], isError: false })
    expect(await afterRestart.decide({ ...cold, options: { ...opts, messages: [u1, a1, result] } })).toMatchObject({ kind: 'unrecoverable' })
  })

  it('CatalogStore exposes only ACP-declared per-model efforts and ignores non-authoritative currentValue', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-'))
    dirs.push(cacheDir)

    const store = new CatalogStore({ cacheDir, acpVersion: '1.4.0' })
    store.selectAccount({ id: 'example' })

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
    expect(claude.reasoning).toBeUndefined()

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
    expect((await store.resolveModel('antigravity-acp', 'gemini-4-hydrogen')).reasoning?.defaultEffort?.toString()).toBe('xhigh')

    // 从磁盘重新加载缓存后，分模型 thought_level 同样恢复
    await store.flush()
    const reloaded = new CatalogStore({ cacheDir, acpVersion: '1.4.0' })
    reloaded.selectAccount({ id: 'example' })
    expect((await reloaded.resolveModel('antigravity-acp', 'gemini-4-hydrogen')).reasoning?.defaultEffort?.toString()).toBe('xhigh')
  })

  it('rejects a retired model or undeclared effort without selecting a replacement', async () => {
    const input = { configOptions: configOptionsFor('gemini-4-neon', 'medium'), sessionId: 'offline',
      link: { setConfigOption: () => { throw new Error('unexpected ACP request') } } as unknown as Parameters<typeof applySessionSelection>[0]['link'] }
    await expect(applySessionSelection({ ...input, model: 'retired' })).rejects.toMatchObject({
      code: 'AGY_MODEL_SELECTION_MISMATCH', message: expect.stringContaining('другую модель в этом же чате'),
    })
    await expect(applySessionSelection({ ...input, model: 'gemini-4-neon', effort: 'xhigh' })).rejects.toMatchObject({ code: 'AGY_EFFORT_UNSUPPORTED' })
  })

  it('isolates cached snapshots by account and version, ignores stale reads and replaces removed models', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-scope-'))
    dirs.push(cacheDir)
    const options = { cacheDir, acpVersion: '1.5.2' }
    const store = new CatalogStore(options)
    store.selectAccount({ id: 'a', revision: 1 })
    const declared = configOptionsFor('gemini-4-neon', 'medium')
    store.observeConfigOptions(declared)
    await store.flush()
    const reader = new CatalogStore(options)
    reader.selectAccount({ id: 'a', revision: 1 })
    const pending = reader.listAllModels()
    reader.selectAccount({ id: 'b' })
    expect(await pending).toEqual([])
    expect(await reader.listAllModels()).toEqual([])
    reader.selectAccount({ id: 'a', revision: 2 })
    expect((await reader.listAllModels()).map(row => row.id)).toContain('gemini-4-neon')
    const otherVersion = new CatalogStore({ ...options, acpVersion: '1.6.0' })
    otherVersion.selectAccount({ id: 'a' })
    expect(await otherVersion.listAllModels()).toEqual([])
    reader.observeConfigOptions([{ ...declared[0]!, options: [] } as SessionConfigOption])
    expect(await reader.listAllModels()).toEqual([])
    expect(await reader.resolveModel('antigravity-acp', 'gemini-4-neon')).toMatchObject({ id: 'gemini-4-neon', name: 'gemini-4-neon' })
    await reader.flush()
    reader.selectAccount(undefined)
    reader.selectAccount({ id: 'a' })
    expect(await reader.listAllModels()).toEqual([])
  })

  it('CatalogStore returns conservative fallback contextWindow before observation without polluting cache, and prefers observed values', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-ctx-'))
    dirs.push(cacheDir)

    expect(defaultContextWindowFor('gemini-4-neon')).toBe(1_048_576)
    expect(defaultContextWindowFor('claude-sonnet-5-5')).toBe(200_000)
    expect(defaultContextWindowFor('gpt-oss-120b-medium')).toBe(128_000)

    const store = new CatalogStore({ cacheDir, acpVersion: '1.4.0' })
    store.selectAccount({ id: 'example' })
    store.observeConfigOptions(configOptionsFor('gemini-4-neon', 'high'), { authoritative: true })

    // 未跑过真实回合前，resolveModel 仍提供家族保守兜底，避免已有会话切模型被 DSH 压缩检查阻断
    expect((await store.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(1_048_576)
    expect((await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(200_000)
    expect((await store.resolveModel('antigravity-acp', 'gpt-oss-120b-medium')).context?.contextWindow).toBe(128_000)

    // 兜底值不得写入 catalog.json 伪装为实测值
    await store.flush()
    const [file] = readdirSync(join(cacheDir, 'catalogs'))
    const savedBefore = JSON.parse(readFileSync(join(cacheDir, 'catalogs', file!), 'utf8')) as {
      models: Array<{ id: string; contextWindow?: number }>
    }
    expect(savedBefore.models.find((m) => m.id === 'claude-sonnet-5-5')?.contextWindow).toBeUndefined()

    // 一旦收到上游实测 usage_update.size，立刻覆盖兜底并持久化
    store.noteContextWindow('claude-sonnet-5-5', 1_000_000)
    expect((await store.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(1_000_000)
    await store.flush()
    const reloaded = new CatalogStore({ cacheDir, acpVersion: '1.4.0' })
    reloaded.selectAccount({ id: 'example' })
    expect((await reloaded.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(1_000_000)
  })

  it('usage accounting, upstream error notice detection, and model-router pure helpers work accurately', () => {
    expect(normalizeAcpUsage(undefined)).toBeUndefined()
    expect(normalizeAcpUsage({ inputTokens: 1.5, outputTokens: 1, totalTokens: 2 })).toBeUndefined()
    expect(normalizeAcpUsage({ inputTokens: 7, outputTokens: 2, totalTokens: 100, thoughtTokens: 4 }))
      .toEqual({ inputTokens: 7, outputTokens: 2 })
    const final = normalizeAcpUsage({
      inputTokens: 15_000,
      cachedReadTokens: 10_000,
      cachedWriteTokens: 0,
      outputTokens: 320,
      thoughtTokens: 120,
      totalTokens: 25_320,
    })
    expect(final?.outputTokens).toBe(320)
    expect(final?.reasoningTokens).toBe(120)
    expect(final?.cacheReadTokens).toBe(10_000)
    expect(final?.inputTokens).toBe(15_000)
    expect(final!.inputTokens + (final!.cacheReadTokens ?? 0) + (final!.cacheWriteTokens ?? 0) + final!.outputTokens).toBe(final!.totalTokens)

    expect(describeUpstreamErrorNotice('⚠ RESOURCE_EXHAUSTED (code 429): quota', false)).toContain('HTTP 429')
    expect(describeUpstreamErrorNotice('⚠ RESOURCE_EXHAUSTED (code 429): quota', true)).toBeUndefined()

    const opts = configOptionsFor('gemini-4-neon', 'high')
    expect(findModelSelector(opts)?.currentValue).toBe('gemini-4-neon')
    expect(findThoughtLevelSelector(opts)?.currentValue).toBe('high')
    expect(normalizeEffort(ReasoningEffortId('HIGH'))).toBe('high')
  })

  it('распознаёт отдельное сообщение о сбое JSON от ACP 1.5.2, но не цитату и не результат работы с инструментом', () => {
    const notice = 'Agent execution error: unexpected end of JSON input'
    expect(describeUpstreamErrorNotice(`\n${notice}\n`, false)).toContain(notice)
    expect(describeUpstreamErrorNotice(`Причина: ${notice}`, false)).toBeUndefined()
    expect(describeUpstreamErrorNotice(`${notice}\nДальше идёт обычный текст`, false)).toBeUndefined()
    expect(describeUpstreamErrorNotice(notice, true)).toBeUndefined()
  })

  it('releaseConversation preserves persisted mapping by default (live→cold) and only deletes on explicit deletePersisted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-release-'))
    dirs.push(dir)
    const msg = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const entry = {
      sessionId: 'acp-sess-live',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([msg]),
      outputHash: outputHash([{ type: 'text', text: 'hi' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    }
    expect(await writeSessionMap(dir, { 'dsh-keep::chat': entry })).toBe(true)

    const sessionStore = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, acpVersion: '1.4.0' })
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async () => { throw new Error('unused') },
      recycleLink: async () => {},
      sessionStore,
      readSettings: () => ({ resumeSessions: true }),
    })

    // 默认（对应 DSH session/disposed）：不得删除持久化映射
    adapter.releaseConversation('dsh-keep')
    await sessionStore.flush()
    expect((await readSessionMap(dir))['dsh-keep::chat']?.sessionId).toBe('acp-sess-live')

    // 显式要求彻底删除时才从磁盘移除
    adapter.releaseConversation('dsh-keep', { deletePersisted: true })
    await sessionStore.flush()
    expect((await readSessionMap(dir))['dsh-keep::chat']).toBeUndefined()

    await adapter.dispose()
    await sessionStore.close()
  })

  it('handles cross-provider switch, seeded/forked sessions, inFlight crash recovery, SessionStore pre-load delete, and prepareCall idle timer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-audit-fixes-'))
    dirs.push(dir)

    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const foreignA1 = createAssistantMessage({
      content: [{ type: 'text', text: 'from deepseek' }],
      source: { provider: 'deepseek', model: 'deepseek-flash' },
    })
    const agyA1 = createAssistantMessage({
      content: [{ type: 'text', text: 'from agy' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } })

    // 1. 跨 provider 切入 Antigravity：hasPriorConversation=true，但 hasPriorProviderConversation=false
    expect(hasPriorConversation([u1, foreignA1, u2])).toBe(true)
    expect(hasPriorProviderConversation([u1, foreignA1, u2], 'antigravity-acp')).toBe(false)
    expect(hasPriorProviderConversation([u1, agyA1, u2], 'antigravity-acp')).toBe(true)

    // 2. 分叉/种子会话（isSeededSession=true）首轮无映射时走 reset-fresh（含 resumeEnabled=false）
    const store1 = createFileSessionStore(dir)
    const coord1 = new SessionCoordinator('/work', store1)
    const agyOpts: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, agyA1, u2] }
    expect(await coord1.decide({
      key: 'fork-child::chat',
      options: agyOpts,
      hasPriorHistory: true,
      isSeededSession: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
    })).toMatchObject({ kind: 'reset-fresh' })
    expect(await coord1.decide({
      key: 'fork-child::chat',
      options: agyOpts,
      hasPriorHistory: true,
      isSeededSession: true,
      resumeEnabled: false,
      hasValidBridgeScope: () => true,
    })).toMatchObject({ kind: 'reset-fresh' })

    // 3. markInFlightBeforePrompt：prompt 在途发生重启后，新进程读到 inFlight=true 走 reset-fresh 而非无映射
    const dummyLink = { closed: false } as never
    const live = coord1.registerNew({
      key: 'crash-midturn::chat',
      sessionId: 'acp-inflight-1',
      link: dummyLink,
      options: agyOpts,
      systemViaMeta: false,
    })
    await coord1.markInFlightBeforePrompt(live)
    const savedInFlight = (await readSessionMap(dir))['crash-midturn::chat']
    expect(savedInFlight?.inFlight).toBe(true)

    const restartedStore = createFileSessionStore(dir)
    const restartedCoord = new SessionCoordinator('/work', restartedStore)
    expect(await restartedCoord.decide({
      key: 'crash-midturn::chat',
      options: agyOpts,
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
    })).toMatchObject({ kind: 'unrecoverable' })

    // 4. SessionStore.#ensureLoaded() 不得复活首次加载前已 delete() 的旧键
    const entryKeep = {
      sessionId: 'acp-keep',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([u1]),
      outputHash: outputHash([{ type: 'text', text: 'ok' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: '' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: '' }),
      routeSystem: routeSystemFingerprint({ provider: 'antigravity-acp', system: '' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    }
    const dirPreDelete = mkdtempSync(join(tmpdir(), 'agy-predelete-'))
    dirs.push(dirPreDelete)
    await writeSessionMap(dirPreDelete, { 'stale::chat': entryKeep, 'alive::chat': entryKeep })
    const freshStore = createFileSessionStore(dirPreDelete)
    // 在首次 get() / #ensureLoaded() 之前就 delete('stale::chat')
    freshStore.delete('stale::chat')
    expect(await freshStore.get('stale::chat')).toBeUndefined()
    expect((await freshStore.get('alive::chat'))?.sessionId).toBe('acp-keep')
    await freshStore.flush()
    expect((await readSessionMap(dirPreDelete))['stale::chat']).toBeUndefined()
    expect((await readSessionMap(dirPreDelete))['alive::chat']?.sessionId).toBe('acp-keep')
    await freshStore.close()

    // 5. prepareCall 冷启动链路后必须启动空闲回收计时器，即使从未调用 stream()
    let recycled = false
    const fakeLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
    } as never
    const catalog = new CatalogStore({ cacheDir: dir, acpVersion: '1.4.0' })
    const idleAdapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async () => fakeLink,
      recycleLink: async () => { recycled = true },
      canReadImages: () => true,
      readSettings: () => ({ idleRecycleMs: 30 }),
    })
    await idleAdapter.prepareCall('antigravity-acp', 'gemini-4-neon')
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(recycled).toBe(true)

    await idleAdapter.dispose()
    await store1.close()
    await restartedStore.close()
  })

  it('issue #6: switch-back without mapping resets only for explicit foreign last reply; cold replay respects byte budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue6-'))
    dirs.push(dir)
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const agyA1 = createAssistantMessage({
      content: [{ type: 'text', text: 'from agy' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const foreignA2 = createAssistantMessage({
      content: [{ type: 'text', text: 'from deepseek' }],
      source: { provider: 'deepseek', model: 'deepseek-flash' },
    })
    const plainA = { ...agyA1, content: [{ type: 'text', text: 'unknown source' }], source: undefined } as unknown as RequestMessage
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'switch' }], source: { kind: 'user' } })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'back to gemini' }], source: { kind: 'user' } })

    expect(lastAssistantFromOtherProvider([u1, agyA1, u2, foreignA2, u3], 'antigravity-acp')).toBe(true)
    expect(lastAssistantFromOtherProvider([u1, foreignA2, u2, agyA1, u3], 'antigravity-acp')).toBe(false)
    expect(lastAssistantFromOtherProvider([u1, agyA1, u2, plainA, u3], 'antigravity-acp')).toBe(false)

    const coord = new SessionCoordinator('/work', createFileSessionStore(dir))
    const options: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, agyA1, u2, foreignA2, u3] }
    const base = { key: 'switch-back::chat', options, hasPriorHistory: true, hasValidBridgeScope: () => true }
    expect(await coord.decide({ ...base, resumeEnabled: true, lastAssistantForeign: true })).toMatchObject({ kind: 'reset-fresh' })
    expect(await coord.decide({ ...base, resumeEnabled: true, lastAssistantForeign: false })).toMatchObject({ kind: 'reset-fresh' })
    expect(await coord.decide({ ...base, resumeEnabled: false, lastAssistantForeign: true })).toMatchObject({ kind: 'unrecoverable' })

    // 字节预算：短对话不裁剪
    const imageOpts = { supported: false }
    const short = await buildFullPrompt('sys', [u1, agyA1, u3], [], { ...imageOpts, byteBudget: 10_000 })
    expect(parsePromptTranscript(short).entries).toHaveLength(3)

    // 长历史：大段旧工具输出被显式标记省略，两条助手回复与当前请求保留
    const big = 'x'.repeat(40_000)
    const callA = createAssistantMessage({
      content: [{ type: 'text', text: 'calling tool' }, { type: 'tool-call', id: ToolCallId('t1'), name: 'read', input: {} } as never],
      source: { provider: 'deepseek', model: 'deepseek-flash' },
    })
    const toolR = createToolResultMessage({ callId: ToolCallId('t1'), content: [{ type: 'text', text: big }], isError: false })
    const history = [u1, agyA1, u2, callA, toolR, foreignA2, u3]
    let report: unknown
    const blocks = await buildFullPrompt('sys', history, [], { ...imageOpts, byteBudget: 20_000, onBudget: (r) => { report = r } })
    const texts = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : []))
    const joined = texts.join('')
    expect(Buffer.byteLength(joined, 'utf8')).toBeLessThanOrEqual(20_000)
    expect(joined).toContain('более ранний результат инструмента пропущен')
    expect(joined).toContain('from agy')
    expect(joined).toContain('from deepseek')
    expect(texts.at(-1)).toContain('back to gemini')
    expect(report).toMatchObject({ elidedToolResults: 1, droppedMessages: 0 })

    // 仍超出时整条省略最早消息并插入说明，当前请求不丢
    const longA = createAssistantMessage({ content: [{ type: 'text', text: 'y'.repeat(30_000) }], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const trimmed = await buildFullPrompt('sys', [u1, longA, u2, foreignA2, u3], [], { ...imageOpts, byteBudget: 5_000 })
    const trimmedText = trimmed.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
    expect(trimmedText).toContain('более ранних сообщений диалога')
    expect(trimmedText).not.toContain('y'.repeat(100))
    expect(trimmedText).toContain('from deepseek')
    expect(trimmedText).toContain('back to gemini')
  })

  it('prunes sessions.json by maxEntries/TTL and serializes CatalogStore cache writes after disk load', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-prune-cat-'))
    dirs.push(dir)
    const now = Date.now()
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const mkEntry = (id: string, updatedAt: number) => ({
      sessionId: id,
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([u1]),
      outputHash: outputHash([{ type: 'text', text: 'ok' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: '' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: '' }),
      routeSystem: routeSystemFingerprint({ provider: 'antigravity-acp', system: '' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt,
    })

    const pruned = pruneSessionMap(
      {
        expired: mkEntry('s-old', now - 40 * 86_400_000),
        newest: mkEntry('s-new', now),
        mid: mkEntry('s-mid', now - 1_000),
        older: mkEntry('s-older', now - 2_000),
      },
      { maxEntries: 2, ttlMs: 30 * 86_400_000, now },
    )
    expect(Object.keys(pruned)).toEqual(['newest', 'mid'])

    // CatalogStore: 预写磁盘缓存含模型 A 窗口，再新建实例在未显式 load 前写入模型 B 窗口，两者应共存不互相覆盖
    const cat1 = new CatalogStore({ cacheDir: dir, acpVersion: '1.4.0' })
    cat1.selectAccount({ id: 'example' })
    cat1.observeConfigOptions(configOptionsFor('gemini-4-neon', 'high'))
    cat1.noteContextWindow('gemini-4-neon', 500_000)
    await cat1.flush()

    const cat2 = new CatalogStore({ cacheDir: dir, acpVersion: '1.4.0' })
    cat2.selectAccount({ id: 'example' })
    await cat2.listAllModels()
    cat2.noteContextWindow('claude-sonnet-5-5', 250_000)
    await cat2.flush()

    const cat3 = new CatalogStore({ cacheDir: dir, acpVersion: '1.4.0' })
    cat3.selectAccount({ id: 'example' })
    expect((await cat3.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(500_000)
    expect((await cat3.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(250_000)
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
    expect(describePermissionRequest(directReq, { ...ctx, toolNames: ['glob', 'working_directory'] }).programmaticName)
      .toBe('bridge-mcp')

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

    // 旧版 wrapped MCP 格式（含哈希 serverName）仍兼容
    const wrappedReq = {
      sessionId: 'sess-1',
      toolCall: {
        toolCallId: 'call-3',
        name: 'call_mcp_tool',
        kind: 'other' as const,
        title: 'Run glob?',
        _meta: { is_mcp_tool_call: true, mcp: { server: 'dsh-tools_ee5cdb32', tool: 'glob' } },
        rawInput: { arguments: { pattern: '**/*.md' } },
      },
      options,
    }
    expect(parsePermissionHandoff(wrappedReq, ctx)).toEqual({
      name: 'glob',
      arguments: JSON.stringify({ pattern: '**/*.md' }),
    })

    // 必须继续拒绝：原生工具、未知 MCP server、未声明的工具名、错误会话
    expect(parsePermissionHandoff({
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'call-4', name: 'run_command', kind: 'execute', title: 'Run run_command', rawInput: { cmd: 'ls' } },
      options,
    }, ctx)).toBeUndefined()
    expect(parsePermissionHandoff({
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'call-5', name: 'mcp_other-server_glob', kind: 'other', title: 'Run mcp_other-server_glob', rawInput: {} },
      options,
    }, ctx)).toBeUndefined()
    expect(parsePermissionHandoff({
      sessionId: 'sess-1',
      toolCall: { toolCallId: 'call-6', name: 'mcp_dsh-tools_evil_tool', kind: 'other', title: 'Run mcp_dsh-tools_evil_tool', rawInput: {} },
      options,
    }, ctx)).toBeUndefined()
    expect(parsePermissionHandoff({
      sessionId: 'other-sess',
      toolCall: { toolCallId: 'call-7', name: 'mcp_dsh-tools_glob', kind: 'other', title: 'Run mcp_dsh-tools_glob', rawInput: {} },
      options,
    }, ctx)).toBeUndefined()
  })

  it('hot-switches effort and model in-place on live reuse and cross-process resume without replay or defaultEffort pollution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-inplace-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, acpVersion: '1.4.0' })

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
    expect((await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).reasoning?.defaultEffort?.toString()).toBe('high')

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
    expect((await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).reasoning?.defaultEffort?.toString()).toBe('high')

    // Turn 4: 尝试给 claude-opus-5-5 设不支持的 xhigh → 抛 AGY_EFFORT_UNSUPPORTED，但保留原会话与准确状态
    const a3 = createAssistantMessage({ content: b3, source: { provider: 'antigravity-acp', model: 'claude-opus-5-5' } })
    const u4 = createUserMessage({ content: [{ type: 'text', text: 'turn-4' }], source: { kind: 'user' } })
    await expect(run({
      provider: 'antigravity-acp',
      model: 'claude-opus-5-5',
      reasoningEffort: ReasoningEffortId('xhigh'),
      sessionId: sid,
      messages: [u1, a1, u2, a2, u3, a3, u4],
    })).rejects.toThrow(/xhigh/)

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
    expect((await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).reasoning?.defaultEffort?.toString()).toBe('high')

    // sessions.json 已落盘为新 route（gemini-4-neon + xhigh）
    await store.flush()
    const persisted = await store.get(`${String(sid)}::chat`)
    expect(persisted?.route).toBe(routeFingerprint({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('xhigh'),
      system: undefined,
    }))

    await adapter.dispose()
    await store.close()
  })

  it('ContinuationState допускает смену reasoningEffort и model во время цикла инструментов, но отклоняет смену provider/system', () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'run ping' }], source: { kind: 'user' } })
    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'sys-a',
      messages: [u1],
    }
    const state = new ContinuationState(baseOpts)
    const callBlock: ToolCallBlock = {
      type: 'tool-call',
      id: ToolCallId('dsh-1'),
      name: 'ping',
      arguments: '{}',
    }
    state.emitted(callBlock)
    const a1 = createAssistantMessage({ content: [callBlock], source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
    const tr = createToolResultMessage({ callId: ToolCallId('dsh-1'), content: [{ type: 'text', text: 'pong' }], isError: false })

    // Смена reasoningEffort во время цикла инструментов допустима
    expect(state.accepts({
      ...baseOpts,
      reasoningEffort: ReasoningEffortId('low'),
      messages: [u1, a1, tr],
    }, 1)).toBe(true)

    // Смена model того же провайдера во время цикла инструментов допустима
    expect(state.accepts({
      ...baseOpts,
      model: 'claude-opus-5-5',
      reasoningEffort: ReasoningEffortId('low'),
      messages: [u1, a1, tr],
    }, 1)).toBe(true)

    // Смена system или provider должна отклоняться
    expect(state.accepts({
      ...baseOpts,
      system: 'sys-b',
      messages: [u1, a1, tr],
    }, 1)).toBe(false)
    expect(state.accepts({
      ...baseOpts,
      provider: 'other-provider',
      messages: [u1, a1, tr],
    }, 1)).toBe(false)
  })

  it('смена reasoningEffort во время цикла инструментов не срывает текущий ход и применяется на месте со следующего хода', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-tool-effort-switch-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, acpVersion: '1.4.0' })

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
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ]

    let currentModel = 'gemini-4-neon'
    let currentEffort = 'high'
    let newSessionCalls = 0
    let promptCalls = 0
    const setConfigCalls: Array<{ sessionId: string; configId: string; value: string }> = []
    const promptPayloads: Array<{ sessionId: string; text: string }> = []
    const logs: string[] = []
    let handlersRef: { onSessionUpdate: (n: unknown) => void } | undefined
    let mcpEndpoint: { url: string; authHeader: string } | undefined
    let mcpClient: Client | undefined

    const pingTool: ToolSchema = {
      name: 'ping',
      description: 'Return pong',
      parameters: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
      },
    }

    const mockLink = {
      closed: false,
      initializeResponse: {
        agentCapabilities: {
          promptCapabilities: { image: false },
          sessionCapabilities: { resume: {} },
        },
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      newSession: async (req: { mcpServers?: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }> }) => {
        newSessionCalls += 1
        const server = req.mcpServers?.[0]
        const authHeader = server?.headers?.find((h) => h.name.toLowerCase() === 'authorization')?.value ?? ''
        if (server?.url) mcpEndpoint = { url: server.url, authHeader }
        currentModel = 'gemini-4-neon'
        currentEffort = 'high'
        return { sessionId: `acp-tool-sess-${newSessionCalls}`, configOptions: makeOpts(currentModel, currentEffort) }
      },
      resumeSession: async (params: { sessionId: string }) => ({
        sessionId: params.sessionId,
        configOptions: makeOpts(currentModel, currentEffort),
      }),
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
        promptCalls += 1
        const text = params.prompt.map((b) => b.text ?? '').join('\n')
        promptPayloads.push({ sessionId: params.sessionId, text })
        if (promptCalls === 1) {
          if (!mcpEndpoint) throw new Error('MCP endpoint not registered')
          const transport = new StreamableHTTPClientTransport(new URL(mcpEndpoint.url), {
            requestInit: { headers: { authorization: mcpEndpoint.authHeader } },
          })
          mcpClient = new Client({ name: 'mock-acp-agent', version: '1.0.0' })
          await mcpClient.connect(transport)
          const toolResult = await mcpClient.callTool({ name: 'ping', arguments: { value: 'hello' } })
          const firstText = Array.isArray(toolResult.content)
            ? (toolResult.content[0] as { text?: string } | undefined)?.text ?? ''
            : ''
          handlersRef?.onSessionUpdate({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `final:${firstText}:${currentEffort}` },
            },
          })
          return { stopReason: 'end_turn' as const }
        }
        handlersRef?.onSessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `turn2:${currentModel}:${currentEffort}` },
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
        return mockLink as never
      },
      recycleLink: async () => undefined,
      resolveAccount: () => ({ id: 'primary', revision: 1 }),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      log: {
        info: (msg) => { logs.push(String(msg)) },
        warn: (msg) => { logs.push(String(msg)) },
      },
    })

    const run = async (opts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let finishKind = ''
      let failureMessage = ''
      for await (const chunk of adapter.stream(opts)) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
        if (chunk.type === 'finish') {
          finishKind = chunk.reason.kind
          if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
            failureMessage = chunk.reason.failure.message
          }
        }
      }
      return { blocks, finishKind, failureMessage }
    }

    try {
      const sid = 'dsh-tool-effort-1' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'call ping' }], source: { kind: 'user' } })

      // Шаг 1: старт с high → агент вызывает MCP-инструмент ping
      const step1 = await run({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: sid,
        tools: [pingTool],
        messages: [u1],
      })
      expect(step1.finishKind).toBe('tool-calls')
      const call = step1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')
      expect(call?.name).toBe('ping')

      // Шаг 2: пока шёл инструмент, пользователь переключил reasoningEffort на low.
      // Продолжение хода должно завершиться без срыва и без пересоздания сессии!
      const a1 = createAssistantMessage({ content: step1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
      const tr1 = createToolResultMessage({
        callId: ToolCallId(call!.id),
        content: [{ type: 'text', text: 'pong:hello' }],
        isError: false,
      })
      const step2 = await run({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('low'),
        sessionId: sid,
        tools: [pingTool],
        messages: [u1, a1, tr1],
      })
      expect(step2.failureMessage).toBe('')
      expect(step2.finishKind).toBe('stop')
      expect((step2.blocks[0] as { text?: string })?.text).toBe('final:pong:hello:high')
      expect(newSessionCalls).toBe(1)
      expect(logs.some((line) => line.includes('применятся со следующего хода'))).toBe(true)

      // Шаг 3: следующий пользовательский ход с low → та же сессия переиспользуется,
      // а thought_level = low применяется на месте через setConfigOption без холодного реплея.
      const a2 = createAssistantMessage({ content: step2.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'next turn' }], source: { kind: 'user' } })
      const step3 = await run({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('low'),
        sessionId: sid,
        tools: [pingTool],
        messages: [u1, a1, tr1, a2, u2],
      })
      expect(step3.finishKind).toBe('stop')
      expect(newSessionCalls).toBe(1)
      expect(setConfigCalls).toContainEqual({ sessionId: 'acp-tool-sess-1', configId: 'thought_level', value: 'low' })
      expect(promptPayloads[1]?.text).not.toContain('<dsh-conversation-history>')
      expect((step3.blocks[0] as { text?: string })?.text).toBe('turn2:gemini-4-neon:low')
    } finally {
      await mcpClient?.close().catch(() => undefined)
      await adapter.dispose()
      await store.close()
    }
  })
})
