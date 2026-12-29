/**
 * 会话连续性、持久化映射、resume/fork/compaction 与裁剪兼容回归测试。
 */
import { mkdtempSync, rmSync } from 'node:fs'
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
import { AGY_LINK_ERROR, AgentLinkError } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import {
  evaluateCompactionForkSource,
  evaluateRecordContinuity,
  SessionCoordinator,
} from '../src/session/session-coordinator.js'
import {
  ContinuationState,
  coreMessages,
  corePrefixHash,
  coreSkeletonPrefixHash,
  DSH_TOOL_RESULT_PRUNE_MARKER,
  developerMessageDigests,
  hasCompactionCheckpoint,
  historyMessageMatches,
  incrementalMessages,
  isRetirableInjectedMessage,
  isVerifiedSentPrefix,
  outputHash,
  prefixHash,
  ROUTE_FINGERPRINT_VERSION,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
  turnAnchorKey,
} from '../src/session/session-reuse.js'
import type { SessionMapEntry } from '../src/session/session-store.js'
import { createFileSessionStore, pruneSessionMap, readSessionMap } from '../src/session/session-store.js'
import {
  buildCompactionDeltaPrompt,
  buildFullPrompt,
  COMPACTION_SCOPE_CLOSE,
  COMPACTION_SCOPE_OPEN,
  fitMessagesToBudget,
  hasPriorConversation,
  hasPriorProviderConversation,
  lastAssistantFromOtherProvider,
} from '../src/session/transcript.js'
import { PromptTurn } from '../src/session/turn-runner.js'
import { configOptionsFor, type GenerateOptions, seedSessionMap } from './helpers/session-fixtures.js'
import { parsePromptTranscript } from './helpers/transcript-parser.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session continuity, persistence, fork & compaction', () => {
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
    await seedSessionMap(dir, { 'dsh-1::chat': entry })
    const reloaded = await readSessionMap(dir)
    expect(reloaded['dsh-1::chat']?.routeVersion).toBe(ROUTE_FINGERPRINT_VERSION)
    expect(reloaded['dsh-1::chat']?.routeBase).toBe(entry.routeBase)
    expect(reloaded['dsh-1::chat']?.accountId).toBe('acc_work_1')

    // 非法 routeBase 或空白 accountId 必须被拒收（不静默接受脏数据）
    await seedSessionMap(dir, { 'dsh-bad-rb::chat': { ...entry, routeBase: 'not-a-hash' } })
    await seedSessionMap(dir, { 'dsh-bad-acc::chat': { ...entry, accountId: '   ' } })
    const checked = await readSessionMap(dir)
    expect(checked['dsh-bad-rb::chat']).toBeUndefined()
    expect(checked['dsh-bad-acc::chat']).toBeUndefined()
  })

  it('evaluateRecordContinuity allows in-place effort/model switch without replay, resets on account/cwd/inFlight/compaction, rejects system change', () => {
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: 'ok' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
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
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, reasoningEffort: effort('low'), messages: [u1, a1, u2] },
        '/work',
        'primary',
      ),
    ).toEqual({ ok: true, needsConfigUpdate: true })
    // 2. 切换账号 → reset-fresh（不跨账号 resume）
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, reasoningEffort: effort('high'), messages: [u1, a1, u2] },
        '/work',
        'acc_2',
      ),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 3. 同 provider 切换模型（system 不变）→ 允许原位复用/resume（免重放），标 needsConfigUpdate: true
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, model: 'claude-sonnet-5-5', reasoningEffort: effort('high'), messages: [u1, a1, u2] },
        '/work',
        'primary',
      ),
    ).toEqual({ ok: true, needsConfigUpdate: true })
    // 4. 换系统提示 → unrecoverable
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, system: 'OTHER', reasoningEffort: effort('high'), messages: [u1, a1, u2] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'unrecoverable' })
    // 5. 旧映射同时缺少 routeBase / routeSystem 时保持保守语义
    const legacy = { ...record } as Record<string, unknown>
    delete legacy.routeBase
    delete legacy.routeSystem
    expect(
      evaluateRecordContinuity(
        legacy as never,
        { ...base, reasoningEffort: effort('low'), messages: [u1, a1, u2] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'unrecoverable' })
    // 6. 工作目录变化 → reset-fresh（换启动目录后不判死老会话）
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, reasoningEffort: effort('high'), messages: [u1, a1, u2] },
        '/other-work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })
    // Сброс после прерывания допустим при строгом добавлении нового запроса человека.
    expect(
      evaluateRecordContinuity(
        { ...record, inFlight: true },
        { ...base, reasoningEffort: effort('high'), messages: [u1, a1, u2] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 8. 上下文压缩（/compact）使消息条数 ≤ sentCount 且含 compact-checkpoint → reset-fresh（不得误判死）
    const compactedRecord = { ...record, sentCount: 413 }
    const checkpoint = createUserMessage({
      content: [{ type: 'text', text: 'summary' }],
      source: { kind: 'compact-checkpoint' } as never,
    }) as RequestMessage
    expect(
      evaluateRecordContinuity(
        compactedRecord,
        { ...base, reasoningEffort: effort('high'), messages: [checkpoint, u2] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 无 compact-checkpoint 且条数未增长仍保持 unrecoverable
    expect(
      evaluateRecordContinuity(
        compactedRecord,
        { ...base, reasoningEffort: effort('high'), messages: [u1, u2] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'unrecoverable' })

    // 9. 新增消息包含未匹配的工具结果（如长挂起审批/ask_user_question 期间上游 ACP 回合提前结束，Issue #19）→ reset-fresh 而非永久锁死
    const aTool = createAssistantMessage({
      content: [
        { type: 'tool-call', id: ToolCallId('dsh-tools-abc123def456-1'), name: 'ask_user_question', arguments: '{}' },
      ],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const toolRes = createToolResultMessage({
      callId: ToolCallId('dsh-tools-abc123def456-1'),
      content: [{ type: 'text', text: '选择方案 B' }],
      isError: false,
    })
    const toolRecord = { ...record, outputHash: outputHash(aTool.content) }
    expect(
      evaluateRecordContinuity(
        toolRecord,
        { ...base, reasoningEffort: effort('high'), messages: [u1, aTool, toolRes] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })
  })

  it('resets only complete output-anchored late results, preserving replay and developer retirement', async () => {
    const user = createUserMessage({ content: [{ type: 'text', text: 'run long tools' }], source: { kind: 'user' } })
    const hostNotice = createUserMessage({
      content: [{ type: 'text', text: 'host notification' }],
      source: { kind: 'time-context' } as never,
    })
    const developer = createDeveloperMessage({
      content: [{ type: 'text', text: 'retirable context' }],
      source: { kind: 'system-prompt' },
    })
    const base: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [developer, user] }
    const calls: ToolCallBlock[] = ['late-a', 'late-b'].map((id) => ({
      type: 'tool-call',
      id: ToolCallId(id),
      name: 'long_tool',
      arguments: '{}',
    }))
    const assistant = (content: ContentBlock[]) =>
      createAssistantMessage({ content, source: { provider: base.provider, model: base.model } })
    const result = (id: string) =>
      createToolResultMessage({
        callId: ToolCallId(id),
        content: [{ type: 'text', text: `completed:${id}` }],
        isError: false,
      })
    const record: SessionMapEntry = {
      sessionId: 'old-acp',
      cwd: '/work',
      sentCount: base.messages.length,
      sentHash: prefixHash(base.messages),
      coreSentCount: coreMessages(base.messages).length,
      coreSentHash: corePrefixHash(base.messages),
      sentDeveloperDigests: developerMessageDigests(base.messages),
      outputHash: outputHash(calls),
      route: routeFingerprint(base),
      routeBase: routeBaseFingerprint(base),
      routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    }
    const fresh = [assistant([calls[0]!]), assistant([calls[1]!]), result('late-b'), result('late-a')]
    for (const prefix of [base.messages, [user]]) {
      const options = { ...base, messages: [...prefix, ...fresh] }
      expect(evaluateRecordContinuity(record, options, '/work')).toMatchObject({ kind: 'reset-fresh' })
      const replay = parsePromptTranscript(await buildFullPrompt(undefined, options.messages, [], { supported: false }))
      expect(replay.entries).toEqual(
        options.messages.map((m) =>
          m.role === 'tool'
            ? { role: m.role, content: m.content, toolCallId: m.toolCallId, isError: false }
            : { role: m.role, content: m.content },
        ),
      )
    }
    // 注入的 system/developer 消息不改变调用所属轮次。
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, messages: [...base.messages, fresh[0]!, fresh[1]!, developer, ...fresh.slice(2)] },
        '/work',
      ),
    ).toMatchObject({ kind: 'reset-fresh' })
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, messages: [...base.messages, fresh[0]!, fresh[1]!, fresh[2]!, hostNotice, fresh[3]!] },
        '/work',
      ),
    ).toMatchObject({ kind: 'reset-fresh' })

    // 合法宿主上下文可前置或穿插于输出片段；按 assistant 内容顺序锚定输出。
    const notices = [
      createSystemMessage('dynamic system'),
      developer,
      ...['time-context', 'agent-message', 'subagent-settled'].map((kind) =>
        createUserMessage({ content: [{ type: 'text', text: `notice:${kind}` }], source: { kind } as never }),
      ),
    ]
    for (const notice of notices) {
      for (const messages of [
        [notice, ...fresh],
        [fresh[0]!, notice, ...fresh.slice(1)],
        [fresh[0]!, fresh[1]!, fresh[2]!, notice, fresh[3]!],
      ]) {
        expect(
          evaluateRecordContinuity(record, { ...base, messages: [...base.messages, ...messages] }, '/work'),
        ).toMatchObject({ kind: 'reset-fresh' })
      }
    }
    for (const kind of [undefined, 'user', 'schedule', 'im', 'webhook']) {
      const request = {
        role: 'user',
        content: [{ type: 'text', text: `request:${kind}` }],
        ...(kind === undefined ? {} : { source: { kind } }),
      } as RequestMessage
      for (const messages of [
        [assistant(calls), request, result('late-a'), result('late-b')],
        [fresh[0]!, request, ...fresh.slice(1)],
        [request, ...fresh],
        [...fresh, request, assistant([{ type: 'text', text: 'new response' }])],
      ]) {
        expect(
          evaluateRecordContinuity(record, { ...base, messages: [...base.messages, ...messages] }, '/work'),
          `cross ${kind} request`,
        ).toMatchObject({ kind: 'unrecoverable' })
      }
      // 完成本批结果之后的新请求允许存在，但不再接收 assistant/tool。
      expect(
        evaluateRecordContinuity(record, { ...base, messages: [...base.messages, ...fresh, request] }, '/work'),
      ).toMatchObject({ kind: 'reset-fresh' })
    }

    const invalid: Array<[string, RequestMessage[], string | undefined]> = [
      ['orphan', [assistant(calls), result('orphan')], record.outputHash],
      ['duplicate result', [assistant(calls), result('late-a'), result('late-a'), result('late-b')], record.outputHash],
      ['missing result', [assistant(calls), result('late-a')], record.outputHash],
      ['cross user turn', [assistant(calls), user, result('late-a'), result('late-b')], record.outputHash],
      [
        'cross assistant turn',
        [assistant(calls), result('late-a'), assistant([{ type: 'text', text: 'later turn' }]), result('late-b')],
        record.outputHash,
      ],
      [
        'assistant after complete results',
        [...fresh, assistant([{ type: 'text', text: 'later turn' }])],
        record.outputHash,
      ],
      ['results before output', [result('late-a'), assistant(calls), result('late-b')], record.outputHash],
      [
        'changed output',
        [assistant([{ ...calls[0]!, arguments: '{"changed":true}' }, calls[1]!]), result('late-a'), result('late-b')],
        record.outputHash,
      ],
      ['missing output hash', fresh, undefined],
      ['duplicate call', [assistant([calls[0]!, calls[0]!]), result('late-a')], outputHash([calls[0]!, calls[0]!])],
      [
        'no call',
        [assistant([{ type: 'text', text: 'done' }]), result('late-a')],
        outputHash([{ type: 'text', text: 'done' }]),
      ],
      [
        'empty call ID',
        [assistant([{ ...calls[0]!, id: ToolCallId('') }]), result('')],
        outputHash([{ ...calls[0]!, id: ToolCallId('') }]),
      ],
    ]
    for (const [label, messages, hash] of invalid) {
      expect(
        evaluateRecordContinuity(
          { ...record, outputHash: hash },
          { ...base, messages: [...base.messages, ...messages] },
          '/work',
        ),
        label,
      ).toMatchObject({ kind: 'unrecoverable' })
    }
    // 前缀中的旧调用不能为本轮孤立结果提供匹配。
    const prior = [...base.messages, assistant([calls[0]!]), result('late-a'), user]
    expect(
      evaluateRecordContinuity(
        { ...record, sentCount: prior.length, sentHash: prefixHash(prior), outputHash: outputHash([calls[1]!]) },
        {
          ...base,
          messages: [...prior, assistant([calls[1]!]), result('late-a')],
        },
        '/work',
      ),
    ).toMatchObject({ kind: 'unrecoverable' })
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, system: 'changed system', messages: [...base.messages, ...fresh] },
        '/work',
      ),
    ).toMatchObject({ kind: 'unrecoverable' })
    // 已取消回合仍跳过残余工具结果，继续发送新的用户输入。
    expect(
      evaluateRecordContinuity(
        { ...record, cancelled: true },
        {
          ...base,
          messages: [
            ...base.messages,
            assistant(calls),
            result('orphan'),
            createUserMessage({ content: [{ type: 'text', text: 'continue after cancel' }], source: { kind: 'user' } }),
          ],
        },
        '/work',
      ),
    ).toMatchObject({ ok: true })

    const latestResult = createToolResultMessage({
      callId: calls[1]!.id,
      content: [{ type: 'text', text: 'latest-result-'.repeat(1000) }],
      isError: false,
    })
    const budgeted = parsePromptTranscript(
      await buildFullPrompt(undefined, [...base.messages, assistant(calls), result('late-a'), latestResult], [], {
        supported: false,
        byteBudget: 1000,
      }),
    )
    expect(budgeted.entries.at(-1)).toEqual({
      role: 'tool',
      toolCallId: calls[1]!.id,
      content: latestResult.content,
      isError: false,
    })

    // 内存与磁盘使用相同决策；拒绝时保留映射，合法迟到结果改为写入 resetPending 磁盘占位（防止重建失败后重启锁死，Issue #23）。
    for (const inMemory of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), 'agy-late-record-'))
      dirs.push(dir)
      const store = createFileSessionStore(dir)
      store.set('late::chat', record)
      const coordinator = new SessionCoordinator('/work', store)
      if (inMemory)
        coordinator.registerResumed({
          key: 'late::chat',
          entry: record,
          link: { closed: false } as AgentLink,
          usesTools: true,
        })
      const decide = (messages: RequestMessage[]) =>
        coordinator.decide({
          key: 'late::chat',
          options: { ...base, messages: [...base.messages, ...messages] },
          hasPriorHistory: true,
          resumeEnabled: true,
          hasValidBridgeScope: () => true,
        })
      try {
        expect(await decide([assistant(calls), result('orphan')])).toMatchObject({ kind: 'unrecoverable' })
        expect(await store.get('late::chat')).toMatchObject({ sessionId: 'old-acp' })
        expect(await decide(fresh)).toMatchObject({ kind: 'reset-fresh' })
        expect(coordinator.getLive('late::chat')).toBeUndefined()
        expect(await store.get('late::chat')).toMatchObject({ sessionId: 'old-acp', resetPending: true })
      } finally {
        await store.close()
      }
    }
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
    await seedSessionMap(dir, { 'dsh-keep::chat': entry })

    const sessionStore = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async () => {
        throw new Error('unused')
      },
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

  it('only forks a seeded child from an idle parent whose delivered turn is in the inherited prefix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-fork-prefix-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coord = new SessionCoordinator('/work', store)
    const route = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
    const first = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const reply = createAssistantMessage({ content: [{ type: 'text', text: 'delivered' }], source: route })
    const next = createUserMessage({ content: [{ type: 'text', text: 'child' }], source: { kind: 'user' } })
    const parentKey = 'parent::chat'
    store.set(parentKey, {
      sessionId: 'acp-parent',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([first]),
      outputHash: outputHash(reply.content),
      route: routeFingerprint(route),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    })
    const decide = (messages: GenerateOptions['messages'], busy: boolean) =>
      coord.decide({
        key: 'child::chat',
        parentKey,
        isSeededSession: true,
        options: { ...route, messages },
        hasPriorHistory: hasPriorProviderConversation(messages, route.provider),
        resumeEnabled: true,
        hasValidBridgeScope: () => true,
        isParentBusy: (key) => key === parentKey && busy,
      })
    try {
      // 首步前继承排队输入并不表示子会话见过父级最终回复，也不能分叉仍在执行工具的父级。
      expect(await decide([first, next], false)).toMatchObject({ kind: 'reset-fresh' })
      expect(await decide([first, reply, next], true)).toMatchObject({ kind: 'reset-fresh' })
      expect(await decide([first, reply, next], false)).toMatchObject({ kind: 'fork', parentKey })
    } finally {
      await store.close()
    }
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
    expect(
      await coord1.decide({
        key: 'fork-child::chat',
        options: agyOpts,
        hasPriorHistory: true,
        isSeededSession: true,
        resumeEnabled: true,
        hasValidBridgeScope: () => true,
      }),
    ).toMatchObject({ kind: 'reset-fresh' })
    expect(
      await coord1.decide({
        key: 'fork-child::chat',
        options: agyOpts,
        hasPriorHistory: true,
        isSeededSession: true,
        resumeEnabled: false,
        hasValidBridgeScope: () => true,
      }),
    ).toMatchObject({ kind: 'reset-fresh' })

    // После перезапуска не отправляем прежний запрос повторно, даже если результат неизвестен.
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
    expect(
      await restartedCoord.decide({
        key: 'crash-midturn::chat',
        options: agyOpts,
        hasPriorHistory: true,
        resumeEnabled: true,
        hasValidBridgeScope: () => true,
      }),
    ).toMatchObject({ kind: 'unrecoverable' })
    expect(await restartedStore.get('crash-midturn::chat')).toEqual(savedInFlight)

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
    await seedSessionMap(dirPreDelete, { 'stale::chat': entryKeep, 'alive::chat': entryKeep })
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
    const catalog = new CatalogStore({ cacheDir: dir })
    const idleAdapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async () => fakeLink,
      recycleLink: async () => {
        recycled = true
      },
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
    const plainA = {
      ...agyA1,
      content: [{ type: 'text', text: 'unknown source' }],
      source: undefined,
    } as unknown as RequestMessage
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'switch' }], source: { kind: 'user' } })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'back to gemini' }], source: { kind: 'user' } })

    expect(lastAssistantFromOtherProvider([u1, agyA1, u2, foreignA2, u3], 'antigravity-acp')).toBe(true)
    expect(lastAssistantFromOtherProvider([u1, foreignA2, u2, agyA1, u3], 'antigravity-acp')).toBe(false)
    expect(lastAssistantFromOtherProvider([u1, agyA1, u2, plainA, u3], 'antigravity-acp')).toBe(false)

    const coord = new SessionCoordinator('/work', createFileSessionStore(dir))
    const options: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      messages: [u1, agyA1, u2, foreignA2, u3],
    }
    const base = { key: 'switch-back::chat', options, hasPriorHistory: true, hasValidBridgeScope: () => true }
    expect(await coord.decide({ ...base, resumeEnabled: true, lastAssistantForeign: true })).toMatchObject({
      kind: 'reset-fresh',
    })
    expect(await coord.decide({ ...base, resumeEnabled: true, lastAssistantForeign: false })).toMatchObject({
      kind: 'unrecoverable',
    })
    expect(await coord.decide({ ...base, resumeEnabled: false, lastAssistantForeign: true })).toMatchObject({
      kind: 'unrecoverable',
    })

    // 字节预算：短对话不裁剪
    const imageOpts = { supported: false }
    const short = await buildFullPrompt('sys', [u1, agyA1, u3], [], { ...imageOpts, byteBudget: 10_000 })
    expect(parsePromptTranscript(short).entries).toHaveLength(3)

    // 长历史：大段旧工具输出被显式标记省略，两条助手回复与当前请求保留
    const big = 'x'.repeat(40_000)
    const callA = createAssistantMessage({
      content: [
        { type: 'text', text: 'calling tool' },
        { type: 'tool-call', id: ToolCallId('t1'), name: 'read', input: {} } as never,
      ],
      source: { provider: 'deepseek', model: 'deepseek-flash' },
    })
    const toolR = createToolResultMessage({
      callId: ToolCallId('t1'),
      content: [{ type: 'text', text: big }],
      isError: false,
    })
    const history = [u1, agyA1, u2, callA, toolR, foreignA2, u3]
    let report: unknown
    const blocks = await buildFullPrompt('sys', history, [], {
      ...imageOpts,
      byteBudget: 20_000,
      onBudget: (r) => {
        report = r
      },
    })
    const texts = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : []))
    const joined = texts.join('')
    expect(Buffer.byteLength(joined, 'utf8')).toBeLessThanOrEqual(20_000)
    expect(joined).toContain('пропущен прежний результат инструмента')
    expect(joined).toContain('from agy')
    expect(joined).toContain('from deepseek')
    expect(texts.at(-1)).toContain('back to gemini')
    expect(report).toMatchObject({ elidedToolResults: 1, droppedMessages: 0 })

    // 仍超出时整条省略最早消息并插入说明，当前请求不丢
    const longA = createAssistantMessage({
      content: [{ type: 'text', text: 'y'.repeat(30_000) }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const trimmed = await buildFullPrompt('sys', [u1, longA, u2, foreignA2, u3], [], {
      ...imageOpts,
      byteBudget: 5_000,
    })
    const trimmedText = trimmed.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
    expect(trimmedText).toContain('пропущено старых сообщений')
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
    const cat1 = new CatalogStore({ cacheDir: dir })
    cat1.observeConfigOptions(configOptionsFor('gemini-4-neon', 'high'))
    cat1.noteContextWindow('gemini-4-neon', 500_000)
    await cat1.flush()

    const cat2 = new CatalogStore({ cacheDir: dir })
    cat2.noteContextWindow('claude-sonnet-5-5', 250_000)
    await cat2.flush()

    const cat3 = new CatalogStore({ cacheDir: dir })
    expect((await cat3.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow).toBe(500_000)
    expect((await cat3.resolveModel('antigravity-acp', 'claude-sonnet-5-5')).context?.contextWindow).toBe(250_000)
  })

  it('reuses/resumes in-place when host plugins bulk-retire historical developer snapshots (Issue #9) and preserves mapping on unrecoverable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue9-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coord = new SessionCoordinator('/work', store)

    const dev = (text: string) =>
      createDeveloperMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'mnemon', form: 'snapshot', sections: [{ name: 'runtime', text }] } as never,
      }) as RequestMessage
    const usr = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
    const timeCtx = (text: string) =>
      createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'time-context' } as never,
      }) as RequestMessage
    const asst = (text: string) =>
      createAssistantMessage({
        content: [{ type: 'text', text }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })

    const sys = createSystemMessage('DSH system prompt')
    const d1 = dev('SNAPSHOT v1')
    const d2 = dev('SNAPSHOT v2')
    const d3 = dev('SNAPSHOT v3')
    const d4 = dev('SNAPSHOT v4')
    const u1 = usr('round 1')
    const a1 = asst('reply 1')
    const u2 = usr('round 2')
    const a2 = asst('reply 2')
    const u3 = usr('round 3')
    const a3 = asst('reply 3')
    const u4 = usr('round 4')
    const a4 = asst('reply 4')
    const d5 = dev('SNAPSHOT v5')
    const t5 = timeCtx('Time sampled round 5')
    const u5 = usr('round 5')

    // 第 4 轮结束时已发送 12 条消息（含 4 条 developer 快照，且最后一条为 d4 在 u4 之后）
    const sentRound4 = [sys, d1, u1, a1, d2, u2, a2, d3, u3, a3, u4, d4]
    const base = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
    const dummyLink = { closed: false } as never

    const live = coord.registerNew({
      key: 'sess-issue9::chat',
      sessionId: 'acp-issue9',
      link: dummyLink,
      options: { ...base, messages: sentRound4 },
      systemViaMeta: false,
      accountId: 'primary',
      accountRevision: 1,
    })
    coord.advance(live, { ...base, messages: sentRound4 }, a4.content, true, 'delivered')
    await store.flush()

    // 1. 精确复现 Issue #9：dsh-mnemon 批量退休 d1..d4（-4），末尾加 a4 + d5 + u5（+3），
    //    总长度从 12 缩减到 11（<= sentCount），必须原位 reuse（免冷重放），而非 unrecoverable！
    const retiredShrink = [sys, u1, a1, u2, a2, u3, a3, u4, a4, d5, u5]
    expect(retiredShrink.length).toBeLessThan(sentRound4.length)
    const dReuseShrink = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: retiredShrink },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dReuseShrink.kind).toBe('reuse')
    if (dReuseShrink.kind === 'reuse') {
      expect(dReuseShrink.deltaStartIndex).toBe(8)
      expect(incrementalMessages(retiredShrink, dReuseShrink.deltaStartIndex!)).toEqual([d5, u5])
    }

    // 2. 净长度刚好相等（-4 + 4 = 12 === sentCount）：同样原位 reuse 且增量精准为 [d5, t5, u5]
    const retiredEqual = [sys, u1, a1, u2, a2, u3, a3, u4, a4, d5, t5, u5]
    expect(retiredEqual.length).toBe(sentRound4.length)
    const dReuseEqual = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: retiredEqual },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dReuseEqual.kind).toBe('reuse')
    if (dReuseEqual.kind === 'reuse') {
      expect(dReuseEqual.deltaStartIndex).toBe(8)
      expect(incrementalMessages(retiredEqual, dReuseEqual.deltaStartIndex!)).toEqual([d5, t5, u5])
    }

    // 3. 部分退休边界（只退 d1..d3，保留紧邻 u4 之后的 d4）：游标必须越过 d4，不重复发送 d4
    const partialRetired = [sys, u1, a1, u2, a2, u3, a3, u4, d4, a4, d5, u5]
    const dReusePartial = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: partialRetired },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dReusePartial.kind).toBe('reuse')
    if (dReusePartial.kind === 'reuse') {
      expect(dReusePartial.deltaStartIndex).toBe(9)
      expect(incrementalMessages(partialRetired, dReusePartial.deltaStartIndex!)).toEqual([d5, u5])
    }

    // 4. 跨进程重启后从磁盘 sessions.json 恢复：coreSentCount/coreSentHash/sentDeveloperDigests 完整保留，直接走 resume！
    const coordReloaded = new SessionCoordinator('/work', createFileSessionStore(dir))
    const dResume = await coordReloaded.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: retiredShrink },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dResume.kind).toBe('resume')
    if (dResume.kind === 'resume') {
      expect(dResume.deltaStartIndex).toBe(8)
      expect(dResume.entry.coreSentCount).toBe(coreMessages(sentRound4).length)
      expect(dResume.entry.coreSentHash).toBe(corePrefixHash(sentRound4))
      expect(dResume.entry.sentDeveloperDigests).toEqual(developerMessageDigests(sentRound4))
    }

    // 5. 若历史 developer 被原地改写（非纯退休）或历史中间新插内容：安全降级到 reset-fresh，不得静默忽略
    const mutatedMid = [sys, dev('MUTATED v1'), u1, a1, u2, a2, u3, a3, u4, a4, d5, u5]
    const checkMutated = evaluateRecordContinuity(live, { ...base, messages: mutatedMid }, '/work', 'primary')
    expect(checkMutated).toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 6. 存量旧 sessions.json（尚无 coreSentCount/coreSentHash）遭遇批量退休且 length <= sentCount：
    //    尾部能匹配到上轮 outputHash 且带新输入 → 平滑 reset-fresh，绝不误判 unrecoverable
    const legacyRecord = {
      sessionId: 'acp-legacy-issue9',
      cwd: '/work',
      sentCount: sentRound4.length,
      sentHash: prefixHash(sentRound4),
      outputHash: outputHash(a4.content),
      route: routeFingerprint(base),
      routeBase: routeBaseFingerprint(base),
      routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'primary',
    }
    expect(
      evaluateRecordContinuity(legacyRecord, { ...base, messages: retiredShrink }, '/work', 'primary'),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })
    // 截断回退到早期轮次（不含 a4 的 outputHash）仍保持 unrecoverable
    expect(
      evaluateRecordContinuity(legacyRecord, { ...base, messages: [sys, u1, a1, u5] }, '/work', 'primary'),
    ).toMatchObject({ ok: false, kind: 'unrecoverable' })

    // 7. 遇到真正的 unrecoverable（重发完全相同的旧前缀）时，不得销毁原本有效的内存与磁盘映射，后续正常请求仍可复用！
    const dupDecision = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: sentRound4 },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(dupDecision).toMatchObject({ kind: 'unrecoverable' })
    expect(coord.getLive('sess-issue9::chat')).toBe(live)
    await store.flush()
    expect((await readSessionMap(dir))['sess-issue9::chat']?.sessionId).toBe('acp-issue9')
    // 随后正常发新一轮，依然顺利原位 reuse（绝无「没有可用的会话映射」连锁死锁）
    const recoveredDecision = await coord.decide({
      key: 'sess-issue9::chat',
      options: { ...base, messages: retiredEqual },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(recoveredDecision.kind).toBe('reuse')

    await store.close()
  })

  it('seeded fork session uses ACP session/fork without cold replay and falls back cleanly on -32002 without harming parent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-fork-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    let handlers: AgentLinkHandlers | undefined
    let newCalls = 0
    let forkCalls = 0
    let failNextForkWithNotFound = false
    const prompts: Array<{ sessionId: string; text: string }> = []

    const fakeLink = {
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => {
        newCalls += 1
        return {
          sessionId: `acp-new-${newCalls}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
        }
      },
      forkSession: async (params: { sessionId: string }) => {
        forkCalls += 1
        if (failNextForkWithNotFound) {
          failNextForkWithNotFound = false
          throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'session not found', {
            jsonRpc: { code: -32002, message: 'session not found' },
          })
        }
        return {
          sessionId: `acp-fork-${forkCalls}-from-${params.sessionId}`,
          configOptions: configOptionsFor('gemini-4-neon', 'high'),
        }
      },
      setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = req.prompt.map((b) => b.text ?? '').join('')
        prompts.push({ sessionId: req.sessionId, text })
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply:${req.sessionId}` } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    }

    const parentSid = 'dsh-parent-fork' as GenerateOptions['sessionId']
    const childSid1 = 'dsh-child-fork-1' as GenerateOptions['sessionId']
    const childSid2 = 'dsh-child-fork-2' as GenerateOptions['sessionId']
    const seededSet = new Set([String(childSid1), String(childSid2)])

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog,
      getLink: async (h) => {
        handlers = h
        return fakeLink as never
      },
      recycleLink: async () => {},
      sessionStore: store,
      resolveSessionHeader: (id) => (seededSet.has(id) ? { isSeeded: true, parentSession: parentSid } : undefined),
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

    // 1. 父会话跑完 Turn 1
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'parent-secret-alpha' }], source: { kind: 'user' } })
    const rParent1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: parentSid,
      messages: [u1],
    })
    expect(rParent1.finishReason?.kind).toBe('stop')
    expect(newCalls).toBe(1)
    const aParent1 = createAssistantMessage({
      content: rParent1.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })

    // 2. 子会话 1 从父会话末尾分叉：必须命中 ACP session/fork，只发增量 child-q1（绝不冷重放 parent-secret-alpha）
    const uChild1 = createUserMessage({ content: [{ type: 'text', text: 'child-q1' }], source: { kind: 'user' } })
    const rChild1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: childSid1,
      messages: [u1, aParent1, uChild1],
    })
    expect(rChild1.finishReason?.kind).toBe('stop')
    expect(forkCalls).toBe(1)
    expect(newCalls).toBe(1)
    expect(prompts[prompts.length - 1]?.sessionId).toBe('acp-fork-1-from-acp-new-1')
    expect(prompts[prompts.length - 1]?.text).toContain('child-q1')
    expect(prompts[prompts.length - 1]?.text).not.toContain('parent-secret-alpha')

    // 3. 子会话 2 分叉时遇到服务端 -32002：平滑回退到 newSession 冷重放，且不破坏父会话原映射！
    failNextForkWithNotFound = true
    const uChild2 = createUserMessage({ content: [{ type: 'text', text: 'child-q2' }], source: { kind: 'user' } })
    const rChild2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: childSid2,
      messages: [u1, aParent1, uChild2],
    })
    expect(rChild2.finishReason?.kind).toBe('stop')
    expect(forkCalls).toBe(2)
    expect(newCalls).toBe(2)
    expect(prompts[prompts.length - 1]?.sessionId).toBe('acp-new-2')
    expect(prompts[prompts.length - 1]?.text).toContain('parent-secret-alpha')

    // 4. 父会话继续 Turn 2 仍原位复用 acp-new-1（未被子会话分叉失败影响）
    const uParent2 = createUserMessage({ content: [{ type: 'text', text: 'parent-q2' }], source: { kind: 'user' } })
    const rParent2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: parentSid,
      messages: [u1, aParent1, uParent2],
    })
    expect(rParent2.finishReason?.kind).toBe('stop')
    expect(prompts[prompts.length - 1]?.sessionId).toBe('acp-new-1')
    expect(prompts[prompts.length - 1]?.text).not.toContain('parent-secret-alpha')

    await adapter.dispose()
    await store.close()
  })

  it('PR #16: compaction (purpose=compaction) forks idle ACP session without 150 KB cold replay, re-injects systemPrompt, validates unseen tail/foreign replies, and falls back safely', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-pr16-compact-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, loadCliModels: async () => [] })
    const sys = createSystemMessage('SYS_PROMPT_BASE')
    const hugeUser = createUserMessage({
      content: [{ type: 'text', text: `HUGE:${'x'.repeat(120_000)}` }],
      source: { kind: 'user' },
    })
    // 大历史由合法输入和模型回复共同组成，首轮本身不越过单次发送预算。
    const longReply = `reply:acp-new-1${'y'.repeat(65_000)}`
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: longReply }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const compactCmd: RequestMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'COMPACTION_INSTRUCTION_PAYLOAD' }],
    }

    // 1. 纯校验与范围锚点：保留近期尾巴时附带 <dsh-compaction-scope>；存在未见过增量消息或外源回复时必须拒绝分叉回退冷重放
    const scopeBlocks = await buildCompactionDeltaPrompt([sys, hugeUser, a1, compactCmd], {
      supported: false,
      truncatedPrefix: true,
    })
    const scopeText = scopeBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(scopeText).toContain(COMPACTION_SCOPE_OPEN)
    expect(scopeText).toContain(COMPACTION_SCOPE_CLOSE)
    expect(scopeText).toContain('reply:acp-new-1')
    expect(scopeText).toContain('COMPACTION_INSTRUCTION_PAYLOAD')

    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, hugeUser],
    }
    const rec = {
      sessionId: 'acp-new-1',
      cwd: '/work',
      sentCount: 2,
      sentHash: prefixHash([sys, hugeUser]),
      outputHash: outputHash(a1.content),
      route: routeFingerprint(baseOpts),
      routeBase: routeBaseFingerprint(baseOpts),
      routeSystem: routeSystemFingerprint(baseOpts),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
    }
    expect(
      evaluateCompactionForkSource(rec, { ...baseOpts, messages: [sys, hugeUser, a1, compactCmd] }, '/work').ok,
    ).toBe(true)
    const unseenUser = createUserMessage({
      content: [{ type: 'text', text: 'unseen follow-up' }],
      source: { kind: 'user' },
    })
    expect(
      evaluateCompactionForkSource(rec, { ...baseOpts, messages: [sys, hugeUser, a1, unseenUser, compactCmd] }, '/work')
        .ok,
    ).toBe(false)
    const foreignAssistant = createAssistantMessage({
      content: [{ type: 'text', text: 'from openai' }],
      source: { provider: 'openai', model: 'gpt-5' },
    })
    expect(
      evaluateCompactionForkSource(
        rec,
        { ...baseOpts, messages: [sys, hugeUser, foreignAssistant, compactCmd] },
        '/work',
      ).ok,
    ).toBe(false)

    // 2. 端到端 Adapter 路径：长历史压缩走 session/fork（mcpServers=[] 且重注 systemPrompt.append）、不删源映射、连续二次压缩与 -32002 平滑回退
    const opts: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [{ value: 'high', name: 'High' }],
      },
    ] as unknown as SessionConfigOption[]

    let seq = 0
    let activeHandlers: AgentLinkHandlers | undefined
    let forkError: unknown
    let supportsFork = true
    const newCalls: string[] = []
    const forkCalls: Array<{ sessionId: string; mcpServers: unknown[]; systemAppend?: string }> = []
    const closedSessions: string[] = []
    const cleanedEphemerals: string[] = []
    const promptsBySession = new Map<string, string[]>()

    const mockLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => supportsFork,
      newSession: async () => {
        const sessionId = `acp-new-${++seq}`
        newCalls.push(sessionId)
        return { sessionId, configOptions: opts }
      },
      forkSession: async (p: {
        sessionId: string
        mcpServers: unknown[]
        _meta?: { antigravity?: { systemPrompt?: { append?: string } } }
      }) => {
        forkCalls.push({
          sessionId: p.sessionId,
          mcpServers: p.mcpServers,
          systemAppend: p._meta?.antigravity?.systemPrompt?.append,
        })
        if (forkError) throw forkError
        return { sessionId: `acp-fork-${++seq}`, configOptions: opts }
      },
      resumeSession: async (p: { sessionId: string }) => ({ sessionId: p.sessionId, configOptions: opts }),
      setConfigOption: async () => ({ configOptions: opts }),
      setMode: async () => ({}),
      closeSession: async (sid: string) => {
        closedSessions.push(sid)
      },
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = p.prompt.map((b) => b.text ?? '').join('\n')
        const list = promptsBySession.get(p.sessionId) ?? []
        list.push(text)
        promptsBySession.set(p.sessionId, list)
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: p.sessionId === 'acp-new-1' ? longReply : `reply:${p.sessionId}` },
          },
        } as never)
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
      onEphemeralSessionClosed: (sid) => {
        cleanedEphemerals.push(sid)
      },
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const run = async (callOpts: GenerateOptions) => {
      let text = ''
      let finishKind = ''
      for await (const chunk of adapter.stream(callOpts)) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') text += chunk.block.text
        if (chunk.type === 'finish') finishKind = chunk.reason.kind
      }
      return { text, finishKind }
    }

    const dshSid = 'dsh-long-session' as GenerateOptions['sessionId']
    const turn1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, hugeUser],
      sessionId: dshSid,
    })
    expect(turn1.finishKind).toBe('stop')
    expect(newCalls).toEqual(['acp-new-1'])

    const comp1 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, hugeUser, a1, compactCmd],
      sessionId: dshSid,
      purpose: 'compaction',
    })
    expect(comp1.finishKind).toBe('stop')
    expect(comp1.text).toBe('reply:acp-fork-2')
    expect(forkCalls).toEqual([{ sessionId: 'acp-new-1', mcpServers: [], systemAppend: 'ONE_SHOT_SYS' }])
    expect(newCalls).toEqual(['acp-new-1'])
    expect((promptsBySession.get('acp-fork-2')?.[0] ?? '').length).toBeLessThan(2_000)
    await new Promise((r) => setTimeout(r, 10))
    expect(closedSessions).toContain('acp-fork-2')
    expect(cleanedEphemerals).toContain('acp-fork-2')
    expect((await store.get('dsh-long-session::chat'))?.sessionId).toBe('acp-new-1')

    // Повторный fork запрещён, а отправлять урезанную историю для резюме нельзя.
    await expect(
      run({
        ...baseOpts,
        messages: [sys, hugeUser, a1, compactCmd],
        sessionId: dshSid,
        purpose: 'compaction',
      }),
    ).rejects.toMatchObject({ code: 'AGY_PROMPT_TOO_LARGE' })
    expect(newCalls).toEqual(['acp-new-1', 'acp-new-3'])
    expect(forkCalls).toHaveLength(1)
    expect(promptsBySession.has('acp-new-3')).toBe(false)

    const checkpoint = {
      ...createUserMessage({
        content: [{ type: 'text', text: '<compacted-summary>s</compacted-summary>' }],
        source: { kind: 'user' },
      }),
      source: { kind: 'compact-checkpoint' },
    } as unknown as RequestMessage
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'after compact' }], source: { kind: 'user' } })
    const turn2 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, checkpoint, u2],
      sessionId: dshSid,
    })
    expect(turn2.finishKind).toBe('stop')
    expect(newCalls).toEqual(['acp-new-1', 'acp-new-3', 'acp-new-4'])

    const a2 = createAssistantMessage({
      content: [{ type: 'text', text: 'reply:acp-new-4' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    forkError = new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'Resource not found', {
      jsonRpc: { code: -32002, message: 'Session not found' },
    })
    const comp3 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, checkpoint, u2, a2, compactCmd],
      sessionId: dshSid,
      purpose: 'compaction',
    })
    expect(comp3.finishKind).toBe('stop')
    expect(forkCalls).toHaveLength(2)
    expect((await store.get('dsh-long-session::chat'))?.sessionId).toBe('acp-new-4')

    forkError = undefined
    supportsFork = false
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'follow-up' }], source: { kind: 'user' } })
    const turn3 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, checkpoint, u2, a2, u3],
      sessionId: dshSid,
    })
    expect(turn3.finishKind).toBe('stop')
    expect(turn3.text).toBe('reply:acp-new-4')

    const tooLarge = createUserMessage({
      content: [{ type: 'text', text: 'x'.repeat(185_000) }],
      source: { kind: 'user' },
    })
    const a3 = createAssistantMessage({
      content: [{ type: 'text', text: turn3.text }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const sent = [...promptsBySession.values()].flat()
    await expect(
      run({
        ...baseOpts,
        purpose: 'chat',
        messages: [sys, tooLarge],
        sessionId: 'oversized' as GenerateOptions['sessionId'],
      }),
    ).rejects.toMatchObject({ code: 'AGY_PROMPT_TOO_LARGE' })
    // 已有复用会话上单轮增量超限被本地拒发时，不得关闭或丢弃健康的 ACP 会话。
    await expect(
      run({
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        system: 'ONE_SHOT_SYS',
        messages: [sys, checkpoint, u2, a2, u3, a3, tooLarge],
        sessionId: dshSid,
      }),
    ).rejects.toMatchObject({ code: 'AGY_PROMPT_TOO_LARGE' })
    expect([...promptsBySession.values()].flat()).toEqual(sent)
    const u4 = createUserMessage({ content: [{ type: 'text', text: 'short retry' }], source: { kind: 'user' } })
    const turn4 = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'ONE_SHOT_SYS',
      messages: [sys, checkpoint, u2, a2, u3, a3, u4],
      sessionId: dshSid,
    })
    expect(turn4.finishKind).toBe('stop')
    expect(turn4.text).toBe('reply:acp-new-4')

    await adapter.dispose()
    await store.close()
  })

  it('agy 1.5.28: persists turnMessageIds, forks compaction exactly at cutoff via _meta.jetbrains.air.fork without scope hack, and falls back on -32602', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-1528-fork-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir, loadCliModels: async () => [] })
    const opts: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ] as unknown as SessionConfigOption[]

    let seq = 0
    let stepNum = 0
    let activeHandlers: AgentLinkHandlers | undefined
    let forkError: unknown
    const forkMetaLog: Array<Record<string, unknown> | undefined> = []
    const promptsBySession = new Map<string, string[]>()

    const mockLink = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => ({ sessionId: `acp-new-${++seq}`, configOptions: opts }),
      forkSession: async (p: { _meta?: Record<string, unknown> }) => {
        forkMetaLog.push(p._meta)
        if (forkError) throw forkError
        return { sessionId: `acp-fork-${++seq}`, configOptions: opts }
      },
      resumeSession: async (p: { sessionId: string }) => ({ sessionId: p.sessionId, configOptions: opts }),
      setConfigOption: async () => ({ configOptions: opts }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const text = p.prompt.map((b) => b.text ?? '').join('\n')
        promptsBySession.set(p.sessionId, [...(promptsBySession.get(p.sessionId) ?? []), text])
        stepNum += 2
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: `step-${stepNum - 1}`,
            content: { type: 'text', text: '收到' },
          },
        } as never)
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
    const run = async (callOpts: GenerateOptions) => {
      let text = ''
      let finishKind = ''
      for await (const chunk of adapter.stream(callOpts)) {
        if (chunk.type === 'block-end' && chunk.block.type === 'text') text += chunk.block.text
        if (chunk.type === 'finish') finishKind = chunk.reason.kind
      }
      return { text, finishKind }
    }

    const sid = 'dsh-1528-cutoff' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
    const r1 = await run({ provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: sid, messages: [u1] })
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: r1.text }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2 tail' }], source: { kind: 'user' } })
    await run({ provider: 'antigravity-acp', model: 'gemini-4-neon', sessionId: sid, messages: [u1, a1, u2] })
    await store.flush()

    // 磁盘持久化应记录 turnMessageIds（两轮均已落盘）
    const persisted = (await readSessionMap(dir))[`${sid}::chat`]
    expect(persisted?.turnMessageIds?.[turnAnchorKey(prefixHash([u1]), outputHash(a1.content))]).toBe('step-1')

    // 保留第 2 轮作为尾巴：compaction 仅传入 [u1, a1, compactCmd]，必须带上 _meta.jetbrains.air.fork.messageId='step-1' 且不再附带 <dsh-compaction-scope>
    const compactCmd: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'COMPACT_NOW' }] }
    const comp = await run({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: sid,
      purpose: 'compaction',
      messages: [u1, a1, compactCmd],
    })
    expect(comp.finishKind).toBe('stop')
    expect(forkMetaLog[0]).toMatchObject({ jetbrains: { air: { fork: { messageId: 'step-1' } } } })
    const forkPrompt = promptsBySession.get('acp-fork-2')?.[0] ?? ''
    expect(forkPrompt).toContain('COMPACT_NOW')
    expect(forkPrompt).not.toContain(COMPACTION_SCOPE_OPEN)

    // 若上游对过期的 fork point messageId 拒返 -32602，平滑回退冷重放且绝不删源映射
    const adapter2 = new AntigravityAcpAdapter({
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
    forkError = new AgentLinkError(
      AGY_LINK_ERROR.AGENT_REFUSED,
      'fork point message "step-1" is not a message of this agent',
      {
        jsonRpc: { code: -32602, message: 'fork point message "step-1" is not a message of this agent' },
      },
    )
    let compFallbackKind = ''
    for await (const chunk of adapter2.stream({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: sid,
      purpose: 'compaction',
      messages: [u1, a1, compactCmd],
    })) {
      if (chunk.type === 'finish') compFallbackKind = chunk.reason.kind
    }
    expect(compFallbackKind).toBe('stop')
    expect((await store.get(`${sid}::chat`))?.sessionId).toBe('acp-new-1')

    await adapter2.dispose()
    await adapter.dispose()
    await store.close()
  })

  it('Batch 1 P1 #1: advance() respects live identity guard and preserves inFlight on failed turns across same-process retry and restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-p1-advance-guard-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coord = new SessionCoordinator('/work', store)
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'first' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: 'ok' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    const opts: GenerateOptions = { provider: 'antigravity-acp', model: 'gemini-4-neon', messages: [u1, a1, u2] }
    const dummyLink = { closed: false } as never
    const live = coord.registerNew({
      key: 'p1-1::chat',
      sessionId: 'acp-p1-1',
      link: dummyLink,
      options: opts,
      systemViaMeta: false,
    })
    await coord.markInFlightBeforePrompt(live)

    // 模拟 onTerminate(non-clean) 已 drop(false, { allowFreshRetry: true }) 后，
    // #streamTurnOutcome 紧接着以 promptSettled=false 调 advance(..., 'failed', { allowFreshRetry: false })：
    // advance 首行身份守卫必须直接返回，绝不抹掉磁盘 inFlight 或撤销 allowFreshRetry。
    coord.drop('p1-1::chat', false, { allowFreshRetry: true })
    coord.advance(live, opts, [], false, 'failed', { allowFreshRetry: false })
    await store.flush()
    expect((await readSessionMap(dir))['p1-1::chat']).toMatchObject({ inFlight: true })

    // Даже явный флаг повторной попытки не отменяет маркер незавершённого запроса.
    expect(
      await coord.decide({
        key: 'p1-1::chat',
        options: opts,
        hasPriorHistory: true,
        resumeEnabled: true,
        hasValidBridgeScope: () => true,
      }),
    ).toMatchObject({ kind: 'unrecoverable' })

    // 模拟 clean failed（onTerminate 未 drop，直接由 advance 处理）：同样保留磁盘 inFlight 供跨重启恢复
    const live2 = coord.registerNew({
      key: 'p1-1b::chat',
      sessionId: 'acp-p1-1b',
      link: dummyLink,
      options: opts,
      systemViaMeta: false,
    })
    await coord.markInFlightBeforePrompt(live2)
    coord.advance(live2, opts, [], true, 'failed', { allowFreshRetry: true })
    await store.flush()
    expect(coord.getLive('p1-1b::chat')).toBeUndefined()
    expect((await readSessionMap(dir))['p1-1b::chat']).toMatchObject({ inFlight: true })

    const reloadedStore = createFileSessionStore(dir)
    const reloadedCoord = new SessionCoordinator('/work', reloadedStore)
    try {
      expect(
        await reloadedCoord.decide({
          key: 'p1-1b::chat',
          options: opts,
          hasPriorHistory: true,
          resumeEnabled: true,
          hasValidBridgeScope: () => true,
        }),
      ).toMatchObject({ kind: 'unrecoverable' })
      expect(await reloadedStore.get('p1-1b::chat')).toMatchObject({ inFlight: true })
    } finally {
      await reloadedStore.close()
      await store.close()
    }
  })

  it('Batch 1 P1 #3: evaluateCompactionForkSource blocks cancelled/stale post-restart compaction & retired-dev unseen tail, and PromptTurn.resume resets lastMessageId', () => {
    const sys = createSystemMessage('SYS')
    const d1 = {
      role: 'developer',
      id: 'dev-p1-1',
      content: [{ type: 'text', text: 'snap-1' }],
      source: { kind: 'plugin-context' },
    } as unknown as RequestMessage
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'u1' }], source: { kind: 'user' } })
    const a1a = createAssistantMessage({
      content: [{ type: 'text', text: 'part1' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const a1b = createAssistantMessage({
      content: [{ type: 'text', text: 'part2' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const compactCmd: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'COMPACT' }] }
    const baseOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [sys, d1, u1],
    }
    const mergedHash = outputHash([...a1a.content, ...a1b.content])
    const rec: Parameters<typeof evaluateCompactionForkSource>[0] = {
      sessionId: 'acp-comp-src',
      cwd: '/work',
      sentCount: 6,
      sentHash: prefixHash([sys, d1, u1, a1a, a1b, u1]),
      coreSentCount: 5,
      coreSentHash: corePrefixHash([sys, d1, u1, a1a, a1b, u1]),
      sentDeveloperDigests: developerMessageDigests([sys, d1, u1, a1a, a1b, u1]),
      outputHash: mergedHash,
      route: routeFingerprint(baseOpts),
      routeBase: routeBaseFingerprint(baseOpts),
      routeSystem: routeSystemFingerprint(baseOpts),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      turnMessageIds: { [turnAnchorKey(prefixHash(baseOpts.messages), mergedHash)]: 'step-3' },
    }

    // 1. cancelled 源会话必须拒绝分叉
    expect(
      evaluateCompactionForkSource(
        { ...rec, cancelled: true },
        { ...baseOpts, messages: [sys, d1, u1, a1a, a1b, compactCmd] },
        '/work',
      ).ok,
    ).toBe(false)

    // 2. 重启后二次压缩（含 compact-checkpoint 且未命中旧源会话 turnMessageIds）必须拒绝分叉
    const checkpoint = {
      ...createUserMessage({ content: [{ type: 'text', text: '<summary/>' }], source: { kind: 'user' } }),
      source: { kind: 'compact-checkpoint' },
    } as unknown as RequestMessage
    const aPost = createAssistantMessage({
      content: [{ type: 'text', text: 'after-compact' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    expect(
      evaluateCompactionForkSource(rec, { ...baseOpts, messages: [sys, checkpoint, u1, aPost, compactCmd] }, '/work')
        .ok,
    ).toBe(false)

    // 3. 连续多条 assistant 消息正确合并计算 outputHash 命中 turnMessageIds
    const multiAsst = evaluateCompactionForkSource(
      rec,
      { ...baseOpts, messages: [sys, d1, u1, a1a, a1b, compactCmd] },
      '/work',
    )
    expect(multiAsst.ok).toBe(true)
    if (multiAsst.ok) expect(multiAsst.source.forkMessageId).toBe('step-3')
    const cutoff = { ...baseOpts, messages: [sys, d1, u1, a1a, a1b, compactCmd] }
    const unrelated = createUserMessage({ content: [{ type: 'text', text: 'other' }], source: { kind: 'user' } })
    expect(
      evaluateCompactionForkSource(rec, { ...cutoff, messages: [sys, d1, unrelated, a1a, a1b, compactCmd] }, '/work')
        .ok,
    ).toBe(false)
    for (const turnMessageIds of [
      undefined,
      { [mergedHash]: 'legacy' },
      Object.fromEntries(Array.from({ length: 64 }, (_, i) => [String(i).padStart(64, '0'), 'old'])),
    ])
      expect(evaluateCompactionForkSource({ ...rec, turnMessageIds }, cutoff, '/work').ok).toBe(false)

    // 4. developer 退休导致总长变短并夹带未见消息时不得绕过校验
    const devRec: Parameters<typeof evaluateCompactionForkSource>[0] = {
      ...rec,
      sentCount: 3,
      sentHash: prefixHash([sys, d1, u1]),
      coreSentCount: 2,
      coreSentHash: corePrefixHash([sys, d1, u1]),
      sentDeveloperDigests: developerMessageDigests([sys, d1, u1]),
      outputHash: outputHash(a1a.content),
      turnMessageIds: undefined,
    }
    const unseen = createUserMessage({ content: [{ type: 'text', text: 'unseen' }], source: { kind: 'user' } })
    expect(
      evaluateCompactionForkSource(devRec, { ...baseOpts, messages: [sys, u1, unseen, compactCmd] }, '/work').ok,
    ).toBe(false)

    // 5. PromptTurn.resume() 重置 lastMessageId，避免 Step 2 错绑 Step 1 的 messageId
    const turn = new PromptTurn('sid-msgid', {
      link: {} as AgentLink,
      bridge: { hasPending: () => false } as never,
      bridgeOwner: 'sid-msgid',
      promptTimeoutMs: 10_000,
      parkSettleMs: 5,
      onTerminate: () => undefined,
    })
    turn.handleSessionUpdate({
      sessionId: 'sid-msgid',
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-1', content: { type: 'text', text: 'step1' } },
    } as never)
    expect(turn.lastMessageId).toBe('step-1')
    turn.resume()
    expect(turn.lastMessageId).toBeUndefined()
  })

  it('Batch 2 P2 #2, #3, #4: resume -32002 self-heals on retry, budget preserves agent-only history, incrementalMessages orders schedule/im/webhook, !resumeEnabled allows foreign switchback, and PromptTurn.resume catches empty Step 2', async () => {
    // 1. P2 #3: 无直接用户请求（仅 subagent/host 消息）超预算时绝不清空整段对话
    const sys = createSystemMessage('SYS')
    const sub1 = createUserMessage({
      content: [{ type: 'text', text: 'A'.repeat(200) }],
      source: { kind: 'agent-message' } as never,
    })
    const asst1 = createAssistantMessage({
      content: [{ type: 'text', text: 'working' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr1 = createToolResultMessage({
      callId: ToolCallId('c-b2'),
      content: [{ type: 'text', text: 'tool-out' }],
      isError: false,
    })
    const fitted = fitMessagesToBudget([sys, sub1, asst1, tr1], 0, 260)
    expect(fitted.messages.some((m) => m.role === 'assistant')).toBe(true)
    expect(fitted.messages.some((m) => m.role === 'tool')).toBe(true)

    // 2. P2 #3: incrementalMessages 将 schedule/im/webhook 请求排在宿主通知之后
    const sched = createUserMessage({
      content: [{ type: 'text', text: 'scheduled task' }],
      source: { kind: 'schedule' } as never,
    })
    const notice = createUserMessage({
      content: [{ type: 'text', text: 'time tick' }],
      source: { kind: 'time-context' } as never,
    })
    const inc = incrementalMessages([sys, sched, notice], 1)
    expect(inc[inc.length - 1]).toBe(sched)

    // 3. P2 #4: TurnRegistry 宽限超时强回收期间不被 settled 提前抢跑，且 dispose 解除挂起等待
    const dir = mkdtempSync(join(tmpdir(), 'agy-b2-p2-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)

    // 4. P2 #4: PromptTurn.resume() 重置 #hasOutput，Step 2 空回复正确报 AGY_EMPTY_RESPONSE
    let promptResolver!: (res: { stopReason: 'end_turn' }) => void
    const turn = new PromptTurn('sid-empty-step2', {
      link: {
        prompt: () =>
          new Promise<{ stopReason: 'end_turn' }>((r) => {
            promptResolver = r
          }),
        cancel: async () => undefined,
      } as unknown as AgentLink,
      bridge: { hasPending: () => true, deliverResults: async () => undefined } as never,
      bridgeOwner: 'sid-empty-step2',
      promptTimeoutMs: 10_000,
      parkSettleMs: 1,
      onTerminate: () => undefined,
    })
    turn.startPrompt([{ type: 'text', text: 'go' }])
    turn.handleParkedCall({ callId: 'c1', name: 'read', arguments: '{}' })
    const step1Chunks: StreamChunk[] = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step1Chunks.push(chunk)
    }
    expect(step1Chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
    turn.resume()
    promptResolver({ stopReason: 'end_turn' })
    const step2Chunks: StreamChunk[] = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step2Chunks.push(chunk)
    }
    expect(step2Chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'AGY_EMPTY_RESPONSE' } },
    })

    // 5. P2 #2: session/resume 遇 -32002 登记 allowFreshRetry，下一轮重试平滑 reset-fresh；
    //    且 openNew 瞬态失败后保留重试令牌
    let resumeCalls = 0
    let newCalls = 0
    let failFirstNew = true
    const mockOpts = configOptionsFor('gemini-4-neon', 'high')
    let activeHandlers: AgentLinkHandlers | undefined
    const link = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => {
        activeHandlers = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      resumeSession: async () => {
        resumeCalls += 1
        throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'not found', {
          jsonRpc: { code: -32002, message: 'not found' },
        })
      },
      newSession: async () => {
        newCalls += 1
        if (failFirstNew) {
          failFirstNew = false
          throw new Error('transient spawn failure')
        }
        return { sessionId: `acp-b2-new-${newCalls}`, configOptions: mockOpts }
      },
      setConfigOption: async () => ({ configOptions: mockOpts }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string }) => {
        activeHandlers?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'healed' } },
        })
        return { stopReason: 'end_turn' as const }
      },
    } as unknown as AgentLink
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'u1' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: 'a1' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'u2' }], source: { kind: 'user' } })
    const seedOpts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      sessionId: 'resume-32002' as GenerateOptions['sessionId'],
      messages: [u1],
    }
    store.set('resume-32002::chat', {
      sessionId: 'stale-remote-sid',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([u1]),
      outputHash: outputHash(a1.content),
      route: routeFingerprint(seedOpts),
      routeBase: routeBaseFingerprint(seedOpts),
      routeSystem: routeSystemFingerprint(seedOpts),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    })
    await store.flush()
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: new CatalogStore({ cacheDir: dir }),
      sessionStore: store,
      getLink: async (h) => {
        activeHandlers = h
        return link
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })
    const nextOpts: GenerateOptions = { ...seedOpts, messages: [u1, a1, u2] }
    try {
      // 第 1 次：resume 命中 -32002 报错并留下 allowFreshRetry
      await expect(
        (async () => {
          for await (const _ of adapter.stream(nextOpts)) {
            /* noop */
          }
        })(),
      ).rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })
      expect(resumeCalls).toBe(1)
      // 第 2 次：openNew 瞬态失败，仍须保留 allowFreshRetry
      await expect(
        (async () => {
          for await (const _ of adapter.stream(nextOpts)) {
            /* noop */
          }
        })(),
      ).rejects.toThrow('transient spawn failure')
      expect(newCalls).toBe(1)
      // 第 3 次：成功重建新会话并完成回复
      let fin = ''
      for await (const c of adapter.stream(nextOpts)) if (c.type === 'finish') fin = c.reason.kind
      expect(fin).toBe('stop')
      expect(newCalls).toBe(2)
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })

  it('Issue #23: persists resetPending placeholder across all reset-fresh / -32002 paths so process restarts after transient openNew failures self-heal instead of deadlocking', async () => {
    const defaultConfigOptions = [
      {
        id: 'model',
        category: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Neon' }],
      },
      {
        id: 'thought_level',
        category: 'thought_level',
        name: 'Effort',
        type: 'select',
        currentValue: 'low',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' },
        ],
      },
    ]
    const makeNotFoundError = () =>
      new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'ACP 请求被拒绝: Resource not found', {
        jsonRpc: { code: -32002, message: 'Resource not found' },
      })
    // 1. 磁盘 reset-fresh（前缀变化）→ openNew 瞬态认证失败 → 彻底模拟进程重启（全新 store + adapter）→ 下一轮安全 reset-fresh 自愈
    {
      const dir = mkdtempSync(join(tmpdir(), 'agy-issue23-disk-'))
      dirs.push(dir)
      const sid = 'sess-issue23-disk' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'orig prompt' }], source: { kind: 'user' } })
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'orig reply' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u1Edited = createUserMessage({
        content: [{ type: 'text', text: 'edited prompt (prefix changed)' }],
        source: { kind: 'user' },
      })
      const u2 = createUserMessage({
        content: [{ type: 'text', text: 'follow up after restart' }],
        source: { kind: 'user' },
      })
      const seedOpts: GenerateOptions = {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('low'),
        sessionId: sid,
        messages: [u1],
      }
      const store1 = createFileSessionStore(dir)
      store1.set(`${String(sid)}::chat`, {
        sessionId: 'acp-old-disk',
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        route: routeFingerprint(seedOpts),
        routeBase: routeBaseFingerprint(seedOpts),
        routeSystem: routeSystemFingerprint(seedOpts),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        updatedAt: Date.now(),
      })
      await store1.flush()

      let failNew = true
      let activeHandlers: AgentLinkHandlers | undefined
      let newCount = 0
      const makeLink = (): AgentLink =>
        ({
          closed: false,
          capabilities: { loadSession: true, sessionCapabilities: { resume: {}, fork: {} } },
          async newSession() {
            newCount += 1
            if (failNew) throw new Error('ACP 请求被拒绝 (session/new): Authentication required')
            return { sessionId: `acp-healed-${newCount}`, configOptions: defaultConfigOptions }
          },
          async resumeSession() {
            throw new Error('should not resume resetPending entry')
          },
          async setConfigOption() {
            return {}
          },
          async prompt({ sessionId: s }: { sessionId: string }) {
            activeHandlers?.onSessionUpdate?.({
              sessionId: s,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'healed-ok' } },
            } as never)
            return { stopReason: 'end_turn' }
          },
          async cancel() {},
          async closeSession() {},
          async dispose() {},
        }) as unknown as AgentLink

      const nextOpts: GenerateOptions = { ...seedOpts, messages: [u1Edited, a1, u2] }
      const adapter1 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        sessionStore: store1,
        getLink: async (h) => {
          activeHandlers = h
          return makeLink()
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        await expect(
          (async () => {
            for await (const _ of adapter1.stream(nextOpts)) {
              /* noop */
            }
          })(),
        ).rejects.toThrow(/Authentication required/)
        // 磁盘映射不得被删空，必须带有 resetPending: true
        const onDisk = (await readSessionMap(dir))[`${String(sid)}::chat`]
        expect(onDisk).toMatchObject({ sessionId: 'acp-old-disk', resetPending: true })
        // 压缩分叉必须跳过 resetPending 源会话
        expect(evaluateCompactionForkSource(onDisk!, nextOpts, '/work').ok).toBe(false)
      } finally {
        await adapter1.dispose()
        await store1.close()
      }

      // 模拟进程完全重启：全新 store 从磁盘加载，内存 #recoverableFreshResets 全空
      failNew = false
      const store2 = createFileSessionStore(dir)
      const adapter2 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        sessionStore: store2,
        getLink: async (h) => {
          activeHandlers = h
          return makeLink()
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        let finishKind = ''
        let text = ''
        for await (const chunk of adapter2.stream(nextOpts)) {
          if (chunk.type === 'text-delta') text += chunk.text
          if (chunk.type === 'finish') finishKind = chunk.reason.kind
        }
        expect(finishKind).toBe('stop')
        expect(text).toBe('healed-ok')
        await store2.flush()
        // 新会话成功完成后，磁盘条目已覆写为新 sessionId 且清除 resetPending
        const healedDisk = (await readSessionMap(dir))[`${String(sid)}::chat`]
        expect(healedDisk?.sessionId).toBe('acp-healed-2')
        expect(healedDisk?.resetPending).toBeUndefined()
      } finally {
        await adapter2.dispose()
        await store2.close()
      }
    }

    // 2. 覆盖其余 7 处路径：live(accountRevision / first-tools) + resume(-32002) + setConfigOption(-32002) + prompt(-32002) + buildFullPrompt 失败
    {
      const dir = mkdtempSync(join(tmpdir(), 'agy-issue23-all-'))
      dirs.push(dir)
      const store = createFileSessionStore(dir)
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
      const a1 = createAssistantMessage({
        content: [{ type: 'text', text: 'hello' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u2 = createUserMessage({ content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } })
      const baseOpts: GenerateOptions = {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('low'),
        messages: [u1],
      }
      const makeEntry = (id: string) => ({
        sessionId: id,
        cwd: '/work',
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        route: routeFingerprint(baseOpts),
        routeBase: routeBaseFingerprint(baseOpts),
        routeSystem: routeSystemFingerprint(baseOpts),
        routeVersion: ROUTE_FINGERPRINT_VERSION,
        accountId: 'acc-1',
        updatedAt: Date.now(),
      })

      // 2a. live 账号重登 (L477) & 首次启用工具 (L490) 均保留 resetPending 占位
      const coord = new SessionCoordinator('/work', store)
      for (const [k, mode] of [
        ['relogin::chat', 'relogin'],
        ['tools::chat', 'tools'],
      ] as const) {
        const entry = makeEntry(`acp-${mode}`)
        store.set(k, entry)
        await store.flush()
        coord.registerResumed({
          key: k,
          entry,
          link: { closed: false } as AgentLink,
          usesTools: false,
          accountRevision: 1,
        })
        const decision = await coord.decide({
          key: k,
          options: {
            ...baseOpts,
            messages: [u1, a1, u2],
            ...(mode === 'tools'
              ? { tools: [{ name: 't1', description: 'd', parameters: { type: 'object', properties: {} } }] }
              : {}),
          },
          hasPriorHistory: true,
          resumeEnabled: true,
          hasValidBridgeScope: () => true,
          currentAccountId: 'acc-1',
          currentAccountRevision: mode === 'relogin' ? 2 : 1,
        })
        expect(decision.kind).toBe('reset-fresh')
        expect((await readSessionMap(dir))[k]).toMatchObject({ sessionId: `acp-${mode}`, resetPending: true })
      }

      // 2b. session/resume 命中 -32002 → 抛错同时写盘 resetPending: true，跨重启新 adapter 自动 reset-fresh
      const sidResume = 'sess-issue23-resume' as GenerateOptions['sessionId']
      store.set(`${String(sidResume)}::chat`, makeEntry('acp-gone-resume'))
      await store.flush()
      let activeHandlers: AgentLinkHandlers | undefined
      let newCalls = 0
      const mkResumeLink = (): AgentLink =>
        ({
          closed: false,
          capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
          async newSession() {
            newCalls += 1
            return { sessionId: `acp-reborn-${newCalls}`, configOptions: defaultConfigOptions }
          },
          async resumeSession() {
            throw makeNotFoundError()
          },
          async setConfigOption() {
            return {}
          },
          async prompt({ sessionId: s }: { sessionId: string }) {
            activeHandlers?.onSessionUpdate?.({
              sessionId: s,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reborn' } },
            } as never)
            return { stopReason: 'end_turn' }
          },
          async cancel() {},
          async closeSession() {},
          async dispose() {},
        }) as unknown as AgentLink
      const resumeOpts: GenerateOptions = { ...baseOpts, sessionId: sidResume, messages: [u1, a1, u2] }
      const aResume1 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        sessionStore: store,
        getLink: async (h) => {
          activeHandlers = h
          return mkResumeLink()
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      await expect(
        (async () => {
          for await (const _ of aResume1.stream(resumeOpts)) {
            /* noop */
          }
        })(),
      ).rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })
      expect((await readSessionMap(dir))[`${String(sidResume)}::chat`]).toMatchObject({
        sessionId: 'acp-gone-resume',
        resetPending: true,
      })
      await aResume1.dispose()
      await store.close()

      // 重启后直接自愈
      const storeRestart = createFileSessionStore(dir)
      const aResume2 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dir }),
        sessionStore: storeRestart,
        getLink: async (h) => {
          activeHandlers = h
          return mkResumeLink()
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        let text = ''
        for await (const c of aResume2.stream(resumeOpts)) if (c.type === 'text-delta') text += c.text
        expect(text).toBe('reborn')
        expect(newCalls).toBe(1)
      } finally {
        await aResume2.dispose()
        await storeRestart.close()
      }

      // 2c. 复用会话 set_config_option 命中 -32002 且紧接着 openNew 失败 → 磁盘保留 resetPending: true，重启后自愈
      const dirCfg = mkdtempSync(join(tmpdir(), 'agy-issue23-cfg-'))
      dirs.push(dirCfg)
      const storeCfg1 = createFileSessionStore(dirCfg)
      const sidCfg = 'sess-issue23-cfg' as GenerateOptions['sessionId']
      let cfgNewCalls = 0
      let failCfgNew = false
      let failSetCfgNotFound = false
      let cfgHandlers: AgentLinkHandlers | undefined
      const cfgLink = {
        closed: false,
        capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        async newSession() {
          cfgNewCalls += 1
          if (failCfgNew) throw new Error('transient newSession failure')
          return {
            sessionId: `acp-cfg-${cfgNewCalls}`,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                name: 'Model',
                type: 'select',
                currentValue: 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Neon' }],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                name: 'Effort',
                type: 'select',
                currentValue: 'low',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          }
        },
        async resumeSession() {
          throw new Error('should not resume resetPending entry')
        },
        async setConfigOption({ configId, value }: { configId: string; value: string }) {
          if (failSetCfgNotFound) throw makeNotFoundError()
          return {
            configOptions: [
              {
                id: 'model',
                category: 'model',
                name: 'Model',
                type: 'select',
                currentValue: configId === 'model' ? value : 'gemini-4-neon',
                options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                name: 'Effort',
                type: 'select',
                currentValue: configId === 'thought_level' ? value : 'low',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          }
        },
        async prompt({ sessionId: s }: { sessionId: string }) {
          cfgHandlers?.onSessionUpdate?.({
            sessionId: s,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok-${s}` } },
          } as never)
          return { stopReason: 'end_turn' }
        },
        async cancel() {},
        async closeSession() {},
        async dispose() {},
      } as unknown as AgentLink
      const aCfg1 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dirCfg }),
        sessionStore: storeCfg1,
        getLink: async (h) => {
          cfgHandlers = h
          return cfgLink
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      const rCfg1Blocks: ContentBlock[] = []
      for await (const c of aCfg1.stream({ ...baseOpts, sessionId: sidCfg, messages: [u1] })) {
        if (c.type === 'block-end') rCfg1Blocks.push(c.block)
      }
      const aCfg1Msg = createAssistantMessage({
        content: rCfg1Blocks,
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      // 切档位触发 set_config_option 报 -32002，紧接着 openNew 瞬态失败
      failSetCfgNotFound = true
      failCfgNew = true
      const cfgTurn2Opts: GenerateOptions = {
        ...baseOpts,
        sessionId: sidCfg,
        reasoningEffort: ReasoningEffortId('high'),
        messages: [u1, aCfg1Msg, u2],
      }
      await expect(
        (async () => {
          for await (const _ of aCfg1.stream(cfgTurn2Opts)) {
            /* noop */
          }
        })(),
      ).rejects.toThrow('transient newSession failure')
      expect((await readSessionMap(dirCfg))[`${String(sidCfg)}::chat`]).toMatchObject({
        sessionId: 'acp-cfg-1',
        resetPending: true,
      })
      await aCfg1.dispose()
      await storeCfg1.close()

      // 重启后恢复
      failSetCfgNotFound = false
      failCfgNew = false
      const storeCfg2 = createFileSessionStore(dirCfg)
      const aCfg2 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dirCfg }),
        sessionStore: storeCfg2,
        getLink: async (h) => {
          cfgHandlers = h
          return cfgLink
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        let text = ''
        for await (const c of aCfg2.stream(cfgTurn2Opts)) if (c.type === 'text-delta') text += c.text
        expect(text).toBe('ok-acp-cfg-3')
      } finally {
        await aCfg2.dispose()
        await storeCfg2.close()
      }

      // Ошибка -32002 после отправки prompt не доказывает, что действие не выполнялось.
      const dirRun = mkdtempSync(join(tmpdir(), 'agy-issue23-run-'))
      dirs.push(dirRun)
      const storeRun1 = createFileSessionStore(dirRun)
      const sidRun = 'sess-issue23-run' as GenerateOptions['sessionId']
      let runNewCalls = 0
      let failPromptNotFound = false
      let runHandlers: AgentLinkHandlers | undefined
      const runLink = {
        closed: false,
        capabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        async newSession() {
          runNewCalls += 1
          return { sessionId: `acp-run-${runNewCalls}`, configOptions: defaultConfigOptions }
        },
        async resumeSession() {
          throw new Error('should not resume resetPending entry')
        },
        async setConfigOption() {
          return {}
        },
        async prompt({ sessionId: s }: { sessionId: string }) {
          if (failPromptNotFound) throw makeNotFoundError()
          runHandlers?.onSessionUpdate?.({
            sessionId: s,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `run-${s}` } },
          } as never)
          return { stopReason: 'end_turn' }
        },
        async cancel() {},
        async closeSession() {},
        async dispose() {},
      } as unknown as AgentLink
      const aRun1 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dirRun }),
        sessionStore: storeRun1,
        getLink: async (h) => {
          runHandlers = h
          return runLink
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      const rRun1Blocks: ContentBlock[] = []
      for await (const c of aRun1.stream({ ...baseOpts, sessionId: sidRun, messages: [u1] })) {
        if (c.type === 'block-end') rRun1Blocks.push(c.block)
      }
      const aRun1Msg = createAssistantMessage({
        content: rRun1Blocks,
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      failPromptNotFound = true
      const runTurn2Opts: GenerateOptions = { ...baseOpts, sessionId: sidRun, messages: [u1, aRun1Msg, u2] }
      let errFinish = ''
      for await (const c of aRun1.stream(runTurn2Opts)) {
        if (c.type === 'finish') errFinish = c.reason.kind
      }
      expect(errFinish).toBe('error')
      await storeRun1.flush()
      expect((await readSessionMap(dirRun))[`${String(sidRun)}::chat`]).toMatchObject({
        sessionId: 'acp-run-1',
        sentHash: prefixHash(runTurn2Opts.messages),
        inFlight: true,
      })
      await aRun1.dispose()
      await storeRun1.close()

      failPromptNotFound = false
      const storeRun2 = createFileSessionStore(dirRun)
      const aRun2 = new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore({ cacheDir: dirRun }),
        sessionStore: storeRun2,
        getLink: async (h) => {
          runHandlers = h
          return runLink
        },
        recycleLink: async () => undefined,
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })
      try {
        const run = async (options: GenerateOptions) => {
          let text = ''
          for await (const c of aRun2.stream(options)) if (c.type === 'text-delta') text += c.text
          return text
        }
        await expect(run(runTurn2Opts)).rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })
        expect(runNewCalls).toBe(1)
        const newInput = createUserMessage({
          content: [{ type: 'text', text: 'новый запрос' }],
          source: { kind: 'user' },
        })
        expect(await run({ ...runTurn2Opts, messages: [...runTurn2Opts.messages, newInput] })).toBe('run-acp-run-2')
      } finally {
        await aRun2.dispose()
        await storeRun2.close()
      }
    }
  })

  it('tolerates DSH tool-result-pruner and image/offload across ContinuationState, live reuse, persisted resume, and mid-turn compaction fork without cold replay while rejecting tampering', async () => {
    const sys = createSystemMessage('SYS_PRUNE')
    const imgBlock = {
      type: 'image' as const,
      attachmentId: 'att-img-1',
      mediaType: 'image/png',
    } as unknown as ContentBlock
    const offloadedImgBlock = {
      ...imgBlock,
      offloaded: true,
    } as unknown as ContentBlock
    const u1 = createUserMessage({
      content: [{ type: 'text', text: 'inspect files' }, imgBlock],
      source: { kind: 'user' },
    })
    const u1Offloaded = {
      ...u1,
      content: [{ type: 'text', text: 'inspect files' }, offloadedImgBlock],
    } as unknown as RequestMessage
    const u1Tampered = {
      ...u1,
      content: [{ type: 'text', text: 'tampered text' }, offloadedImgBlock],
    } as unknown as RequestMessage

    const c1 = ToolCallId('call-prune-1')
    const c2 = ToolCallId('call-prune-2')
    const a1 = createAssistantMessage({
      content: [{ type: 'tool-call', id: c1, name: 'read', arguments: '{"path":"a.ts"}' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    // 原文本自身就包含标记字面量，验证多次出现标记时也能精准匹配真实头尾前后缀
    const origToolText = `HEAD_ALPHA_${DSH_TOOL_RESULT_PRUNE_MARKER}_${'M'.repeat(12_000)}_TAIL_OMEGA`
    const tr1 = createToolResultMessage({
      callId: c1,
      content: [{ type: 'text', text: origToolText }, imgBlock],
      isError: false,
    })
    const tr1Pruned = {
      ...tr1,
      content: [
        {
          type: 'text',
          text: `HEAD_ALPHA_${DSH_TOOL_RESULT_PRUNE_MARKER}_${'M'.repeat(40)}${DSH_TOOL_RESULT_PRUNE_MARKER}${'M'.repeat(40)}_TAIL_OMEGA`,
        },
        offloadedImgBlock,
      ],
    } as unknown as RequestMessage
    const tr1TamperedWithMarker = {
      ...tr1,
      content: [{ type: 'text', text: `HEAD_ALPHA_${DSH_TOOL_RESULT_PRUNE_MARKER}FORGED_TAIL` }, imgBlock],
    } as unknown as RequestMessage
    const tr1TamperedPlain = {
      ...tr1,
      content: [{ type: 'text', text: 'completely replaced content' }, imgBlock],
    } as unknown as RequestMessage
    const tr1FlipError = {
      ...tr1Pruned,
      isError: true,
    } as unknown as RequestMessage

    // 1. historyMessageMatches 精确验证
    expect(historyMessageMatches(tr1, tr1Pruned)).toBe(true)
    expect(historyMessageMatches(u1, u1Offloaded)).toBe(true)
    expect(historyMessageMatches(u1Offloaded, u1)).toBe(false)
    expect(historyMessageMatches(u1, u1Tampered)).toBe(false)
    expect(historyMessageMatches(tr1, tr1TamperedWithMarker)).toBe(false)
    expect(historyMessageMatches(tr1, tr1TamperedPlain)).toBe(false)
    expect(historyMessageMatches(tr1, tr1FlipError)).toBe(false)

    // 2. ContinuationState 步间工具续轮容忍 prune + image/offload，仍严格拒绝篡改
    const step1Opts: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      messages: [sys, u1, a1, tr1],
    }
    const cont = new ContinuationState(step1Opts)
    const call2Block: ToolCallBlock = { type: 'tool-call', id: c2, name: 'grep', arguments: '{}' }
    cont.emitted(call2Block)
    const a2 = createAssistantMessage({
      content: [call2Block],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr2 = createToolResultMessage({ callId: c2, content: [{ type: 'text', text: 'grep ok' }], isError: false })
    expect(cont.accepts({ ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, a2, tr2] }, 1)).toBe(true)
    expect(cont.accepts({ ...step1Opts, messages: [sys, u1, a1, tr1TamperedWithMarker, a2, tr2] }, 1)).toBe(false)
    expect(cont.accepts({ ...step1Opts, messages: [sys, u1, a1, tr1TamperedPlain, a2, tr2] }, 1)).toBe(false)
    expect(cont.accepts({ ...step1Opts, messages: [sys, u1Tampered, a1, tr1Pruned, a2, tr2] }, 1)).toBe(false)

    // 3. 跨轮复用（内存 sentMessages）与跨进程 resume（持久化 coreSkeletonHash）容忍 prune + image/offload，拒绝普通篡改
    const a2Final = createAssistantMessage({
      content: [{ type: 'text', text: 'done turn 1' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'next turn' }], source: { kind: 'user' } })
    const sentBeforePrune = [sys, u1, a1, tr1]
    const liveRec = {
      sessionId: 'acp-prune-live',
      cwd: '/work',
      sentCount: sentBeforePrune.length,
      sentHash: prefixHash(sentBeforePrune),
      coreSentCount: coreMessages(sentBeforePrune).length,
      coreSentHash: corePrefixHash(sentBeforePrune),
      coreSkeletonHash: coreSkeletonPrefixHash(sentBeforePrune),
      sentDeveloperDigests: developerMessageDigests(sentBeforePrune),
      sentMessages: sentBeforePrune,
      outputHash: outputHash(a2Final.content),
      route: routeFingerprint(step1Opts),
      routeBase: routeBaseFingerprint(step1Opts),
      routeSystem: routeSystemFingerprint(step1Opts),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
    }
    expect(
      evaluateRecordContinuity(
        liveRec,
        { ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, a2Final, u2] },
        '/work',
      ).ok,
    ).toBe(true)
    expect(
      evaluateRecordContinuity(
        liveRec,
        { ...step1Opts, messages: [sys, u1, a1, tr1TamperedWithMarker, a2Final, u2] },
        '/work',
      ).ok,
    ).toBe(false)

    const dir = mkdtempSync(join(tmpdir(), 'agy-prune-resume-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const { sentMessages: _dropMem, ...diskBase } = liveRec
    store.set('dsh-prune::chat', { ...diskBase, updatedAt: Date.now() })
    await store.flush()
    const reloaded = (await readSessionMap(dir))['dsh-prune::chat']!
    expect(reloaded.coreSkeletonHash).toBe(liveRec.coreSkeletonHash)
    expect(
      evaluateRecordContinuity(
        reloaded,
        { ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, a2Final, u2] },
        '/work',
      ).ok,
    ).toBe(true)
    // 无 prune 标记且无 image offload 的纯篡改在跨进程重启后仍被严格拒绝
    expect(
      evaluateRecordContinuity(
        reloaded,
        { ...step1Opts, messages: [sys, u1, a1, tr1TamperedPlain, a2Final, u2] },
        '/work',
      ).ok,
    ).toBe(false)
    await store.close()

    // 4. evaluateCompactionForkSource：截断点落在多步工具回合中间的 tool/result（且含 prune）也能精确通过，支持步间 context-overflow 未交付工具结果
    const compactCmd: RequestMessage = { role: 'user', content: [{ type: 'text', text: 'SUMMARIZE' }] }
    const sentLong = [sys, u1, a1, tr1, a2, tr2]
    const c3 = ToolCallId('call-prune-3')
    const a3Call = createAssistantMessage({
      content: [{ type: 'tool-call', id: c3, name: 'bash', arguments: '{"cmd":"ls"}' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const tr3 = createToolResultMessage({ callId: c3, content: [{ type: 'text', text: 'file1.ts' }], isError: false })
    const longRec = {
      ...liveRec,
      sentCount: sentLong.length,
      sentHash: prefixHash(sentLong),
      coreSentCount: coreMessages(sentLong).length,
      coreSentHash: corePrefixHash(sentLong),
      coreSkeletonHash: coreSkeletonPrefixHash(sentLong),
      sentMessages: sentLong,
      outputHash: outputHash(a3Call.content),
      turnMessageIds: { [outputHash(a2Final.content)]: 'step-1' },
    }
    // 4a. 截断点落在被 prune 的 tr1（role='tool'），保留 [a2, tr2, a3Call, tr3] 尾巴
    const cutoffToolCheck = evaluateCompactionForkSource(
      longRec,
      { ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, compactCmd] },
      '/work',
    )
    expect(cutoffToolCheck.ok).toBe(true)
    if (cutoffToolCheck.ok) {
      expect(cutoffToolCheck.source.truncatedPrefix).toBe(true)
      expect(cutoffToolCheck.source.forkMessageId).toBeUndefined()
    }
    const cutoffBlocks = await buildCompactionDeltaPrompt([sys, u1Offloaded, a1, tr1Pruned, compactCmd], {
      supported: false,
      truncatedPrefix: true,
    })
    const cutoffText = cutoffBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(cutoffText).toContain(COMPACTION_SCOPE_OPEN)
    expect(cutoffText).toContain(`[tool-result:${c1}]`)

    // 4b. 步间 context-overflow（retainTokens=0）包含刚执行尚未交付给 ACP 的 tr3：作为 extraUndeliveredMessages 透传
    const overflowCheck = evaluateCompactionForkSource(
      longRec,
      { ...step1Opts, messages: [sys, u1Offloaded, a1, tr1Pruned, a2, tr2, a3Call, tr3, compactCmd] },
      '/work',
    )
    expect(overflowCheck.ok).toBe(true)
    if (overflowCheck.ok) {
      expect(overflowCheck.source.extraUndeliveredMessages).toEqual([tr3])
    }
    // 4c. 篡改历史工具结果或夹带未见用户输入仍被严格拒绝
    expect(
      evaluateCompactionForkSource(
        longRec,
        { ...step1Opts, messages: [sys, u1, a1, tr1TamperedWithMarker, compactCmd] },
        '/work',
      ).ok,
    ).toBe(false)

    // 5. 端到端 Adapter：回合挂起等待 MCP 工具回包时，先遇 prune 续轮不断，再遇步间 purpose='compaction' 直接走 session/fork 且原挂起回合不受影响
    const dir2 = mkdtempSync(join(tmpdir(), 'agy-midturn-compact-'))
    dirs.push(dir2)
    const store2 = createFileSessionStore(dir2)
    const catalog2 = new CatalogStore({ cacheDir: dir2, loadCliModels: async () => [] })
    const modelOpts: SessionConfigOption[] = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-neon',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ] as unknown as SessionConfigOption[]
    let idSeq = 0
    let handlers2: AgentLinkHandlers | undefined
    const newSessions2: string[] = []
    const forkSessions2: string[] = []
    const prompts2 = new Map<string, string[]>()
    let mcpUrl = ''
    let mcpHeaders: Record<string, string> = {}
    const toolSchema: ToolSchema = {
      name: 'probe_tool',
      description: 'Probe tool',
      parameters: { type: 'object', properties: { n: { type: 'number' } } },
    }
    const callBridgeTool = async (n: number): Promise<string> => {
      const client = new Client({ name: 'mock-agy', version: '1.0.0' })
      const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: mcpHeaders },
      })
      await client.connect(transport)
      try {
        const res = await client.callTool({ name: 'probe_tool', arguments: { n } })
        const content = (res.content ?? []) as Array<{ type: string; text?: string }>
        return content.map((b) => b.text ?? '').join('')
      } finally {
        await client.close()
      }
    }
    const mockLink2 = {
      closed: false,
      initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
      setHandlers: (h: AgentLinkHandlers) => {
        handlers2 = h
      },
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async (p: {
        mcpServers?: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }>
      }) => {
        const sid = `acp-mt-${++idSeq}`
        newSessions2.push(sid)
        const srv = p.mcpServers?.[0]
        if (srv?.url) {
          mcpUrl = srv.url
          mcpHeaders = Object.fromEntries((srv.headers ?? []).map((h) => [h.name, h.value]))
        }
        return { sessionId: sid, configOptions: modelOpts }
      },
      forkSession: async (p: { sessionId: string }) => {
        const sid = `acp-mt-fork-${++idSeq}`
        forkSessions2.push(`${p.sessionId}->${sid}`)
        return { sessionId: sid, configOptions: modelOpts }
      },
      resumeSession: async (p: { sessionId: string }) => ({ sessionId: p.sessionId, configOptions: modelOpts }),
      setConfigOption: async () => ({ configOptions: modelOpts }),
      setMode: async () => ({}),
      closeSession: async () => undefined,
      cancel: async () => undefined,
      prompt: async (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const txt = p.prompt.map((b) => b.text ?? '').join('\n')
        prompts2.set(p.sessionId, [...(prompts2.get(p.sessionId) ?? []), txt])
        if (p.sessionId.startsWith('acp-mt-fork-')) {
          handlers2?.onSessionUpdate?.({
            sessionId: p.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FORKED_MIDTURN_SUMMARY' } },
          } as never)
          return { stopReason: 'end_turn' as const }
        }
        // 主会话执行连续 3 步工具调用（不退出同一 ACP prompt），测试步间 prune 续轮 + 步间挂起 session/fork
        const r1 = await callBridgeTool(1)
        const r2 = await callBridgeTool(2)
        const r3 = await callBridgeTool(3)
        handlers2?.onSessionUpdate?.({
          sessionId: p.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `FINAL:${r1.slice(0, 10)}|${r2}|${r3}` },
          },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    } as unknown as AgentLink

    const adapter2 = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: catalog2,
      sessionStore: store2,
      getLink: async (h) => {
        handlers2 = h
        return mockLink2
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0, bridgeParkSettleMs: 15 }),
    })
    const collect = async (callOpts: GenerateOptions) => {
      const blocks: ContentBlock[] = []
      let text = ''
      let finishKind = ''
      for await (const chunk of adapter2.stream(callOpts)) {
        if (chunk.type === 'block-end') {
          blocks.push(chunk.block)
          if (chunk.block.type === 'text') text += chunk.block.text
        }
        if (chunk.type === 'finish') finishKind = chunk.reason.kind
      }
      return { blocks, text, finishKind }
    }

    const dshSid2 = 'dsh-midturn-prune' as GenerateOptions['sessionId']
    const userStart = createUserMessage({
      content: [{ type: 'text', text: 'start 3 steps' }],
      source: { kind: 'user' },
    })
    const s1 = await collect({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: dshSid2,
      tools: [toolSchema],
      messages: [sys, userStart],
    })
    expect(s1.finishKind).toBe('tool-calls')
    const tc1 = s1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
    const ma1 = createAssistantMessage({
      content: s1.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const bigRes1 = `STEP1_HEAD_${'Z'.repeat(16_000)}_STEP1_TAIL`
    const mtr1 = createToolResultMessage({ callId: tc1.id, content: [{ type: 'text', text: bigRes1 }], isError: false })

    // Step 2 正常交付 bigRes1
    const s2 = await collect({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: dshSid2,
      tools: [toolSchema],
      messages: [sys, userStart, ma1, mtr1],
    })
    expect(s2.finishKind).toBe('tool-calls')
    const tc2 = s2.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
    const ma2 = createAssistantMessage({
      content: s2.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const mtr2 = createToolResultMessage({
      callId: tc2.id,
      content: [{ type: 'text', text: 'STEP2_OK' }],
      isError: false,
    })

    // Step 3 之前 DSH 阶段 1 原地裁剪 mtr1 -> mtr1Pruned：必须原位续轮，绝不新开会话/冷重放！
    const mtr1Pruned = {
      ...mtr1,
      content: [
        {
          type: 'text',
          text: `STEP1_HEAD_${'Z'.repeat(50)}${DSH_TOOL_RESULT_PRUNE_MARKER}${'Z'.repeat(50)}_STEP1_TAIL`,
        },
      ],
    } as unknown as RequestMessage
    const s3 = await collect({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: dshSid2,
      tools: [toolSchema],
      messages: [sys, userStart, ma1, mtr1Pruned, ma2, mtr2],
    })
    expect(s3.finishKind).toBe('tool-calls')
    expect(newSessions2).toEqual(['acp-mt-1'])
    const tc3 = s3.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
    const ma3 = createAssistantMessage({
      content: s3.blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const mtr3 = createToolResultMessage({
      callId: tc3.id,
      content: [{ type: 'text', text: 'STEP3_OK' }],
      isError: false,
    })

    // 现在主会话正挂起在 Step 3 等 tc3 回包：步间触发阶段 2 LLM 摘要（截断点落在被 prune 的 mtr1Pruned 上）
    const midComp = await collect({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: dshSid2,
      purpose: 'compaction',
      messages: [sys, userStart, ma1, mtr1Pruned, compactCmd],
    })
    expect(midComp.finishKind).toBe('stop')
    expect(midComp.text).toBe('FORKED_MIDTURN_SUMMARY')
    expect(forkSessions2).toEqual(['acp-mt-1->acp-mt-fork-2'])
    expect(newSessions2).toEqual(['acp-mt-1'])
    const forkPrompt2 = prompts2.get('acp-mt-fork-2')?.[0] ?? ''
    expect(forkPrompt2).toContain(COMPACTION_SCOPE_OPEN)
    expect(forkPrompt2).toContain(`[tool-result:${tc1.id}]`)
    expect(forkPrompt2.length).toBeLessThan(2_000)

    // 验证原挂起回合毫发无损，继续交付 Step 3 结果仍可完成整轮
    const s4 = await collect({
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      sessionId: dshSid2,
      tools: [toolSchema],
      messages: [sys, userStart, ma1, mtr1Pruned, ma2, mtr2, ma3, mtr3],
    })
    expect(s4.finishKind).toBe('stop')
    expect(s4.text).toBe('FINAL:STEP1_HEAD|STEP2_OK|STEP3_OK')
    expect(newSessions2).toEqual(['acp-mt-1'])

    await adapter2.dispose()
    await store2.close()
  })

  it('Issue #26: tolerates retirement of transient user notice/snapshot injections across reuse, resume, continuation, and compaction fork while keeping recall/user strict', async () => {
    const sys = createSystemMessage('SYS')
    const dev = createDeveloperMessage({
      content: [{ type: 'text', text: 'dev-snapshot' }],
      source: { kind: 'tool-registry' } as never,
    })
    const autoRecallNotice = createUserMessage({
      content: [{ type: 'text', text: '[dsh-world auto-recall preview]' }],
      source: { kind: 'dsh-world-auto-recall', form: 'notice', summary: 'auto recall', worldId: 'default' } as never,
    })
    const alarmNotice = createUserMessage({
      content: [{ type: 'text', text: '[dsh-world alarm state]' }],
      source: { kind: 'dsh-world-alarm-state', form: 'notice', summary: 'alarm state' } as never,
    })
    const runtimeSnapshot = createUserMessage({
      content: [{ type: 'text', text: '[runtime context snapshot]' }],
      source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'env', text: 'ok' }] } as never,
    })
    const worldHistoryRecall = createUserMessage({
      content: [{ type: 'text', text: '[dsh-world recalled memory block]' }],
      source: { kind: 'dsh-world-history', form: 'recall' } as never,
    })
    const instructionsMsg = createUserMessage({
      content: [{ type: 'text', text: '[skill instructions]' }],
      source: { kind: 'skill-invocation', name: 'office', form: 'instructions' } as never,
    })
    const plainPluginMsg = createUserMessage({
      content: [{ type: 'text', text: '[opaque plugin context without form]' }],
      source: { kind: 'custom-plugin' } as never,
    })
    const directUser = createUserMessage({
      content: [{ type: 'text', text: '之前聊过的方案继续' }],
      source: { kind: 'user' },
    })
    const scheduleWithNoticeForm = createUserMessage({
      content: [{ type: 'text', text: 'cron trigger' }],
      source: { kind: 'schedule', form: 'notice', summary: 'scheduled run' } as never,
    })
    const agentRelay = createUserMessage({
      content: [{ type: 'text', text: 'task from lead' }],
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'lead' } as never,
    })
    const compactCheckpoint = createUserMessage({
      content: [{ type: 'text', text: 'compaction summary' }],
      source: { kind: 'compact-checkpoint', form: 'notice' } as never,
    })

    // 1. 精确判定矩阵：仅放行 developer 与非驱动源的 user(notice/snapshot)；严格拒绝 recall / instructions / 无 form / 驱动请求 / compact-checkpoint
    expect(isRetirableInjectedMessage(dev)).toBe(true)
    expect(isRetirableInjectedMessage(autoRecallNotice)).toBe(true)
    expect(isRetirableInjectedMessage(alarmNotice)).toBe(true)
    expect(isRetirableInjectedMessage(runtimeSnapshot)).toBe(true)
    expect(isRetirableInjectedMessage(worldHistoryRecall)).toBe(false)
    expect(isRetirableInjectedMessage(instructionsMsg)).toBe(false)
    expect(isRetirableInjectedMessage(plainPluginMsg)).toBe(false)
    expect(isRetirableInjectedMessage(directUser)).toBe(false)
    expect(isRetirableInjectedMessage(scheduleWithNoticeForm)).toBe(false)
    expect(isRetirableInjectedMessage(agentRelay)).toBe(false)
    expect(isRetirableInjectedMessage(compactCheckpoint)).toBe(false)
    expect(isRetirableInjectedMessage(sys)).toBe(false)

    // 2. 轮间热复用（内存）+ 跨进程 session/resume（落盘 sessions.json）：退役 dsh-world notice 与 runtime snapshot 后原位对齐，不触发 reset-fresh
    const dir = mkdtempSync(join(tmpdir(), 'agy-issue26-'))
    dirs.push(dir)
    const store = createFileSessionStore(dir)
    const coord = new SessionCoordinator('/work', store)
    const base = { provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'SYS' }
    const u1 = directUser
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: '收到，继续处理' }],
      source: { provider: base.provider, model: base.model },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: '下一轮问题' }], source: { kind: 'user' } })
    const sentRound1 = [sys, runtimeSnapshot, autoRecallNotice, u1, alarmNotice]

    const link = { closed: false } as never
    const live = coord.registerNew({
      key: 'sess-issue26::chat',
      link,
      sessionId: 'acp-issue26-1',
      systemViaMeta: false,
      options: { ...base, messages: sentRound1 },
      accountId: 'primary',
      accountRevision: 1,
    })
    coord.advance(live, { ...base, messages: sentRound1 }, a1.content, true, 'delivered')
    await store.flush()

    // 下一轮：dsh-world 通过空 system/message 原地退役 autoRecallNotice 与 alarmNotice，runtimeSnapshot 也被退役，并追加 u2
    const nextTurnRetiredAll = [sys, u1, a1, u2]
    const reuseDecision = await coord.decide({
      key: 'sess-issue26::chat',
      options: { ...base, messages: nextTurnRetiredAll },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(reuseDecision.kind).toBe('reuse')
    if (reuseDecision.kind === 'reuse') {
      expect(reuseDecision.deltaStartIndex).toBe(2)
      expect(incrementalMessages(nextTurnRetiredAll, reuseDecision.deltaStartIndex!)).toEqual([u2])
    }

    // 跨进程重启后从磁盘 sessions.json 恢复同样直接走 resume，而非 reset-fresh 冷重放
    const reloadedCoord = new SessionCoordinator('/work', createFileSessionStore(dir))
    const resumeDecision = await reloadedCoord.decide({
      key: 'sess-issue26::chat',
      options: { ...base, messages: nextTurnRetiredAll },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(resumeDecision.kind).toBe('resume')
    if (resumeDecision.kind === 'resume') {
      expect(resumeDecision.deltaStartIndex).toBe(2)
      expect(resumeDecision.entry.sentDeveloperDigests).toEqual(developerMessageDigests(sentRound1))
    }

    // 边界：末尾未退役的 alarmNotice 后紧跟新一轮到达的新 notice（即使文本相似），游标只越过旧的那条
    const newAlarmNotice = createUserMessage({
      content: [{ type: 'text', text: '[dsh-world alarm state]' }],
      source: { kind: 'dsh-world-alarm-state', form: 'notice', summary: 'alarm state' } as never,
    })
    const partialRetiredWithNewNotice = [sys, u1, alarmNotice, a1, newAlarmNotice, u2]
    const resumePartial = await reloadedCoord.decide({
      key: 'sess-issue26::chat',
      options: { ...base, messages: partialRetiredWithNewNotice },
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      currentAccountId: 'primary',
      currentAccountRevision: 1,
    })
    expect(resumePartial.kind).toBe('resume')
    if (resumePartial.kind === 'resume') {
      expect(resumePartial.deltaStartIndex).toBe(3)
      expect(incrementalMessages(partialRetiredWithNewNotice, resumePartial.deltaStartIndex!)).toEqual([
        newAlarmNotice,
        u2,
      ])
    }

    // 3. 安全防御边界：原地篡改旧 notice 或历史中间插入新 notice → 必须拒绝复用并安全降级 reset-fresh
    const tamperedNotice = {
      ...autoRecallNotice,
      content: [{ type: 'text', text: '[TAMPERED auto-recall]' }],
    } as RequestMessage
    expect(
      evaluateRecordContinuity(live, { ...base, messages: [sys, tamperedNotice, u1, a1, u2] }, '/work', 'primary'),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })
    expect(
      evaluateRecordContinuity(live, { ...base, messages: [sys, newAlarmNotice, u1, a1, u2] }, '/work', 'primary'),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 4. 安全隔离边界：form: 'recall'（dsh-world 离开世界工作区撤回记忆块）退役必须触发 reset-fresh，不得静默复用
    const sentWithRecall = [sys, worldHistoryRecall, u1]
    const recallRecord = {
      sessionId: 'acp-issue26-recall',
      cwd: '/work',
      sentCount: sentWithRecall.length,
      sentHash: prefixHash(sentWithRecall),
      coreSentCount: coreMessages(sentWithRecall).length,
      coreSentHash: corePrefixHash(sentWithRecall),
      coreSkeletonHash: coreSkeletonPrefixHash(sentWithRecall),
      sentDeveloperDigests: developerMessageDigests(sentWithRecall),
      sentMessages: sentWithRecall,
      outputHash: outputHash(a1.content),
      route: routeFingerprint(base),
      routeBase: routeBaseFingerprint(base),
      routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'primary',
    }
    expect(
      evaluateRecordContinuity(recallRecord, { ...base, messages: [sys, u1, a1, u2] }, '/work', 'primary'),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 5. 步间工具续轮 ContinuationState：工具等待期间退役历史 user(notice/snapshot)，仍接受续轮
    const tcId = ToolCallId('call-issue26-1')
    const tcBlock: ToolCallBlock = { type: 'tool-call', id: tcId, name: 'read', arguments: '{"file_path":"/a"}' }
    const aCall = createAssistantMessage({
      content: [tcBlock],
      source: { provider: base.provider, model: base.model },
    })
    const tr = createToolResultMessage({
      callId: tcId,
      content: [{ type: 'text', text: 'file content' }],
      isError: false,
    })
    const cont = new ContinuationState({ ...base, messages: [sys, runtimeSnapshot, autoRecallNotice, u1] })
    cont.emitted(tcBlock)
    expect(cont.accepts({ ...base, messages: [sys, u1, aCall, tr] }, 1)).toBe(true)

    // 6. 阶段 2 压缩真前缀校验 isVerifiedSentPrefix：退役历史 user(notice) 后仍精确验证通过
    expect(isVerifiedSentPrefix([sys, u1, aCall], [sys, runtimeSnapshot, autoRecallNotice, u1, aCall, tr])).toBe(true)

    // 7. 组合场景：跨进程 resume 同时遇到 user(notice) 退役 + tool/result 中段裁剪（走 coreSkeletonHash）
    const longToolText = `${'HEAD_'.repeat(300)}${'MIDDLE_'.repeat(300)}${'TAIL_'.repeat(300)}`
    const trLong = createToolResultMessage({
      callId: tcId,
      content: [{ type: 'text', text: longToolText }],
      isError: false,
    })
    const trLongPruned = {
      ...trLong,
      content: [{ type: 'text', text: `${'HEAD_'.repeat(300)}${DSH_TOOL_RESULT_PRUNE_MARKER}${'TAIL_'.repeat(300)}` }],
    } as RequestMessage
    const sentCombo = [sys, autoRecallNotice, u1, aCall, trLong]
    const comboDiskRecord = {
      sessionId: 'acp-issue26-combo',
      cwd: '/work',
      sentCount: sentCombo.length,
      sentHash: prefixHash(sentCombo),
      coreSentCount: coreMessages(sentCombo).length,
      coreSentHash: corePrefixHash(sentCombo),
      coreSkeletonHash: coreSkeletonPrefixHash(sentCombo),
      sentDeveloperDigests: developerMessageDigests(sentCombo),
      outputHash: outputHash(a1.content),
      route: routeFingerprint(base),
      routeBase: routeBaseFingerprint(base),
      routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'primary',
    }
    const comboCheck = evaluateRecordContinuity(
      comboDiskRecord,
      { ...base, messages: [sys, u1, aCall, trLongPruned, a1, u2] },
      '/work',
      'primary',
    )
    expect(comboCheck).toEqual({ ok: true, needsConfigUpdate: false, deltaStartIndex: 4 })

    await store.close()
  })

  it('switch-back after foreign provider tool calls resets fresh instead of AGY_SESSION_UNRECOVERABLE while preserving orphan/rollback guards', async () => {
    const sys = createSystemMessage('SYS')
    const base: GenerateOptions = {
      provider: 'antigravity-acp',
      model: 'gemini-4-neon',
      reasoningEffort: ReasoningEffortId('high'),
      system: 'SYS',
      messages: [],
    }
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1 on gemini' }], source: { kind: 'user' } })
    const agyA1 = createAssistantMessage({
      content: [{ type: 'text', text: 'gemini reply 1' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2 on deepseek' }], source: { kind: 'user' } })
    const foreignCallId = ToolCallId('call_00_deepseek_1')
    const foreignCall = createAssistantMessage({
      content: [{ type: 'tool-call', id: foreignCallId, name: 'pwsh', arguments: '{"command":"echo hi"}' }],
      source: { provider: 'deepseek-account', model: 'deepseek-flash' },
    })
    const foreignToolResult = createToolResultMessage({
      callId: foreignCallId,
      content: [{ type: 'text', text: 'hi from deepseek tool' }],
      isError: false,
    })
    const foreignFinal = createAssistantMessage({
      content: [{ type: 'text', text: 'deepseek finished edits' }],
      source: { provider: 'deepseek-account', model: 'deepseek-flash' },
    })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'back to gemini' }], source: { kind: 'user' } })

    const sentTurn1 = [sys, u1]
    const record = {
      sessionId: 'acp-switchback-old',
      cwd: '/work',
      sentCount: sentTurn1.length,
      sentHash: prefixHash(sentTurn1),
      coreSentCount: coreMessages(sentTurn1).length,
      coreSentHash: corePrefixHash(sentTurn1),
      coreSkeletonHash: coreSkeletonPrefixHash(sentTurn1),
      sentDeveloperDigests: developerMessageDigests(sentTurn1),
      outputHash: outputHash(agyA1.content),
      route: routeFingerprint(base),
      routeBase: routeBaseFingerprint(base),
      routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      accountId: 'primary',
      updatedAt: Date.now(),
    }

    // 1. Gemini → DeepSeek（含工具调用与结果）→ Gemini：走 reset-fresh（不得误判死为 unrecoverable）
    const switchbackMessages = [sys, u1, agyA1, u2, foreignCall, foreignToolResult, foreignFinal, u3]
    expect(
      evaluateRecordContinuity(record, { ...base, messages: switchbackMessages }, '/work', 'primary'),
    ).toMatchObject({ ok: false, kind: 'reset-fresh', reason: expect.stringContaining('其它 provider') })

    // 2. 外部 provider 工具结果刚回包即切回 Gemini（尚未产出最终文本回复）同样安全 reset-fresh
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, messages: [sys, u1, agyA1, u2, foreignCall, foreignToolResult] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 3. 上一轮 Gemini 被取消后切去其它 provider 再切回：不得静默复用旧会话而丢失外部回复
    expect(
      evaluateRecordContinuity(
        { ...record, cancelled: true },
        { ...base, messages: [sys, u1, u2, foreignFinal, u3] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 4. 历史注入缩减导致 messages.length <= sentCount（无 compact-checkpoint）+ 外部 provider 切回 → reset-fresh
    const customInjected = createUserMessage({
      content: [{ type: 'text', text: 'custom host block' }],
      source: { kind: 'custom-host-block' } as never,
    })
    const sentWithCustom = [
      sys,
      customInjected,
      customInjected,
      customInjected,
      customInjected,
      customInjected,
      customInjected,
      u1,
    ]
    const shrunkRecord = {
      ...record,
      sentCount: sentWithCustom.length,
      sentHash: prefixHash(sentWithCustom),
      coreSentCount: coreMessages(sentWithCustom).length,
      coreSentHash: corePrefixHash(sentWithCustom),
      coreSkeletonHash: coreSkeletonPrefixHash(sentWithCustom),
    }
    expect(
      evaluateRecordContinuity(
        shrunkRecord,
        { ...base, messages: [sys, u1, agyA1, u2, foreignCall, foreignToolResult, foreignFinal, u3] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'reset-fresh' })

    // 5. 安全边界保持不变：
    //    (a) 同 provider 孤儿工具结果仍报 unrecoverable
    const orphanToolResult = createToolResultMessage({
      callId: ToolCallId('orphan-call'),
      content: [{ type: 'text', text: 'orphan' }],
      isError: false,
    })
    expect(
      evaluateRecordContinuity(record, { ...base, messages: [sys, u1, agyA1, orphanToolResult] }, '/work', 'primary'),
    ).toMatchObject({ ok: false, kind: 'unrecoverable' })
    //    (b) 无明确 provider 来源的助手 + 工具结果仍报 unrecoverable
    const plainAssistant = {
      ...foreignCall,
      source: undefined,
    } as unknown as RequestMessage
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, messages: [sys, u1, agyA1, u2, plainAssistant, foreignToolResult, u3] },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'unrecoverable' })
    //    (c) 重发完全相同的旧前缀（含前置外部回复）仍报 unrecoverable
    const sentAfterForeign = [sys, u1, foreignFinal, u2]
    const recordAfterForeign = {
      ...record,
      sentCount: sentAfterForeign.length,
      sentHash: prefixHash(sentAfterForeign),
      coreSentCount: coreMessages(sentAfterForeign).length,
      coreSentHash: corePrefixHash(sentAfterForeign),
      coreSkeletonHash: coreSkeletonPrefixHash(sentAfterForeign),
      outputHash: outputHash(agyA1.content),
    }
    expect(
      evaluateRecordContinuity(recordAfterForeign, { ...base, messages: sentAfterForeign }, '/work', 'primary'),
    ).toMatchObject({ ok: false, kind: 'unrecoverable' })
    //    (d) 截断回退到更早轮次（不含最新 outputHash）仍报 unrecoverable
    const sentTurn3 = [sys, u1, foreignFinal, u2, agyA1, u3]
    const agyA3 = createAssistantMessage({
      content: [{ type: 'text', text: 'gemini reply 3' }],
      source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    })
    const recordTurn3 = {
      ...record,
      sentCount: sentTurn3.length,
      sentHash: prefixHash(sentTurn3),
      coreSentCount: coreMessages(sentTurn3).length,
      coreSentHash: corePrefixHash(sentTurn3),
      coreSkeletonHash: coreSkeletonPrefixHash(sentTurn3),
      outputHash: outputHash(agyA3.content),
    }
    expect(
      evaluateRecordContinuity(recordTurn3, { ...base, messages: [sys, u1, foreignFinal, u2] }, '/work', 'primary'),
    ).toMatchObject({ ok: false, kind: 'unrecoverable' })
    //    (e) 系统提示变化仍报 unrecoverable
    expect(
      evaluateRecordContinuity(
        record,
        { ...base, system: 'CHANGED', messages: switchbackMessages },
        '/work',
        'primary',
      ),
    ).toMatchObject({ ok: false, kind: 'unrecoverable' })

    // 6. 内存 live 与磁盘 entry 路径均走 reset-fresh 并落盘 resetPending: true；分叉子会话亦跳过过期父会话
    for (const inMemory of [true, false]) {
      const dir = mkdtempSync(join(tmpdir(), 'agy-foreign-switchback-'))
      dirs.push(dir)
      const store = createFileSessionStore(dir)
      store.set('sb::chat', record)
      await store.flush()
      const coord = new SessionCoordinator('/work', store)
      if (inMemory) {
        coord.registerResumed({
          key: 'sb::chat',
          entry: record,
          link: { closed: false } as AgentLink,
          usesTools: true,
        })
      }
      const decision = await coord.decide({
        key: 'sb::chat',
        options: { ...base, messages: switchbackMessages },
        hasPriorHistory: true,
        lastAssistantForeign: true,
        resumeEnabled: true,
        hasValidBridgeScope: () => true,
        currentAccountId: 'primary',
      })
      expect(decision).toMatchObject({ kind: 'reset-fresh' })
      expect(coord.getLive('sb::chat')).toBeUndefined()
      expect(await store.get('sb::chat')).toMatchObject({ sessionId: 'acp-switchback-old', resetPending: true })

      // 分叉会话若父会话最近回复来自其它 provider，绝不 fork 过期父 ACP 会话
      const childDecision = await coord.decide({
        key: 'sb-child::chat',
        parentKey: 'sb::chat',
        isSeededSession: true,
        options: { ...base, messages: switchbackMessages },
        hasPriorHistory: true,
        lastAssistantForeign: true,
        resumeEnabled: true,
        hasValidBridgeScope: () => true,
        currentAccountId: 'primary',
      })
      expect(childDecision).toMatchObject({ kind: 'reset-fresh' })
      await store.close()
    }

    // 7. 端到端适配器流：Turn 1 Gemini → Turn 2 DeepSeek（含工具）→ 重启后 Turn 3 Gemini 冷重放重建 → Turn 4 正常复用
    const e2eDir = mkdtempSync(join(tmpdir(), 'agy-foreign-switchback-e2e-'))
    dirs.push(e2eDir)
    const mockOpts = configOptionsFor('gemini-4-neon', 'high')
    let newSessionCalls = 0
    let resumeSessionCalls = 0
    const receivedPrompts: string[] = []
    let activeHandlers: AgentLinkHandlers | undefined
    const makeLink = () =>
      ({
        closed: false,
        initializeResponse: { agentCapabilities: { promptCapabilities: { image: true } } },
        setHandlers: (h: AgentLinkHandlers) => {
          activeHandlers = h
        },
        supportsSystemPromptAppend: () => true,
        supportsResumeSession: () => true,
        supportsForkSession: () => false,
        newSession: async () => {
          newSessionCalls += 1
          return { sessionId: `acp-sb-e2e-${newSessionCalls}`, configOptions: mockOpts }
        },
        resumeSession: async () => {
          resumeSessionCalls += 1
          return { configOptions: mockOpts }
        },
        setConfigOption: async () => ({ configOptions: mockOpts }),
        setMode: async () => ({}),
        closeSession: async () => undefined,
        cancel: async () => undefined,
        prompt: async (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
          const text = p.prompt.map((b) => b.text ?? '').join('\n')
          receivedPrompts.push(text)
          const reply = p.sessionId === 'acp-sb-e2e-1' ? 'gemini reply 1' : `gemini reply ${receivedPrompts.length}`
          activeHandlers?.onSessionUpdate?.({
            sessionId: p.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
          })
          return { stopReason: 'end_turn' as const }
        },
      }) as unknown as AgentLink

    const sid = 'sess-sb-e2e' as GenerateOptions['sessionId']
    const store1 = createFileSessionStore(e2eDir)
    const adapter1 = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: new CatalogStore({ cacheDir: e2eDir }),
      sessionStore: store1,
      getLink: async (h) => {
        activeHandlers = h
        return makeLink()
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })
    try {
      for await (const _ of adapter1.stream({ ...base, sessionId: sid, messages: sentTurn1 })) {
        /* consume */
      }
    } finally {
      await adapter1.dispose()
      await store1.close()
    }
    expect(newSessionCalls).toBe(1)

    // 模拟重启后再切回 Gemini（中间 DeepSeek 执行了工具调用）
    const store2 = createFileSessionStore(e2eDir)
    const adapter2 = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: new CatalogStore({ cacheDir: e2eDir }),
      sessionStore: store2,
      getLink: async (h) => {
        activeHandlers = h
        return makeLink()
      },
      recycleLink: async () => undefined,
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })
    try {
      let finish3 = ''
      for await (const c of adapter2.stream({ ...base, sessionId: sid, messages: switchbackMessages })) {
        if (c.type === 'finish') finish3 = c.reason.kind
      }
      expect(finish3).toBe('stop')
      expect(newSessionCalls).toBe(2)
      expect(resumeSessionCalls).toBe(0)
      expect(receivedPrompts[1]).toContain('hi from deepseek tool')
      expect(receivedPrompts[1]).toContain('deepseek finished edits')
      expect(receivedPrompts[1]).toContain('back to gemini')

      // Turn 4 继续使用 Gemini：直接复用新会话 acp-sb-e2e-2（免重放）
      const agyA3Reply = createAssistantMessage({
        content: [{ type: 'text', text: 'gemini reply 2' }],
        source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
      })
      const u4 = createUserMessage({ content: [{ type: 'text', text: 'turn 4 follow-up' }], source: { kind: 'user' } })
      let finish4 = ''
      for await (const c of adapter2.stream({
        ...base,
        sessionId: sid,
        messages: [...switchbackMessages, agyA3Reply, u4],
      })) {
        if (c.type === 'finish') finish4 = c.reason.kind
      }
      expect(finish4).toBe('stop')
      expect(newSessionCalls).toBe(2)
      expect(receivedPrompts[2]).toContain('turn 4 follow-up')
      expect(receivedPrompts[2]).not.toContain('deepseek finished edits')
    } finally {
      await adapter2.dispose()
      await store2.close()
    }
  })

  it('recognizes dsh-live-compact spine-checkpoint and spine-fold as compaction checkpoints across reuse and fork guards', () => {
    const base = { provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'SYS' }
    const sys = createSystemMessage('sys')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: 'reply 1' }],
      source: { provider: base.provider, model: base.model },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } })
    const a2 = createAssistantMessage({
      content: [{ type: 'text', text: 'reply 2' }],
      source: { provider: base.provider, model: base.model },
    })
    const u3 = createUserMessage({ content: [{ type: 'text', text: 'turn 3' }], source: { kind: 'user' } })
    const sentBeforeCut = [sys, u1, a1, u2, a2, u3]
    const record: SessionMapEntry = {
      sessionId: 'acp-spine-old',
      cwd: '/work',
      route: routeFingerprint(base),
      routeBase: routeBaseFingerprint(base),
      routeSystem: routeSystemFingerprint(base),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      sentCount: sentBeforeCut.length,
      sentHash: prefixHash(sentBeforeCut),
      coreSentCount: coreMessages(sentBeforeCut).length,
      coreSentHash: corePrefixHash(sentBeforeCut),
      coreSkeletonHash: coreSkeletonPrefixHash(sentBeforeCut),
      outputHash: outputHash(a2.content),
      accountId: 'primary',
      updatedAt: Date.now(),
    }

    for (const kind of ['spine-checkpoint', 'spine-fold'] as const) {
      const checkpoint = createUserMessage({
        content: [{ type: 'text', text: `Spine extract (${kind})` }],
        source: { kind, form: 'notice' } as never,
      })
      expect(hasCompactionCheckpoint([sys, checkpoint])).toBe(true)
      expect(isRetirableInjectedMessage(checkpoint)).toBe(false)

      // dsh-live-compact 原地切分历史后消息条数缩减（messages.length <= record.sentCount），应走 reset-fresh 而非锁死
      const afterCut = [sys, checkpoint, u3]
      expect(afterCut.length).toBeLessThanOrEqual(record.sentCount)
      expect(evaluateRecordContinuity(record, { ...base, messages: afterCut }, '/work', 'primary')).toMatchObject({
        ok: false,
        kind: 'reset-fresh',
      })

      // 新会话送完含 spine 检查点的历史后，下一轮正常追加必须继续热复用，不得反复触发 reset-fresh
      const a3 = createAssistantMessage({
        content: [{ type: 'text', text: 'reply 3' }],
        source: { provider: base.provider, model: base.model },
      })
      const u4 = createUserMessage({ content: [{ type: 'text', text: 'turn 4' }], source: { kind: 'user' } })
      const postCutRecord: SessionMapEntry = {
        ...record,
        sessionId: `acp-spine-new-${kind}`,
        sentCount: afterCut.length,
        sentHash: prefixHash(afterCut),
        coreSentCount: coreMessages(afterCut).length,
        coreSentHash: corePrefixHash(afterCut),
        coreSkeletonHash: coreSkeletonPrefixHash(afterCut),
        outputHash: outputHash(a3.content),
      }
      expect(
        evaluateRecordContinuity(postCutRecord, { ...base, messages: [...afterCut, a3, u4] }, '/work', 'primary'),
      ).toMatchObject({ ok: true })

      // 压缩分叉若 shadowedPrefix 已含 spine 检查点且未命中源会话锚点，必须拒绝分叉过期源会话
      const compactCmd = createUserMessage({
        content: [{ type: 'text', text: 'Summarize the conversation' }],
        source: { kind: 'user' },
      })
      const fork = evaluateCompactionForkSource(
        record,
        { ...base, messages: [sys, checkpoint, u3, a3, compactCmd] },
        '/work',
        'primary',
      )
      expect(fork).toMatchObject({
        ok: false,
        reason: expect.stringContaining('既有压缩检查点'),
      })
    }
  })
})
