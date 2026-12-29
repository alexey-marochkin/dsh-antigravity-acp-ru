import type { LlmFailure, StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { classifyTurnOutcome } from '../src/session/round-orchestrator.js'
import { AGY_TURN_ERROR, PromptTurn } from '../src/session/turn-runner.js'

const NOTICE_429 = '\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n'
const NOTICE_BARE_RESOURCE_EXHAUSTED = '\n⚠ Resource has been exhausted (e.g. check quota).\n'
const NOTICE_QUOTA = '\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 37m.\n'

async function runNoticeTurn(options: { text: string }): Promise<{
  finish: LlmFailure | undefined
  terminations: Array<{ clean?: boolean }>
  chunks: StreamChunk[]
  finishes: StreamChunk[]
  promptSettledCalls: number
}> {
  let resolvePrompt!: (res: { stopReason: 'end_turn' }) => void
  const terminations: Array<{ clean?: boolean }> = []
  let promptSettledCalls = 0
  const turn = new PromptTurn('sid-notice', {
    link: {
      prompt: () =>
        new Promise<{ stopReason: 'end_turn' }>((r) => {
          resolvePrompt = r
        }),
      cancel: async () => undefined,
    } as never,
    bridge: { hasPending: () => false, deliverResults: async () => undefined } as never,
    bridgeOwner: 'sid-notice',
    promptTimeoutMs: 10_000,
    parkSettleMs: 1,
    onTerminate: (_reason, info) => terminations.push({ clean: info?.clean }),
    onPromptSettled: () => {
      promptSettledCalls += 1
    },
  })
  turn.startPrompt([{ type: 'text', text: 'continue' }])
  turn.handleSessionUpdate({
    sessionId: 'sid-notice',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: options.text } },
  } as never)
  resolvePrompt({ stopReason: 'end_turn' })

  let finish: LlmFailure | undefined
  const chunks: StreamChunk[] = []
  const finishes: StreamChunk[] = []
  for (;;) {
    const chunk = await turn.nextChunk()
    if (!chunk) break
    chunks.push(chunk)
    if (chunk.type === 'finish') {
      finishes.push(chunk)
      if (chunk.reason.kind === 'error') finish = chunk.reason.failure
    }
  }
  return {
    finish,
    terminations,
    chunks,
    finishes,
    promptSettledCalls,
  }
}

describe('upstream notices preserve the original failure', () => {
  it('preserves an explicit RATE_LIMIT from the link without inferring one from text', async () => {
    const turn = new PromptTurn('explicit-limit', {
      link: {
        prompt: async () => {
          throw Object.assign(new Error('busy'), { code: 'RATE_LIMIT' })
        },
      } as never,
      bridge: { hasPending: () => false } as never,
      bridgeOwner: 'explicit-limit',
      promptTimeoutMs: 10000,
      parkSettleMs: 1,
      onTerminate: () => undefined,
    })
    turn.startPrompt([{ type: 'text', text: 'continue' }])
    expect(await turn.nextChunk()).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'busy' } },
    })
    expect(await turn.nextChunk()).toBeUndefined()
  })
  it.each([
    [NOTICE_429, AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE, 429],
    [NOTICE_BARE_RESOURCE_EXHAUSTED, AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE, undefined],
    [NOTICE_QUOTA, AGY_TURN_ERROR.QUOTA, undefined],
    ['⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached.', AGY_TURN_ERROR.QUOTA, 429],
  ] as const)('does not infer a rate limit from %s', async (text, code, status) => {
    const { finish, terminations, finishes, chunks, promptSettledCalls } = await runNoticeTurn({ text })
    expect(finish?.code).toBe(code)
    expect(finish?.status).toBe(status)
    expect(terminations).toEqual([{ clean: true }])
    expect(promptSettledCalls).toBe(1)
    expect(finishes).toHaveLength(1)
    expect(chunks.some((c) => c.type === 'text-delta' || c.type === 'block-start')).toBe(false)
  })
  it('preserves ordinary single-line and multi-line warning replies without losing or stalling text', async () => {
    // 1. 普通单行 ⚠ 回复在 end_turn 确认非错误通告后完整透传。
    const single = await runNoticeTurn({
      text: '⚠ 注意：请先备份数据库再执行迁移。',
    })
    expect(single.finish).toBeUndefined()
    expect(
      single.chunks
        .filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta')
        .map((c) => c.text)
        .join(''),
    ).toBe('⚠ 注意：请先备份数据库再执行迁移。')
    expect(single.chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })

    // 2. 多行 ⚠ 正常回复在第二行非空文本到来时立刻实时流式外发，不等到 end_turn。
    let resolvePrompt!: (res: { stopReason: 'end_turn' }) => void
    const turn = new PromptTurn('sid-multiline-warn', {
      link: {
        prompt: () =>
          new Promise<{ stopReason: 'end_turn' }>((r) => {
            resolvePrompt = r
          }),
        cancel: async () => undefined,
      } as never,
      bridge: { hasPending: () => false, deliverResults: async () => undefined } as never,
      bridgeOwner: 'sid-multiline-warn',
      promptTimeoutMs: 10_000,
      parkSettleMs: 1,
      onTerminate: () => undefined,
    })
    turn.startPrompt([{ type: 'text', text: 'warn me' }])
    turn.handleSessionUpdate({
      sessionId: 'sid-multiline-warn',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ 注意：\n' } },
    } as never)
    turn.handleSessionUpdate({
      sessionId: 'sid-multiline-warn',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '1. 先备份数据库' } },
    } as never)
    // prompt 尚未结算，多行文本已经立刻流出。
    const c1 = await turn.nextChunk()
    const c2 = await turn.nextChunk()
    const c3 = await turn.nextChunk()
    expect(c1).toMatchObject({ type: 'block-start', blockType: 'text' })
    expect(c2).toMatchObject({ type: 'text-delta', text: '⚠ 注意：\n' })
    expect(c3).toMatchObject({ type: 'text-delta', text: '1. 先备份数据库' })
    resolvePrompt({ stopReason: 'end_turn' })
    const tail: StreamChunk[] = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      tail.push(chunk)
    }
    expect(tail.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('never turns a turn that already delivered a tool call into a retryable failure', async () => {
    let resolvePrompt!: (res: { stopReason: 'end_turn' }) => void
    const pending = new Set<string>()
    const turn = new PromptTurn('sid-notice-tools', {
      link: {
        prompt: () =>
          new Promise<{ stopReason: 'end_turn' }>((r) => {
            resolvePrompt = r
          }),
        cancel: async () => undefined,
      } as never,
      bridge: {
        hasPending: (id: string) => pending.has(id),
        deliverResults: async (results: Array<{ callId: string }>) => {
          for (const result of results) pending.delete(result.callId)
        },
      } as never,
      bridgeOwner: 'sid-notice-tools',
      promptTimeoutMs: 10_000,
      parkSettleMs: 1,
      onTerminate: () => undefined,
    })
    turn.startPrompt([{ type: 'text', text: 'step 1' }])
    turn.handleSessionUpdate({
      sessionId: 'sid-notice-tools',
      update: { sessionUpdate: 'tool_call', toolCallId: 'acp-tc-1', title: 'bash', status: 'pending' },
    } as never)
    pending.add('dsh-tools-1')
    turn.handleParkedCall({ callId: 'dsh-tools-1', name: 'bash', arguments: '{"command":"echo ok"}' })
    const step1: StreamChunk[] = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      step1.push(chunk)
    }
    expect(step1.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call')).toBe(true)
    expect(step1.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })

    // Step 2：回喂工具结果后，agy 以通用 429 通告收尾。整次请求已不能安全重发，维持文案分类。
    turn.resume()
    await turn.deliverToolResults([
      { callId: 'dsh-tools-1', text: 'ok', content: [{ type: 'text', text: 'ok' }], isError: false },
    ])
    turn.handleSessionUpdate({
      sessionId: 'sid-notice-tools',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: NOTICE_429 } },
    } as never)
    resolvePrompt({ stopReason: 'end_turn' })
    let finish: LlmFailure | undefined
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      if (chunk.type === 'finish' && chunk.reason.kind === 'error') finish = chunk.reason.failure
    }
    expect(finish?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
  })

  it('classifyTurnOutcome treats a retryable settled error as failed even on a reused session', () => {
    expect(classifyTurnOutcome('error', true, { reused: true, consecutiveErrors: 0 })).toBe('cancelled')
    expect(classifyTurnOutcome('error', true, { reused: true, consecutiveErrors: 0, retryable: true })).toBe('failed')
    expect(classifyTurnOutcome('error', true, { reused: false, consecutiveErrors: 0, retryable: true })).toBe('failed')
    expect(classifyTurnOutcome('error', false, { reused: true, consecutiveErrors: 0, retryable: true })).toBe('failed')
    expect(classifyTurnOutcome('aborted', true, { reused: true, consecutiveErrors: 0, retryable: true })).toBe(
      'cancelled',
    )
    expect(classifyTurnOutcome('stop', true, { reused: true, consecutiveErrors: 0, retryable: true })).toBe('delivered')
  })
})
