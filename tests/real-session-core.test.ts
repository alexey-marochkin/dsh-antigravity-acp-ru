/**
 * v1.0 方案 A 端到端实机回归套件（零 mock、零假 agent、使用本机真实 `agy acp` 与真实凭据）。
 *
 * 完整覆盖本轮重构的 5 个核心状态机修复与 rc.2 / rc.3 回归：
 * 1. 分模型 `thought_level` + CLI 家族档位并集 + 后台 `purpose='session-title'` 不污染默认档位 + 切档位 `reset-fresh`；
 * 2. 无工具会话 → 首次带工具触发 `reset-fresh` 挂载 MCP 桥 + 同 prompt 连续两段 MCP 工具调用（`rotateContinuation`）；
 * 3. 用户取消后**立刻**续聊（`#pendingCancels` 等待 agent 确认，不撞 `wait for it to finish`）；
 * 4. `AcpRuntimeManager.getLink()` 并发冷启动时单方取消不误伤同行者 + 双对话真并发共享同一 ACP 进程；
 * 5. 多账号切换（当本机存在 ≥2 个已登录账号时）：旧账号在途回合不被中断、空闲后自动排空旧进程、
 *    老对话切账号后平滑 `reset-fresh`（历史保留）并在 `sessions.json` 落盘新 `accountId`。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ContentBlock,
  GenerateOptions as LlmGenerateOptions,
  RequestMessage,
  ToolCallBlock,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import {
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  ReasoningEffortId,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'

type GenerateOptions = LlmGenerateOptions<string>

import type { ResolvedAccount } from '../src/accounts/types.js'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import { createSubprocessCliRun, fetchAgyModels } from '../src/runtime/agy-cli.js'
import { resolveHttpsProxy } from '../src/runtime/proxy.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { DSH_TOOL_RESULT_PRUNE_MARKER } from '../src/session/session-reuse.js'
import { createFileSessionStore, readSessionMap } from '../src/session/session-store.js'
import {
  createRealProxiedFetch,
  createRealSubprocessRuntime,
  REAL_AGY_BIN,
  REAL_READY_ACCOUNTS,
  REAL_TESTS_ENABLED,
} from './helpers/real-env.js'

const MODEL = process.env.AGY_REAL_MODEL ?? 'gemini-4-neon'
const dirs: string[] = []
const disposers: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) {
    try {
      await dispose()
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface RealStack {
  runtime: AcpRuntimeManager
  adapter: AntigravityAcpAdapter
  catalog: CatalogStore
  sessionStore: ReturnType<typeof createFileSessionStore>
  cacheDir: string
  logs: string[]
  setAccount(next: ResolvedAccount): Promise<void>
}

async function createRealStack(
  initialAccount: ResolvedAccount,
  cancelGraceMs = 15_000,
  cwd = process.cwd(),
): Promise<RealStack> {
  const cacheDir = mkdtempSync(join(tmpdir(), 'agy-real-stack-'))
  dirs.push(cacheDir)
  const { runtime: subprocess, killAll } = createRealSubprocessRuntime()
  const realFetch = createRealProxiedFetch()
  const cliRun = createSubprocessCliRun(subprocess, () => resolveHttpsProxy(undefined))
  const logs: string[] = []
  const log = {
    info: (m: string) => {
      logs.push(m)
    },
    warn: (m: string, e?: unknown) => {
      logs.push(`WARN ${m}${e ? `: ${e instanceof Error ? e.message : String(e)}` : ''}`)
    },
  }

  let currentAccount = initialAccount
  let adapterRef: AntigravityAcpAdapter | undefined

  const catalog = new CatalogStore({
    cacheDir,
    loadCliModels: () => fetchAgyModels(cliRun, REAL_AGY_BIN!, currentAccount.dir),
  })
  const sessionStore = createFileSessionStore(cacheDir)
  const runtime = new AcpRuntimeManager({
    subprocess,
    cacheDir,
    readConfig: () => ({ agyCliPath: REAL_AGY_BIN!, cancelGraceMs, idleRecycleMs: 0 }),
    resolveAccount: () => currentAccount,
    isLinkBusy: (link) => adapterRef?.isLinkBusy(link) ?? false,
    log,
  })
  const adapter = new AntigravityAcpAdapter({
    catalog,
    getLink: (handlers, signal) => runtime.getLink(handlers, signal),
    recycleLink: (link) => runtime.recycle(link),
    resolveAccount: () => currentAccount,
    onLinkIdle: () => {
      void runtime.drainRetired().catch(() => undefined)
    },
    sessionStore,
    cwd,
    readSettings: () => ({
      resumeSessions: true,
      cancelGraceMs,
      idleRecycleMs: 0,
      promptTimeoutMs: 180_000,
      bridgeParkSettleMs: 150,
    }),
    log,
  })
  adapterRef = adapter

  disposers.push(async () => {
    await adapter.dispose().catch(() => undefined)
    await runtime.dispose().catch(() => undefined)
    await sessionStore.close().catch(() => undefined)
    await realFetch.close().catch(() => undefined)
    killAll()
  })

  return {
    runtime,
    adapter,
    catalog,
    sessionStore,
    cacheDir,
    logs,
    async setAccount(next: ResolvedAccount) {
      currentAccount = next
      await runtime.retireIfAccountChanged()
    },
  }
}

async function runStream(adapter: AntigravityAcpAdapter, options: GenerateOptions) {
  const blocks: ContentBlock[] = []
  let text = ''
  let finishKind = ''
  let failureCode: string | undefined
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'block-end') blocks.push(chunk.block)
    if (chunk.type === 'finish') {
      finishKind = chunk.reason.kind
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
        failureCode = chunk.reason.failure?.code
      }
    }
  }
  return { blocks, text, finishKind, failureCode }
}

function toResolvedAccount(probe: (typeof REAL_READY_ACCOUNTS)[number], revision = 0): ResolvedAccount {
  return {
    id: probe.id,
    alias: probe.alias,
    home: probe.home,
    dir: probe.dir,
    revision,
  }
}

describe.skipIf(!REAL_TESTS_ENABLED || REAL_READY_ACCOUNTS.length === 0)(
  'v1.0 real-ACP state-machine end-to-end regressions',
  () => {
    const smokeAccount = REAL_READY_ACCOUNTS[0]
    // 与零 Token initialize 门禁分开：显式启用、真实发送一次 session/prompt，不能把错误通告当作成功。
    it.runIf(process.env.AGY_REAL_ACP === '1' && smokeAccount !== undefined)(
      'managed agent smoke: returns a real reply without tools',
      async () => {
        const cwd = mkdtempSync(join(tmpdir(), 'agy-managed-smoke-'))
        dirs.push(cwd)
        const stack = await createRealStack(toResolvedAccount(smokeAccount!), 5_000, cwd)
        const result = await runStream(stack.adapter, {
          provider: 'antigravity-acp',
          model: MODEL,
          reasoningEffort: ReasoningEffortId('low'),
          sessionId: `managed-smoke-${Date.now()}` as GenerateOptions['sessionId'],
          tools: [],
          messages: [
            createUserMessage({
              content: [{ type: 'text', text: '只回复 OK，不调用任何工具。' }],
              source: { kind: 'user' },
            }),
          ],
        })
        expect(result.finishKind, result.failureCode).toBe('stop')
        expect(result.text.trim()).toBe('OK')
      },
      240_000,
    )

    it('isolates per-model thought_level, prevents defaultEffort pollution, and hot-switches effort in-place on reuse & resume without replay', async () => {
      const stack = await createRealStack(toResolvedAccount(REAL_READY_ACCOUNTS[0]!))
      await stack.catalog.refreshCliModels(true)

      // 实机 CLI 目录：Neon 含 xhigh，Claude Sonnet 5.5 不含 xhigh，Orchestrator 无档位
      const neonMeta = await stack.catalog.resolveModel('antigravity-acp', 'gemini-4-neon')
      const claudeMeta = await stack.catalog.resolveModel('antigravity-acp', 'claude-sonnet-5-5')
      const orchMeta = await stack.catalog.resolveModel('antigravity-acp', 'gemini-pro-orchestrator')
      expect(neonMeta.reasoning?.efforts.map((e) => e.id.toString())).toContain('xhigh')
      expect(claudeMeta.reasoning?.efforts.map((e) => e.id.toString())).not.toContain('xhigh')
      expect(orchMeta.reasoning).toBeUndefined()

      const sid = `real-effort-${Date.now()}` as GenerateOptions['sessionId']
      const u1 = createUserMessage({
        content: [{ type: 'text', text: '记住暗号 ALPHA-99，只回两个字：记住' }],
        source: { kind: 'user' },
      })
      const r1 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: sid,
        messages: [u1],
      })
      expect(r1.finishKind).toBe('stop')
      expect((await stack.catalog.resolveModel('antigravity-acp', MODEL)).reasoning?.defaultEffort?.toString()).toBe(
        'high',
      )

      // 模拟 DSH 后台标题请求（同模型 + low + purpose='session-title'）
      const titleRes = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: ReasoningEffortId('low'),
        purpose: 'session-title',
        sessionId: sid,
        messages: [
          createUserMessage({
            content: [{ type: 'text', text: '给上面的对话起一个四个字以内的标题' }],
            source: { kind: 'user' },
          }),
        ],
      })
      expect(titleRes.finishKind).toBe('stop')
      // 绝不能把聊天默认档位污染成 low
      expect((await stack.catalog.resolveModel('antigravity-acp', MODEL)).reasoning?.defaultEffort?.toString()).toBe(
        'high',
      )

      // 聊天续轮（同档位 high）→ 正常复用
      const a1 = createAssistantMessage({ content: r1.blocks, source: { provider: 'antigravity-acp', model: MODEL } })
      const u2 = createUserMessage({
        content: [{ type: 'text', text: '刚才的暗号是什么？只回暗号。' }],
        source: { kind: 'user' },
      })
      const r2 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: sid,
        messages: [u1, a1, u2],
      })
      expect(r2.finishKind).toBe('stop')
      expect(r2.text).toContain('ALPHA-99')
      expect(stack.logs.some((l) => l.includes('reused=true'))).toBe(true)

      // 主动切思考档位（high → low）→ 原位 session/set_config_option 复用（免重放），保留上下文
      const a2 = createAssistantMessage({ content: r2.blocks, source: { provider: 'antigravity-acp', model: MODEL } })
      const u3 = createUserMessage({
        content: [{ type: 'text', text: '再说一次暗号，只回暗号本身。' }],
        source: { kind: 'user' },
      })
      const r3 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: ReasoningEffortId('low'),
        sessionId: sid,
        messages: [u1, a1, u2, a2, u3],
      })
      expect(r3.finishKind).toBe('stop')
      expect(r3.text).toContain('ALPHA-99')
      expect(stack.logs.some((l) => l.includes('原位切换会话配置'))).toBe(true)
      expect(stack.logs.some((l) => l.includes('将新建会话并重放当前历史'))).toBe(false)
      // 切换单会话到 low 后，全局 defaultEffort 仍稳定为 high（不被该会话污染）
      expect((await stack.catalog.resolveModel('antigravity-acp', MODEL)).reasoning?.defaultEffort?.toString()).toBe(
        'high',
      )

      // 模拟空闲回收/重启（清内存但保留 sessions.json），恢复时切换档位（low → medium）：
      // 必须走 session/resume 原位切换，绝不触发冷重放
      await stack.sessionStore.flush()
      stack.adapter.releaseConversation(String(sid))
      const a3 = createAssistantMessage({ content: r3.blocks, source: { provider: 'antigravity-acp', model: MODEL } })
      const u4 = createUserMessage({
        content: [{ type: 'text', text: '最后确认一次暗号，只回暗号本身。' }],
        source: { kind: 'user' },
      })
      const r4 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: ReasoningEffortId('medium'),
        sessionId: sid,
        messages: [u1, a1, u2, a2, u3, a3, u4],
      })
      expect(r4.finishKind).toBe('stop')
      expect(r4.text).toContain('ALPHA-99')
      expect(stack.logs.some((l) => l.includes('已恢复 ACP 会话') && l.includes('原位切换配置'))).toBe(true)
      expect(stack.logs.some((l) => l.includes('将新建会话并重放当前历史'))).toBe(false)
      expect((await stack.catalog.resolveModel('antigravity-acp', MODEL)).reasoning?.defaultEffort?.toString()).toBe(
        'high',
      )
    }, 240_000)

    it('transitions from no-tools to with-tools via reset-fresh and completes consecutive 2-step MCP tool calls', async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'agy-managed-tools-'))
      dirs.push(cwd)
      const stack = await createRealStack(toResolvedAccount(REAL_READY_ACCOUNTS[0]!), 15_000, cwd)
      const sid = `real-tools-${Date.now()}` as GenerateOptions['sessionId']

      // 第 1 轮：无工具（usesTools = false）
      const u1 = createUserMessage({ content: [{ type: 'text', text: '只回两个字：收到' }], source: { kind: 'user' } })
      const r1 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: ReasoningEffortId('low'),
        sessionId: sid,
        messages: [u1],
      })
      expect(r1.finishKind).toBe('stop')

      // 第 2 轮：首次带上工具，并要求连续调用两次工具（验证 usesTools false→true 重建 + rc.2 续轮账本轮换）
      const TOOL: ToolSchema = {
        name: 'fetch_code',
        description: '按 key 查询密文；必须分步调用两次，先查 first 再查 second',
        parameters: {
          type: 'object',
          properties: { key: { type: 'string', description: '查询键（first 或 second）' } },
          required: ['key'],
        },
      }
      const a1 = createAssistantMessage({ content: r1.blocks, source: { provider: 'antigravity-acp', model: MODEL } })
      const u2 = createUserMessage({
        content: [
          {
            type: 'text',
            text: '请先调用一次 fetch_code(key="first")，拿到结果后再调用一次 fetch_code(key="second")，最后把两个返回值用短横线拼起来回复我。',
          },
        ],
        source: { kind: 'user' },
      })

      const messages: RequestMessage[] = [u1, a1, u2]
      let toolBatches = 0
      let finalText = ''

      for (let guard = 0; guard < 6; guard += 1) {
        const step = await runStream(stack.adapter, {
          provider: 'antigravity-acp',
          model: MODEL,
          reasoningEffort: ReasoningEffortId('low'),
          sessionId: sid,
          tools: [TOOL],
          messages,
        })
        expect(step.failureCode, `MCP batches completed: ${toolBatches}`).toBeUndefined()
        messages.push(
          createAssistantMessage({ content: step.blocks, source: { provider: 'antigravity-acp', model: MODEL } }),
        )

        if (step.finishKind === 'tool-calls') {
          toolBatches += 1
          const calls = step.blocks.filter((b): b is ToolCallBlock => b.type === 'tool-call')
          expect(calls.length).toBeGreaterThan(0)
          for (const call of calls) {
            const val = call.arguments.includes('first') ? 'K101' : 'K202'
            messages.push(
              createToolResultMessage({
                callId: ToolCallId(call.id),
                content: [{ type: 'text', text: val }],
                isError: false,
              }),
            )
          }
          continue
        }
        expect(step.finishKind).toBe('stop')
        finalText = step.text
        break
      }

      expect(stack.logs.some((l) => l.includes('首次启用工具'))).toBe(true)
      expect(toolBatches).toBeGreaterThanOrEqual(2)
      expect(finalText).toContain('K101')
      expect(finalText).toContain('K202')
    }, 240_000)

    it('waits for cancel settlement when user immediately continues after aborting mid-stream', async () => {
      const stack = await createRealStack(toResolvedAccount(REAL_READY_ACCOUNTS[0]!), 20_000)
      const sid = `real-cancel-${Date.now()}` as GenerateOptions['sessionId']

      // 发起长回答并在收到首批流式块后立刻取消
      const ac = new AbortController()
      const u1 = createUserMessage({
        content: [
          { type: 'text', text: '用四十段话详细讲解操作系统的虚拟内存、页表与页面置换算法，不要使用任何工具。' },
        ],
        source: { kind: 'user' },
      })
      let abortedKind = ''
      for await (const chunk of stack.adapter.stream({
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: ReasoningEffortId('low'),
        sessionId: sid,
        signal: ac.signal,
        messages: [u1],
      })) {
        if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && !ac.signal.aborted) {
          ac.abort('user-stop')
        }
        if (chunk.type === 'finish') abortedKind = chunk.reason.kind
      }
      expect(abortedKind).toBe('aborted')

      // 零延迟立刻发下一条消息：必须由 #pendingCancels 等待上轮取消确认，绝不撞 wait for it to finish
      const u2 = createUserMessage({
        content: [{ type: 'text', text: '忽略上文，只回两个字：继续' }],
        source: { kind: 'user' },
      })
      const r2 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: ReasoningEffortId('low'),
        sessionId: sid,
        messages: [u1, u2],
      })
      expect(r2.failureCode).toBeUndefined()
      expect(r2.finishKind).toBe('stop')
      expect(r2.text.trim().length).toBeGreaterThan(0)
    }, 240_000)

    it('isolates caller abort during concurrent cold-start getLink and runs two real conversations concurrently on one link', async () => {
      const stack = await createRealStack(toResolvedAccount(REAL_READY_ACCOUNTS[0]!))

      // 并发冷启动：Caller 1 立刻 abort，Caller 2 必须正常拿到共享链路
      const ac1 = new AbortController()
      const p1 = stack.runtime.getLink({}, ac1.signal)
      const p2 = stack.runtime.getLink({})
      ac1.abort('caller-1-cancelled')
      await expect(p1).rejects.toThrow()
      const sharedLink = await p2
      expect(sharedLink.initialized).toBe(true)

      // 同一共享进程上两条真实对话并发执行
      const [resA, resB] = await Promise.all([
        runStream(stack.adapter, {
          provider: 'antigravity-acp',
          model: MODEL,
          reasoningEffort: ReasoningEffortId('low'),
          sessionId: `real-conc-a-${Date.now()}` as GenerateOptions['sessionId'],
          messages: [
            createUserMessage({ content: [{ type: 'text', text: '只回两个字：甲组' }], source: { kind: 'user' } }),
          ],
        }),
        runStream(stack.adapter, {
          provider: 'antigravity-acp',
          model: MODEL,
          reasoningEffort: ReasoningEffortId('low'),
          sessionId: `real-conc-b-${Date.now()}` as GenerateOptions['sessionId'],
          messages: [
            createUserMessage({ content: [{ type: 'text', text: '只回两个字：乙组' }], source: { kind: 'user' } }),
          ],
        }),
      ])
      expect(resA.finishKind).toBe('stop')
      expect(resB.finishKind).toBe('stop')
      expect(resA.text).toContain('甲组')
      expect(resB.text).toContain('乙组')
    }, 240_000)

    it.skipIf(REAL_READY_ACCOUNTS.length < 2)(
      'drains old account link cleanly without killing in-flight turn and resets session cleanly on new account',
      async () => {
        const accountA = toResolvedAccount(REAL_READY_ACCOUNTS[0]!)
        const accountB = toResolvedAccount(REAL_READY_ACCOUNTS[1]!)
        const stack = await createRealStack(accountA)

        const sidA = `real-acct-a-${Date.now()}` as GenerateOptions['sessionId']
        const sidB = `real-acct-b-${Date.now()}` as GenerateOptions['sessionId']
        const uA1 = createUserMessage({
          content: [{ type: 'text', text: '记住暗号 MULTI-77，只回两个字：记住' }],
          source: { kind: 'user' },
        })

        // 1. 账号 A 发起第 1 轮，在途期间切到账号 B 并同时在账号 B 发起对话
        let switched = false
        let textA1 = ''
        const blocksA1: ContentBlock[] = []
        let finishA1 = ''
        let promiseB: ReturnType<typeof runStream> | undefined

        for await (const chunk of stack.adapter.stream({
          provider: 'antigravity-acp',
          model: MODEL,
          reasoningEffort: ReasoningEffortId('low'),
          sessionId: sidA,
          messages: [uA1],
        })) {
          if (chunk.type === 'text-delta') textA1 += chunk.text
          if (chunk.type === 'block-end') blocksA1.push(chunk.block)
          if (!switched && (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')) {
            switched = true
            // 切到账号 B：账号 A 的在途回合绝不能被杀，而是优雅排空
            await stack.setAccount(accountB)
            promiseB = runStream(stack.adapter, {
              provider: 'antigravity-acp',
              model: MODEL,
              reasoningEffort: ReasoningEffortId('low'),
              sessionId: sidB,
              messages: [
                createUserMessage({ content: [{ type: 'text', text: '只回两个字：新号' }], source: { kind: 'user' } }),
              ],
            })
          }
          if (chunk.type === 'finish') finishA1 = chunk.reason.kind
        }

        if (!switched) {
          await stack.setAccount(accountB)
          promiseB = runStream(stack.adapter, {
            provider: 'antigravity-acp',
            model: MODEL,
            reasoningEffort: ReasoningEffortId('low'),
            sessionId: sidB,
            messages: [
              createUserMessage({ content: [{ type: 'text', text: '只回两个字：新号' }], source: { kind: 'user' } }),
            ],
          })
        }

        expect(finishA1).toBe('stop')
        expect(textA1.trim().length).toBeGreaterThan(0)

        const resB = await promiseB!
        expect(resB.finishKind).toBe('stop')
        expect(resB.text).toContain('新号')

        // 旧账号链路排空后自动回收
        await new Promise((r) => setTimeout(r, 200))
        expect(stack.runtime.retiredCount).toBe(0)

        // 2. 对话 A 在账号 B 下继续发第 2 轮：必须平滑 reset-fresh（历史保留），不能报 AGY_SESSION_UNRECOVERABLE
        const aA1 = createAssistantMessage({ content: blocksA1, source: { provider: 'antigravity-acp', model: MODEL } })
        const uA2 = createUserMessage({
          content: [{ type: 'text', text: '刚才的暗号是什么？只回暗号。' }],
          source: { kind: 'user' },
        })
        const resA2 = await runStream(stack.adapter, {
          provider: 'antigravity-acp',
          model: MODEL,
          reasoningEffort: ReasoningEffortId('low'),
          sessionId: sidA,
          messages: [uA1, aA1, uA2],
        })
        expect(resA2.failureCode).toBeUndefined()
        expect(resA2.finishKind).toBe('stop')
        expect(resA2.text).toContain('MULTI-77')

        // sessions.json 必须记录新账号 ID
        await new Promise((r) => setTimeout(r, 100))
        const persisted = await readSessionMap(stack.cacheDir)
        expect(persisted[`${sidA}::chat`]?.accountId).toBe(accountB.id)
      },
      300_000,
    )

    it('reuses in-place and resumes across restart when developer snapshots bulk-retire (Issue #9), and survives developer retirement mid-tool-turn', async () => {
      const account = toResolvedAccount(REAL_READY_ACCOUNTS[0]!)
      const stack = await createRealStack(account)
      const effort = ReasoningEffortId('low')

      const devSnap = (text: string) =>
        createDeveloperMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'mnemon', form: 'snapshot', sections: [{ name: 'runtime', text }] } as never,
        }) as RequestMessage
      const usr = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
      const asst = (blocks: ContentBlock[]) =>
        createAssistantMessage({
          content: blocks,
          source: { provider: 'antigravity-acp', model: MODEL },
        })

      const sid = `real-issue9-${Date.now()}` as GenerateOptions['sessionId']
      const d1 = devSnap('[MNEMON RUNTIME MEMORY SNAPSHOT v1] project=antigravity-acp')
      const d2 = devSnap('[MNEMON RUNTIME MEMORY SNAPSHOT v2] updated=day2')
      const d3 = devSnap('[MNEMON RUNTIME MEMORY SNAPSHOT v3] updated=day3')
      const d4 = devSnap('[MNEMON RUNTIME MEMORY SNAPSHOT v4] updated=day4')

      // 连续 4 轮累计注入 4 份不同 developer 快照（模拟 dsh-mnemon MAX_SNAPSHOTS=4）
      const u1 = usr('记住对话暗号 MNEMON-ANCHOR-77，只回复：记住了1')
      const r1 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        messages: [d1, u1],
      })
      expect(r1.finishKind).toBe('stop')
      const a1 = asst(r1.blocks)

      const u2 = usr('只回复：收到2')
      const r2 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        messages: [d1, u1, a1, d2, u2],
      })
      expect(r2.finishKind).toBe('stop')
      const a2 = asst(r2.blocks)

      const u3 = usr('只回复：收到3')
      const r3 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        messages: [d1, u1, a1, d2, u2, a2, d3, u3],
      })
      expect(r3.finishKind).toBe('stop')
      const a3 = asst(r3.blocks)

      const u4 = usr('只回复：收到4')
      const msgs4 = [d1, u1, a1, d2, u2, a2, d3, u3, a3, u4, d4]
      const r4 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        messages: msgs4,
      })
      expect(r4.finishKind).toBe('stop')
      const a4 = asst(r4.blocks)

      await stack.sessionStore.flush()
      const persistedAfterR4 = await readSessionMap(stack.cacheDir)
      const acpSessionId = persistedAfterR4[`${sid}::chat`]?.sessionId
      expect(acpSessionId).toBeTruthy()
      expect(persistedAfterR4[`${sid}::chat`]?.sentCount).toBe(msgs4.length)

      // 第 5 轮：精确复现 Issue #9 — 一次性退休 d1..d4（-4），末尾加 a4 + d5 + u5（+3），
      // 总长度 10 < sentCount(11)，验证原位 reuse（同一 acpSessionId、免冷重放）且模型同时看到旧暗号与新快照！
      const d5 = devSnap('[MNEMON RUNTIME MEMORY SNAPSHOT v5] secret_tag=MNEMON-NEW-55')
      const u5 = usr(
        '请在一行内同时写出：1) 我在第1轮让你记住的对话暗号；2) 最新快照里的 secret_tag 值。不要多余解释。',
      )
      const msgs5 = [u1, a1, u2, a2, u3, a3, u4, a4, d5, u5]
      expect(msgs5.length).toBeLessThan(msgs4.length)

      const r5 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        messages: msgs5,
      })
      expect(r5.failureCode).toBeUndefined()
      expect(r5.finishKind).toBe('stop')
      expect(r5.text).toContain('MNEMON-ANCHOR-77')
      expect(r5.text).toContain('MNEMON-NEW-55')

      await stack.sessionStore.flush()
      const persistedAfterR5 = await readSessionMap(stack.cacheDir)
      expect(persistedAfterR5[`${sid}::chat`]?.sessionId).toBe(acpSessionId)
      expect(stack.logs.some((line) => line.includes('已按主干原位对齐复用原 ACP 会话'))).toBe(true)
      expect(stack.logs.some((line) => line.includes('将新建会话并重放当前历史'))).toBe(false)

      // 第 6 轮：模拟跨进程重启，释放内存句柄后用同一 cacheDir 恢复，同时再次退休 d5 并注入 d6
      const a5 = asst(r5.blocks)
      const cacheDir = stack.cacheDir
      await stack.adapter.dispose()
      await stack.runtime.dispose()
      await stack.sessionStore.close()

      const { runtime: subprocess2, killAll: killAll2 } = createRealSubprocessRuntime()
      const logs2: string[] = []
      const log2 = {
        info: (m: string) => {
          logs2.push(m)
        },
        warn: (m: string, e?: unknown) => {
          logs2.push(`WARN ${m}${e ? `: ${e instanceof Error ? e.message : String(e)}` : ''}`)
        },
      }
      const sessionStore2 = createFileSessionStore(cacheDir)
      const catalog2 = new CatalogStore({ cacheDir })
      let adapter2Ref: AntigravityAcpAdapter | undefined
      const runtime2 = new AcpRuntimeManager({
        subprocess: subprocess2,
        readConfig: () => ({ agyCliPath: REAL_AGY_BIN!, cancelGraceMs: 15_000, idleRecycleMs: 0 }),
        resolveAccount: () => account,
        isLinkBusy: (link) => adapter2Ref?.isLinkBusy(link) ?? false,
        log: log2,
      })
      const adapter2 = new AntigravityAcpAdapter({
        catalog: catalog2,
        getLink: (handlers, signal) => runtime2.getLink(handlers, signal),
        recycleLink: (link) => runtime2.recycle(link),
        resolveAccount: () => account,
        sessionStore: sessionStore2,
        cwd: process.cwd(),
        readSettings: () => ({
          resumeSessions: true,
          cancelGraceMs: 15_000,
          idleRecycleMs: 0,
          promptTimeoutMs: 180_000,
          bridgeParkSettleMs: 150,
        }),
        log: log2,
      })
      adapter2Ref = adapter2
      disposers.push(async () => {
        await adapter2.dispose().catch(() => undefined)
        await runtime2.dispose().catch(() => undefined)
        await sessionStore2.close().catch(() => undefined)
        killAll2()
      })

      const d6 = devSnap('[MNEMON RUNTIME MEMORY SNAPSHOT v6] resume_tag=MNEMON-RESUME-66')
      const u6 = usr('再核对一次：一行写出第1轮的对话暗号和最新快照里的 resume_tag，不要多余解释。')
      const msgs6 = [u1, a1, u2, a2, u3, a3, u4, a4, u5, a5, d6, u6]
      const r6 = await runStream(adapter2, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        messages: msgs6,
      })
      expect(r6.failureCode).toBeUndefined()
      expect(r6.finishKind).toBe('stop')
      expect(r6.text).toContain('MNEMON-ANCHOR-77')
      expect(r6.text).toContain('MNEMON-RESUME-66')
      await sessionStore2.flush()
      expect((await readSessionMap(cacheDir))[`${sid}::chat`]?.sessionId).toBe(acpSessionId)
      expect(logs2.some((line) => line.includes('将按主干原位对齐 session/resume'))).toBe(true)

      // 补充实机验证：工具续轮中途退休历史 developer 快照并在尾部追加新快照，ContinuationState 不得打断回合
      const sidTool = `real-issue9-tool-${Date.now()}` as GenerateOptions['sessionId']
      const echoTool: ToolSchema = {
        name: 'echo_tag',
        description: 'Return the provided tag string.',
        parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
      }
      const td1 = devSnap('[MNEMON TOOL SNAPSHOT 1]')
      const td2 = devSnap('[MNEMON TOOL SNAPSHOT 2]')
      const tu1 = usr('请调用 echo_tag 工具，参数 tag="DEV-CONT-OK"，拿到结果后把结果原样回复给我。')
      const step1 = await runStream(adapter2, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sidTool,
        tools: [echoTool],
        messages: [td1, td2, tu1],
      })
      expect(step1.finishKind).toBe('tool-calls')
      const toolCall = step1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')
      expect(toolCall).toBeTruthy()
      const ta1 = asst(step1.blocks)
      const tr1 = createToolResultMessage({
        callId: toolCall!.id,
        content: [{ type: 'text', text: 'ECHO:DEV-CONT-OK' }],
        isError: false,
      })
      const td3 = devSnap('[MNEMON TOOL SNAPSHOT 3]')
      // 续轮时同时退休 td1、td2 并在尾部追加 td3
      const step2 = await runStream(adapter2, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sidTool,
        tools: [echoTool],
        messages: [tu1, ta1, tr1, td3],
      })
      expect(step2.failureCode).toBeUndefined()
      expect(step2.finishKind).toBe('stop')
      expect(step2.text).toContain('DEV-CONT-OK')
    }, 300_000)

    it('delivers trailing subagent-settled and tool-jobs mid-turn messages through MCP tool continuation without swallowing them (Issue #10)', async () => {
      const account = toResolvedAccount(REAL_READY_ACCOUNTS[0]!)
      const stack = await createRealStack(account)
      const effort = ReasoningEffortId('low')

      const waitAgentTool: ToolSchema = {
        name: 'wait_agent',
        description: 'Wait until a running background subagent settles.',
        parameters: {
          type: 'object',
          properties: { timeout_ms: { type: 'number' } },
        },
      }
      const sid = `real-issue10-${Date.now()}` as GenerateOptions['sessionId']
      const u1 = createUserMessage({
        content: [
          {
            type: 'text',
            text: '后台子智能体和后台任务都在运行中，请立即调用 wait_agent 工具等待它们完成；拿到完成汇报后，在一行内原样写出子智能体汇报中的 report_code 和后台任务通知中的 job_code，不要多余解释。',
          },
        ],
        source: { kind: 'user' },
      })

      const step1 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        tools: [waitAgentTool],
        messages: [u1],
      })
      expect(step1.finishKind).toBe('tool-calls')
      const waitCall = step1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call' && b.name === 'wait_agent')
      expect(waitCall).toBeTruthy()

      const a1 = createAssistantMessage({
        content: step1.blocks,
        source: { provider: 'antigravity-acp', model: MODEL },
      })
      // 与真实 DSH 一致：wait_agent 工具本身仅返回 {"timedOut":false}，真正汇报在尾部 subagent-settled 与 tool-jobs 中
      const tr1 = createToolResultMessage({
        callId: waitCall!.id,
        content: [{ type: 'text', text: '{"timedOut":false}' }],
        isError: false,
      })
      const subagentSettled = createUserMessage({
        content: [
          {
            type: 'text',
            text: 'Subagent "researcher" has settled.\nFinal report: analysis complete, report_code=SUBAGENT-OMEGA-42.',
          },
        ],
        source: { kind: 'subagent-settled' } as never,
      }) as RequestMessage
      const toolJobDone = createUserMessage({
        content: [
          {
            type: 'text',
            text: 'Background job job-99 completed with exit code 0: job_code=JOB-BETA-88.',
          },
        ],
        source: { kind: 'tool-jobs' } as never,
      }) as RequestMessage

      const msgsStep2 = [u1, a1, tr1, subagentSettled, toolJobDone]
      const step2 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        tools: [waitAgentTool],
        messages: msgsStep2,
      })
      expect(step2.failureCode).toBeUndefined()
      expect(step2.finishKind).toBe('stop')
      expect(step2.text).toContain('SUBAGENT-OMEGA-42')
      expect(step2.text).toContain('JOB-BETA-88')
      expect(
        stack.logs.some((line) =>
          line.includes('工具续轮透传步间宿主消息 count=2 [user:subagent-settled,user:tool-jobs]'),
        ),
      ).toBe(true)
      expect(stack.logs.some((line) => line.includes('将新建会话并重放当前历史'))).toBe(false)

      // 下一轮继续复用同一 ACP 会话，模型仍记得刚刚透传的子智能体汇报与后台任务结果
      await stack.sessionStore.flush()
      const acpSessionId = (await readSessionMap(stack.cacheDir))[`${sid}::chat`]?.sessionId
      expect(acpSessionId).toBeTruthy()

      const a2 = createAssistantMessage({
        content: step2.blocks,
        source: { provider: 'antigravity-acp', model: MODEL },
      })
      const u2 = createUserMessage({
        content: [{ type: 'text', text: '再确认一次刚才的 report_code 和 job_code，一行输出。' }],
        source: { kind: 'user' },
      })
      const round2 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        tools: [waitAgentTool],
        messages: [...msgsStep2, a2, u2],
      })
      expect(round2.failureCode).toBeUndefined()
      expect(round2.finishKind).toBe('stop')
      expect(round2.text).toContain('SUBAGENT-OMEGA-42')
      expect(round2.text).toContain('JOB-BETA-88')
      await stack.sessionStore.flush()
      expect((await readSessionMap(stack.cacheDir))[`${sid}::chat`]?.sessionId).toBe(acpSessionId)
    }, 300_000)

    it('forks idle ACP session for purpose=compaction without cold replay and keeps source session reusable (PR #16)', async () => {
      const stack = await createRealStack(toResolvedAccount(REAL_READY_ACCOUNTS[0]!))
      const sid = `real-compact-fork-${Date.now()}` as GenerateOptions['sessionId']
      const effort = ReasoningEffortId('low')
      const u1 = createUserMessage({
        content: [{ type: 'text', text: '请记住第1轮暗号 COMPACT-FORK-9821，只回复两个字：收到。' }],
        source: { kind: 'user' },
      })
      const r1 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        messages: [u1],
      })
      expect(r1.finishKind).toBe('stop')

      const a1 = createAssistantMessage({
        content: r1.blocks,
        source: { provider: 'antigravity-acp', model: MODEL },
      })
      const u2Tail = createUserMessage({
        content: [{ type: 'text', text: '请记住第2轮尾巴暗号 RETAINED-TAIL-7744，只回复两个字：明白。' }],
        source: { kind: 'user' },
      })
      const r2Tail = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        messages: [u1, a1, u2Tail],
      })
      expect(r2Tail.finishKind).toBe('stop')
      const a2Tail = createAssistantMessage({
        content: r2Tail.blocks,
        source: { provider: 'antigravity-acp', model: MODEL },
      })
      await stack.sessionStore.flush()
      const sourceSessionId = (await readSessionMap(stack.cacheDir))[`${sid}::chat`]?.sessionId
      expect(sourceSessionId).toBeTruthy()

      // 保留第2轮尾巴，仅压缩第1轮 [u1, a1]：agy 1.5.28+ 通过 _meta.jetbrains.air.fork 服务端精确截断，摘要含第1轮暗号且不含尾巴暗号
      const compactCmd: RequestMessage = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '列出当前会话中出现过的所有暗号。若没有看到第2轮尾巴暗号，请明确写出 NO_TAIL_SECRET。不要调用任何工具。',
          },
        ],
      }
      const comp = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        purpose: 'compaction',
        messages: [u1, a1, compactCmd],
      })
      expect(comp.finishKind).toBe('stop')
      expect(comp.text).toContain('COMPACT-FORK-9821')
      expect(comp.text).not.toContain('RETAINED-TAIL-7744')
      expect(stack.logs.some((line) => line.includes('forkedCompaction=true'))).toBe(true)
      expect(stack.logs.some((line) => line.includes('messageId=step-'))).toBe(true)

      // 源会话映射完好无损，且原位复用时仍同时记得第1轮与第2轮暗号
      await stack.sessionStore.flush()
      expect((await readSessionMap(stack.cacheDir))[`${sid}::chat`]?.sessionId).toBe(sourceSessionId)
      const u3 = createUserMessage({
        content: [{ type: 'text', text: '把第1轮暗号和第2轮尾巴暗号原样写在同一行。' }],
        source: { kind: 'user' },
      })
      const r3 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        messages: [u1, a1, u2Tail, a2Tail, u3],
      })
      expect(r3.finishKind).toBe('stop')
      expect(r3.text).toContain('COMPACT-FORK-9821')
      expect(r3.text).toContain('RETAINED-TAIL-7744')
      expect(stack.logs.some((line) => line.includes('reused=true'))).toBe(true)
    }, 180_000)

    it('continues in-flight ACP turn across mid-turn tool-result pruning and forks parked turn for mid-turn compaction without cold replay', async () => {
      const stack = await createRealStack(toResolvedAccount(REAL_READY_ACCOUNTS[0]!))
      const sid = `real-prune-midturn-fork-${Date.now()}` as GenerateOptions['sessionId']
      const effort = ReasoningEffortId('low')
      const stepTool: ToolSchema = {
        name: 'fetch_stage_secret',
        description: 'Fetch the dynamic secret for stage 1 or stage 2. You must call this tool sequentially.',
        parameters: {
          type: 'object',
          properties: { stage: { type: 'number' } },
          required: ['stage'],
        },
      }

      const u1 = createUserMessage({
        content: [{ type: 'text', text: '请记住第1轮暗号 PRUNE-TURN1-ALPHA，不要调用任何工具，只回复两个字：收到。' }],
        source: { kind: 'user' },
      })
      const r1 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        tools: [stepTool],
        messages: [u1],
      })
      expect(r1.finishKind).toBe('stop')
      await stack.sessionStore.flush()
      const sourceSessionId = (await readSessionMap(stack.cacheDir))[`${sid}::chat`]?.sessionId
      expect(sourceSessionId).toBeTruthy()
      const a1 = createAssistantMessage({
        content: r1.blocks,
        source: { provider: 'antigravity-acp', model: MODEL },
      })

      // Turn 2 step 1：触发 stage=1 工具调用
      const u2 = createUserMessage({
        content: [
          {
            type: 'text',
            text: '请先调用 fetch_stage_secret(stage=1)，拿到结果后再调用 fetch_stage_secret(stage=2)，两步都完成后把两个暗号一起输出。现在先调用 stage=1。',
          },
        ],
        source: { kind: 'user' },
      })
      const r2s1 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        tools: [stepTool],
        messages: [u1, a1, u2],
      })
      expect(r2s1.finishKind).toBe('tool-calls')
      const call1 = r2s1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')
      expect(call1).toBeTruthy()
      const a2s1 = createAssistantMessage({
        content: r2s1.blocks,
        source: { provider: 'antigravity-acp', model: MODEL },
      })
      const bigStage1Text = `STAGE1-SECRET-BETA\n${'P'.repeat(12_000)}\nSTAGE1-TAIL-END`
      const tr1 = createToolResultMessage({
        callId: call1!.id,
        content: [{ type: 'text', text: bigStage1Text }],
        isError: false,
      })

      // Turn 2 step 2：交付大工具结果，等待 stage=2 工具调用挂起
      const r2s2 = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        tools: [stepTool],
        messages: [u1, a1, u2, a2s1, tr1],
      })
      expect(r2s2.finishKind).toBe('tool-calls')
      const call2 = r2s2.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')
      expect(call2).toBeTruthy()
      const a2s2 = createAssistantMessage({
        content: r2s2.blocks,
        source: { provider: 'antigravity-acp', model: MODEL },
      })

      // 模拟 DSH 阶段 1（tool-result-pruner）在回合步间原地裁剪 tr1 中段
      const tr1Pruned = {
        ...tr1,
        content: [
          {
            type: 'text',
            text: `STAGE1-SECRET-BETA\n${'P'.repeat(100)}${DSH_TOOL_RESULT_PRUNE_MARKER}${'P'.repeat(100)}\nSTAGE1-TAIL-END`,
          },
        ],
      } as unknown as RequestMessage

      // 在 Turn 2 仍挂起等待 stage=2 回包时，触发步间阶段 2 压缩（截断点落在被裁剪的 tr1Pruned 上）
      const compactCmd: RequestMessage = {
        role: 'user',
        content: [{ type: 'text', text: '列出你在历史对话和工具结果中看到的第1轮暗号和 stage=1 暗号，不要调用工具。' }],
      }
      const midComp = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        purpose: 'compaction',
        messages: [u1, a1, u2, a2s1, tr1Pruned, compactCmd],
      })
      expect(midComp.finishKind).toBe('stop')
      expect(midComp.text).toContain('PRUNE-TURN1-ALPHA')
      expect(midComp.text).toContain('STAGE1-SECRET-BETA')
      expect(stack.logs.some((line) => line.includes('forkedCompaction=true'))).toBe(true)
      expect(stack.logs.some((line) => line.includes('冷重放超出字节预算'))).toBe(false)

      // 继续在原挂起会话上交付 stage=2 工具结果（历史里 tr1 已被 prune）：不得中止/重建，必须原位完成 Turn 2
      const tr2 = createToolResultMessage({
        callId: call2!.id,
        content: [{ type: 'text', text: 'STAGE2-SECRET-GAMMA' }],
        isError: false,
      })
      const r2done = await runStream(stack.adapter, {
        provider: 'antigravity-acp',
        model: MODEL,
        reasoningEffort: effort,
        sessionId: sid,
        tools: [stepTool],
        messages: [u1, a1, u2, a2s1, tr1Pruned, a2s2, tr2],
      })
      expect(r2done.finishKind).toBe('stop')
      expect(r2done.text).toContain('STAGE1-SECRET-BETA')
      expect(r2done.text).toContain('STAGE2-SECRET-GAMMA')
      await stack.sessionStore.flush()
      expect((await readSessionMap(stack.cacheDir))[`${sid}::chat`]?.sessionId).toBe(sourceSessionId)
      expect(stack.logs.some((line) => line.includes('冷重放超出字节预算'))).toBe(false)
    }, 180_000)
  },
)
