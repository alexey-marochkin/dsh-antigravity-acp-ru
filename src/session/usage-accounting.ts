/** 每次 ACP session/prompt 独立记账，同一回合内的工具续轮共享累计值。 */
import type { UsageUpdate } from '@agentclientprotocol/sdk'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { isRecord } from '../core/guards.js'

// agy 1.6.4 的 turnUsage 六桶均显式返回（含零值），思考已包含在输出内。
type Counters = Required<TokenUsage>
const zero: Counters = {
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function counters(raw: unknown): Counters | undefined {
  if (!isRecord(raw)) return undefined
  const { inputTokens, cachedReadTokens, cachedWriteTokens, outputTokens, thoughtTokens, totalTokens } = raw
  if (
    !count(inputTokens) ||
    !count(cachedReadTokens) ||
    !count(cachedWriteTokens) ||
    !count(outputTokens) ||
    !count(thoughtTokens) ||
    !count(totalTokens) ||
    thoughtTokens > outputTokens ||
    inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens !== totalTokens
  )
    return undefined
  return {
    inputTokens,
    cacheReadTokens: cachedReadTokens,
    cacheWriteTokens: cachedWriteTokens,
    outputTokens,
    reasoningTokens: thoughtTokens,
    totalTokens,
  }
}

function difference(next: Counters, prev: Counters): Counters | undefined {
  const delta = {
    inputTokens: next.inputTokens - prev.inputTokens,
    cacheReadTokens: next.cacheReadTokens - prev.cacheReadTokens,
    cacheWriteTokens: next.cacheWriteTokens - prev.cacheWriteTokens,
    outputTokens: next.outputTokens - prev.outputTokens,
    reasoningTokens: next.reasoningTokens - prev.reasoningTokens,
    totalTokens: next.totalTokens - prev.totalTokens,
  }
  if (!Object.values(delta).every(count) || delta.reasoningTokens > delta.outputTokens) return undefined
  return delta
}

export class TurnUsageAccounting {
  #cumulative = zero
  // 只有 used、没有 turnUsage 的通知只能在末步与总账核对，不能直接上报。
  #pending: Counters | number | undefined

  observe(update: UsageUpdate): void {
    const meta = update._meta?.antigravity
    const raw = isRecord(meta) ? meta.turnUsage : undefined
    if (update.used === 0 && raw === undefined) return // session/new 初始化通知可能晚到
    const next = counters(raw)
    if (!next) {
      this.#pending = raw === undefined && count(update.used) ? update.used : undefined
      return
    }
    if (next.totalTokens < this.#cumulative.totalTokens) return
    const delta = difference(next, this.#cumulative)
    if (delta?.totalTokens === 0) return
    this.#pending = undefined
    if (!delta || !count(update.used)) return
    this.#cumulative = next
    // #51：一个 DSH 步骤可能包含多次内部重试，只报最后一次。跨缺帧的累计值仅作后续基线。
    if (delta.totalTokens === update.used) this.#pending = delta
  }

  takeStep(): Counters | undefined {
    const pending = this.#pending
    this.#pending = undefined
    return typeof pending === 'number' ? undefined : pending
  }

  finish(raw?: unknown): TokenUsage | undefined {
    const used = typeof this.#pending === 'number' ? this.#pending : undefined
    const pending = this.takeStep()
    if (raw == null) return pending
    const full = counters(raw)
    if (!full) return undefined
    const remainder = difference(full, this.#cumulative)
    if (!remainder) return undefined
    if (remainder.totalTokens === 0) return pending
    // 末帧仅有 used 时，只有总账减去前序累计恰好等于它，才能还原单次用量。
    return remainder.totalTokens === used ? remainder : undefined
  }
}
