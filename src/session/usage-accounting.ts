import type { Usage as AcpUsage } from '@agentclientprotocol/sdk'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'

// Счётчики токенов не допускают округления отрицательных, дробных или небезопасных чисел.
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// За один шаг ACP сообщает отдельные входные и кэшированные токены (см. docs/claims.md, № 27).
// Не создаём отсутствующие счётчики и не подменяем несовпадающий итог расчётным значением.
export function normalizeAcpUsage(raw: AcpUsage | null | undefined): TokenUsage | undefined {
  if (!raw || !isCount(raw.inputTokens) || !isCount(raw.outputTokens)) return undefined
  const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens } = raw
  if ((cachedReadTokens != null && !isCount(cachedReadTokens))
    || (cachedWriteTokens != null && !isCount(cachedWriteTokens))) return undefined
  const sum = inputTokens + outputTokens + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0)
  if (!Number.isSafeInteger(sum)) return undefined
  return {
    inputTokens,
    outputTokens,
    ...(cachedReadTokens == null ? {} : { cacheReadTokens: cachedReadTokens }),
    ...(cachedWriteTokens == null ? {} : { cacheWriteTokens: cachedWriteTokens }),
    ...(isCount(thoughtTokens) && thoughtTokens <= outputTokens ? { reasoningTokens: thoughtTokens } : {}),
    ...(totalTokens === sum ? { totalTokens } : {}),
  }
}
