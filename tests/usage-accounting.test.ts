import type { UsageUpdate } from '@agentclientprotocol/sdk'
import { describe, expect, it } from 'vitest'
import { TurnUsageAccounting } from '../src/session/usage-accounting.js'

function usage(
  inputTokens: number,
  cachedReadTokens: number,
  cachedWriteTokens: number,
  outputTokens: number,
  thoughtTokens: number,
  totalTokens: number,
) {
  return { inputTokens, cachedReadTokens, cachedWriteTokens, outputTokens, thoughtTokens, totalTokens }
}

function frame(used: number, turnUsage?: unknown): UsageUpdate {
  return { size: 1_048_576, used, ...(turnUsage === undefined ? {} : { _meta: { antigravity: { turnUsage } } }) }
}

// agy 1.6.4 / gemini-4-neon low，真实 ACP 累计；期望值由同次采集的独立遥测逐项核对。
const a = usage(3634, 0, 0, 153, 115, 3787)
const b = usage(5876, 1577, 0, 231, 153, 7684)
const c = usage(8034, 3347, 0, 293, 211, 11674)
const first = frame(3787, a)
const second = frame(3897, b)
const third = frame(3990, c)
const last = {
  inputTokens: 2158,
  cacheReadTokens: 1770,
  cacheWriteTokens: 0,
  outputTokens: 62,
  reasoningTokens: 58,
  totalTokens: 3990,
}

describe('ACP 原生 turnUsage', () => {
  it('每个可见工具步骤只消费一次完整差值，输出与思考不挪到末步', () => {
    const turn = new TurnUsageAccounting()
    turn.observe(frame(0))
    expect(turn.takeStep()).toBeUndefined()
    turn.observe(first)
    turn.observe(frame(0))
    expect(turn.takeStep()).toEqual({
      inputTokens: 3634,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 153,
      reasoningTokens: 115,
      totalTokens: 3787,
    })
    expect(turn.takeStep()).toBeUndefined()
    turn.observe(first)
    expect(turn.takeStep()).toBeUndefined()
    turn.observe(second)
    turn.observe(second)
    turn.observe(first)
    expect(turn.takeStep()).toEqual({
      inputTokens: 2242,
      cacheReadTokens: 1577,
      cacheWriteTokens: 0,
      outputTokens: 78,
      reasoningTokens: 38,
      totalTokens: 3897,
    })
    turn.observe(third)
    expect(turn.finish(c)).toEqual(last)
    expect(turn.finish(c)).toBeUndefined()
  })

  it('#51：两次失败未派发 DSH 工具步，最终只报最后一次调用而非整轮', () => {
    const turn = new TurnUsageAccounting()
    const full = usage(8059, 3350, 0, 234, 140, 11643)
    turn.observe(frame(3771, usage(3637, 0, 0, 134, 89, 3771)))
    turn.observe(frame(3905, usage(5876, 1580, 0, 220, 129, 7676)))
    turn.observe(frame(3967, full))
    expect(turn.finish(full)).toEqual({
      inputTokens: 2183,
      cacheReadTokens: 1770,
      cacheWriteTokens: 0,
      outputTokens: 14,
      reasoningTokens: 11,
      totalTokens: 3967,
    })
  })

  it.each([
    usage(3100, 0, 0, 26, 24, 3126),
    usage(2187, 1043, 0, 25, 23, 3255),
    usage(2179, 1181, 0, 67, 50, 3427),
    usage(2177, 1181, 0, 61, 56, 3419),
    usage(10, 20, 30, 8000, 7999, 8060),
  ])('复用、分叉和新回合均从零累计，保留缓存写入与长输出：$totalTokens', (raw) => {
    const turn = new TurnUsageAccounting()
    turn.observe(frame(raw.totalTokens, raw))
    expect(turn.finish()).toEqual({
      inputTokens: raw.inputTokens,
      cacheReadTokens: raw.cachedReadTokens,
      cacheWriteTokens: raw.cachedWriteTokens,
      outputTokens: raw.outputTokens,
      reasoningTokens: raw.thoughtTokens,
      totalTokens: raw.totalTokens,
    })
  })

  it('丢失首帧不报两次调用之和，后续连续帧恢复', () => {
    const turn = new TurnUsageAccounting()
    turn.observe(second)
    expect(turn.takeStep()).toBeUndefined()
    turn.observe(third)
    expect(turn.finish(c)).toEqual(last)
  })

  it('缺中间帧后即便迟到也不补猜或沿用旧值', () => {
    const turn = new TurnUsageAccounting()
    turn.observe(first)
    turn.observe(third)
    turn.observe(second)
    expect(turn.finish(c)).toBeUndefined()
  })

  it('仅在有单次 used 佐证时从末包精确恢复六桶', () => {
    const turn = new TurnUsageAccounting()
    turn.observe(first)
    turn.observe(second)
    turn.observe(frame(3990))
    expect(turn.finish(c)).toEqual(last)
    expect(turn.finish(c)).toBeUndefined()
    expect(new TurnUsageAccounting().finish(c)).toBeUndefined()
  })

  it('仅有 used 不作输入量；不能跨步借用，也不把多次调用的剩余量当单次', () => {
    const turn = new TurnUsageAccounting()
    turn.observe(frame(3787))
    expect(turn.takeStep()).toBeUndefined()
    expect(turn.finish(a)).toBeUndefined()
    turn.observe(first)
    turn.observe(frame(3990))
    expect(turn.finish(c)).toBeUndefined()
  })

  it.each([
    frame(3898, b),
    frame(-1, b),
    frame(3897.5, b),
    frame(Number.NaN, b),
    frame(3897, null),
    ...[
      { cachedWriteTokens: undefined },
      { thoughtTokens: -1 },
      { thoughtTokens: 232 },
      { inputTokens: '5876' },
      { cachedReadTokens: 0.5 },
      { totalTokens: 7685 },
      { totalTokens: Number.MAX_SAFE_INTEGER + 1 },
      { thoughtTokens: 100 },
      { thoughtTokens: 200 },
      { inputTokens: 3500, cachedReadTokens: 3953 },
    ].map((fields) => frame(3897, { ...b, ...fields })),
  ])('拒绝异常计数、分桶倒退或差值不守恒，不沿用旧帧 #%#', (update) => {
    const turn = new TurnUsageAccounting()
    turn.observe(first)
    turn.observe(update)
    expect(turn.takeStep()).toBeUndefined()
    expect(turn.finish(b)).toBeUndefined()
  })

  it('损坏的扩展不当作仅含 used 的末帧恢复', () => {
    const turn = new TurnUsageAccounting()
    turn.observe(first)
    turn.observe(frame(3897, {}))
    expect(turn.finish(b)).toBeUndefined()
  })

  it.each([b, { ...a, thoughtTokens: 116 }, { ...a, totalTokens: 0 }])('末包与最后累计冲突时不报', (raw) => {
    const turn = new TurnUsageAccounting()
    turn.observe(first)
    expect(turn.finish(raw)).toBeUndefined()
  })
})
