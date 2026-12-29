import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { EvaluatedRecord } from './session-coordinator.js'
import { messageFingerprint, messageId, outputHash, outputMatches, stableJson } from './session-reuse.js'

export const DEVOS_LEGACY_VERSION = 4

/** В 1.2.13 снимок DSH занимал постоянный слот, а у результата с ID учитывался конверт без содержимого. */
function legacyFingerprint(message: RequestMessage): string {
  if (message.role === 'user') {
    const source = message.source as { kind?: string; form?: string } | undefined
    const kind = source?.kind
    const form = source?.form
    if (kind !== 'compact-checkpoint') {
      if (form === 'snapshot' || form === 'instructions' || form === 'catalog' || form === 'memory-snapshot') {
        return stableJson({ role: 'user', ambient: `${kind ?? 'host'}:${form}` })
      }
      if (kind === 'model-selection' || kind === 'project-memory' || kind === 'tool-goal') {
        return stableJson({ role: 'user', ambient: kind })
      }
    }
  }
  if (message.role === 'tool' && messageId(message)) {
    return stableJson({
      id: messageId(message),
      value: { role: 'tool', toolCallId: message.toolCallId, isError: message.isError === true },
    })
  }
  return messageFingerprint(message)
}

/** Сравнивает все сообщения v4 без выравнивания, усечения или перехода на скелет истории. */
export function legacyPrefixMatches(messages: readonly RequestMessage[], record: EvaluatedRecord): boolean {
  const count = record.sentCount
  if (!Number.isSafeInteger(count) || count <= 0 || count > messages.length) return false
  const hash = createHash('sha256')
  for (const message of messages.slice(0, count)) hash.update(legacyFingerprint(message)).update('\0')
  return hash.digest('hex') === record.sentHash
}

/** Разрешает только одноразовое сжатие CLI того же аккаунта. Рабочий каталог новой сессии определяет DSH. */
export function canForkLegacyForCompaction(
  record: EvaluatedRecord,
  options: GenerateOptions<string>,
  accountId?: string,
): boolean {
  if (record.routeVersion !== DEVOS_LEGACY_VERSION || options.purpose !== 'compaction' || options.tools?.length)
    return false
  if (!accountId?.trim() || record.accountId !== `${accountId}::cli`) return false
  const profile = process.env.DSH_PROFILE_DIR
  if (record.cwd !== process.cwd() && !(profile && isAbsolute(profile) && record.cwd === profile)) return false
  const { messages } = options
  if (messages.at(-1)?.role !== 'user' || !legacyPrefixMatches(messages, record)) return false
  const reply = messages.slice(record.sentCount, -1)
  return (
    reply.length > 0 &&
    reply.every((message) => message.role === 'assistant' && message.source?.provider === options.provider) &&
    record.outputHash !== outputHash([]) &&
    outputMatches(reply, record.outputHash)
  )
}
