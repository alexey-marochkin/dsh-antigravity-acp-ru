/**
 * 真机用量、缓存读取与上下文水位端到端回归测试（真实账号 + 真实 `agy acp`，#51 仅注入 MCP 工具错误）。
 *
 * 运行方式：
 *   AGY_REAL_ACP=1 npx vitest run tests/real-usage-accounting.test.ts
 *
 * 对照原始 ACP 通知、DSH 每步用量和整轮响应。隐藏重试只比较最后一次模型调用。
 */

import type { Usage } from '@agentclientprotocol/sdk/unstable'
import type {
  ContentBlock,
  GenerateOptions,
  RequestMessage,
  TokenUsage,
  ToolCallBlock,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgeScopeManager } from '../src/bridge/mcp-scope.js'
import { TurnUsageAccounting } from '../src/session/usage-accounting.js'
import { createRealAdapter } from './helpers/real-adapter.js'

const REAL_ENABLED = process.env.AGY_REAL_ACP === '1'

const TOOLS: ToolSchema[] = [
  {
    name: 'lookup_magic_value',
    description: '查询指定标签对应的魔术数值，必须调用此工具获取真实数值',
    parameters: {
      type: 'object',
      properties: { tag: { type: 'string', description: '查询标签' } },
      required: ['tag'],
    },
  },
]

/** 与 DSH `@deepseek-ai/dsh-token-meter/lib/types/turn-usage.js` 完全等价的严格校验。 */
function assertValidDshUsage(usage: TokenUsage | undefined): asserts usage is TokenUsage {
  expect(usage).toBeDefined()
  const u = usage!
  const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  expect(isCount(u.inputTokens)).toBe(true)
  expect(isCount(u.outputTokens)).toBe(true)
  expect(isCount(u.cacheReadTokens)).toBe(true)
  expect(isCount(u.cacheWriteTokens)).toBe(true)
  expect(isCount(u.totalTokens)).toBe(true)
  expect(isCount(u.reasoningTokens)).toBe(true)
  expect(u.reasoningTokens).toBeLessThanOrEqual(u.outputTokens)
  const knownPrompt = u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
  expect(u.totalTokens).toBe(knownPrompt + u.outputTokens)
}

type Frame = { used: number; cumulative: Usage }

function captureUsage() {
  const updates = vi.spyOn(TurnUsageAccounting.prototype, 'observe')
  const final = vi.spyOn(TurnUsageAccounting.prototype, 'finish')
  return () => {
    const total = final.mock.calls.at(-1)?.[0]
    if (!total) throw new Error('缺少 PromptResponse.usage')
    const frames = updates.mock.calls
      .filter(([u]) => u.used > 0)
      .map(([u]) => {
        const meta = u._meta?.antigravity as { turnUsage?: Usage } | undefined
        if (!meta?.turnUsage) throw new Error('缺少 turnUsage')
        return { used: u.used, cumulative: meta.turnUsage }
      })
    expect(frames.at(-1)?.cumulative).toEqual(total)
    return frames
  }
}

// 将 DSH 每步值加回上一个原生累计值，逐字段核对，而非复用生产差分函数。
function assertStep(frames: Frame[], index: number, step: TokenUsage) {
  const previous = frames[index - 1]?.cumulative
  expect(step.totalTokens).toBe(frames[index]!.used)
  expect(step.outputTokens).toBeGreaterThan(0)
  expect(frames[index]!.cumulative).toMatchObject({
    inputTokens: (previous?.inputTokens ?? 0) + step.inputTokens,
    cachedReadTokens: (previous?.cachedReadTokens ?? 0) + step.cacheReadTokens!,
    cachedWriteTokens: (previous?.cachedWriteTokens ?? 0) + step.cacheWriteTokens!,
    outputTokens: (previous?.outputTokens ?? 0) + step.outputTokens,
    thoughtTokens: (previous?.thoughtTokens ?? 0) + step.reasoningTokens!,
    totalTokens: (previous?.totalTokens ?? 0) + step.totalTokens!,
  })
}

async function runStep(
  adapter: Awaited<ReturnType<typeof createRealAdapter>>['adapter'],
  options: GenerateOptions,
): Promise<{ blocks: ContentBlock[]; usage?: TokenUsage; finishKind: string }> {
  const blocks: ContentBlock[] = []
  let usage: TokenUsage | undefined
  let finishKind = ''
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'block-end') blocks.push(chunk.block)
    if (chunk.type === 'usage') {
      expect(usage).toBeUndefined()
      usage = chunk.usage
    }
    if (chunk.type === 'finish') finishKind = chunk.reason.kind
  }
  return { blocks, usage, finishKind }
}

describe.skipIf(!REAL_ENABLED)('真机账号：单步与多步工具回合的用量、缓存与水位对账', () => {
  afterEach(() => vi.restoreAllMocks())

  it('单步无工具回合：原生六桶与总账一致', async () => {
    const real = await createRealAdapter()
    const capture = captureUsage()
    try {
      const result = await runStep(real.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: `real-usage-single-${Date.now()}` as GenerateOptions['sessionId'],
        messages: [
          createUserMessage({
            content: [{ type: 'text', text: '请用两句话简要说明什么是二分查找。' }],
            source: { kind: 'user' },
          }),
        ],
      })
      expect(result.finishKind).toBe('stop')
      assertValidDshUsage(result.usage)
      expect(result.usage.inputTokens + (result.usage.cacheReadTokens ?? 0)).toBeGreaterThan(0)
      const frames = capture()
      expect(frames).toHaveLength(1)
      assertStep(frames, 0, result.usage)
    } finally {
      await real.dispose()
    }
  }, 120_000)

  it('#51: MCP 在工具派发前失败，真实 ACP 内部重试不应累加上下文', async () => {
    const real = await createRealAdapter()
    // 只让这个测试进程内的 MCP 返回错误；模型、usage_update 和 PromptResponse 均走真机。
    const failure = vi.spyOn(BridgeScopeManager.prototype, 'parkCall').mockResolvedValue({
      content: [{ type: 'text', text: 'Lookup temporarily unavailable.' }],
      isError: true,
    })
    const capture = captureUsage()
    try {
      const result = await runStep(real.adapter, {
        provider: 'antigravity-acp',
        model: 'gemini-4-neon',
        sessionId: `real-usage-hidden-${Date.now()}` as GenerateOptions['sessionId'],
        tools: TOOLS,
        messages: [
          createUserMessage({
            content: [
              {
                type: 'text',
                text: '请调用 lookup_magic_value 查询 tag="first"。如果失败，只重试一次，再失败就直接回复“查询失败”。不要调用其他工具。',
              },
            ],
            source: { kind: 'user' },
          }),
        ],
      })
      expect(result.finishKind).toBe('stop')
      expect(failure).toHaveBeenCalled()
      assertValidDshUsage(result.usage)
      const frames = capture()
      expect(frames.length).toBeGreaterThan(1)
      assertStep(frames, frames.length - 1, result.usage)
      const raw = frames.at(-1)!.cumulative
      if (raw.inputTokens == null || raw.cachedReadTokens == null || raw.cachedWriteTokens == null) {
        throw new Error('缺少 agy 原生输入或缓存计数')
      }
      const aggregate = raw.inputTokens + raw.cachedReadTokens + raw.cachedWriteTokens
      const prompt = result.usage.inputTokens + result.usage.cacheReadTokens! + result.usage.cacheWriteTokens!
      console.info('#51', {
        failedCalls: failure.mock.calls.length,
        aggregate,
        prompt,
        output: result.usage.outputTokens,
      })
      expect(prompt).toBeLessThan(aggregate)
    } finally {
      await real.dispose()
    }
  }, 180_000)

  it('多步工具回合：每步分别上报输入、缓存、输出和思考，累计值与原生帧逐项一致', async () => {
    const real = await createRealAdapter()
    const capture = captureUsage()
    try {
      const sessionId = `real-usage-multi-${Date.now()}` as GenerateOptions['sessionId']
      const messages: RequestMessage[] = [
        createUserMessage({
          content: [
            {
              type: 'text',
              text: '请先调用工具 lookup_magic_value（tag="first"），拿到结果后用该结果作为新的 tag 再调用一次该工具，两次不能并行。最后把两个结果相加后用一句话告诉我总和。',
            },
          ],
          source: { kind: 'user' },
        }),
      ]

      const stepUsages: TokenUsage[] = []
      let toolRounds = 0

      for (let guard = 0; guard < 6; guard += 1) {
        const step = await runStep(real.adapter, {
          provider: 'antigravity-acp',
          model: 'gemini-4-neon',
          sessionId,
          tools: TOOLS,
          messages,
        })
        assertValidDshUsage(step.usage)
        stepUsages.push(step.usage)

        messages.push(
          createAssistantMessage({
            content: step.blocks,
            source: { provider: 'antigravity-acp', model: 'gemini-4-neon' },
          }),
        )

        if (step.finishKind === 'tool-calls') {
          toolRounds += 1
          const calls = step.blocks.filter((b): b is ToolCallBlock => b.type === 'tool-call')
          expect(calls.length).toBeGreaterThan(0)
          for (const call of calls) {
            const val = call.arguments.includes('first') ? '10001' : '20002'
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
        break
      }

      expect(toolRounds).toBeGreaterThanOrEqual(2)
      const frames = capture()
      expect(frames).toHaveLength(stepUsages.length)
      for (const [index, step] of stepUsages.entries()) assertStep(frames, index, step)
    } finally {
      await real.dispose()
    }
  }, 180_000)
})
