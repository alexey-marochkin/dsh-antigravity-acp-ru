/**
 * 统一的会话复用与工具续轮指纹判定。
 *
 * v1.0 关键修复：
 * - `ContinuationState` 与 `SessionCoordinator` 共享同一个 `routeFingerprint`；
 * - 工具目录不参与任何路由或续轮指纹（只作 `toolsDigest` 诊断日志），彻底解决
 *   回合中途或跨轮动态注入工具（如 `bcdp_*`）导致会话或工具续轮中断的问题；
 * - `messages` 中 `role === 'system'` 的系统提示消息只锚定槽位角色，不锁死动态内容与
 *   消息 ID，彻底避免其他插件（如搜索/技能目录）刷新系统提示时中断正在执行的工具续轮
 *   或误触发长会话全量冷重放（进而撞上上游 429）。
 */
import { createHash } from 'node:crypto'
import type { ContentBlock, GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

// Старые записи не хранят имя MCP-моста: однократно пересобираем их без старого каталога ACP.
export const ROUTE_FINGERPRINT_VERSION = 4

export function messageId(message: RequestMessage): string {
  const id = (message as { readonly id?: unknown }).id
  return typeof id === 'string' ? id : ''
}

export function messageSourceKind(message: RequestMessage): string | undefined {
  const source = (message as { readonly source?: { readonly kind?: unknown } }).source
  return source && typeof source.kind === 'string' ? source.kind : undefined
}

export function messageValue(message: RequestMessage): unknown {
  return message.role === 'tool'
    ? { role: message.role, content: message.content, toolCallId: message.toolCallId, isError: message.isError === true }
    : { role: message.role, content: message.content }
}

/** 键序无关的稳定 JSON 序列化。 */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
  })
}

export function reusableSessionKey(options: Pick<GenerateOptions, 'sessionId' | 'purpose'>): string | undefined {
  if (options.purpose !== undefined || !options.sessionId) return undefined
  return `${options.sessionId}::chat`
}

/**
 * 唯一路由指纹：只覆盖建会话后不可热改的维度（provider / model / effort / system）。
 * 工具目录刻意不参与，由 `toolsDigest` 单独记诊断日志。
 */
export function routeFingerprint(
  options: Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort' | 'system'>,
): string {
  return createHash('sha256').update(stableJson({
    provider: options.provider,
    model: options.model,
    effort: options.reasoningEffort?.toString(),
    system: options.system ?? '',
  })).digest('hex')
}

/**
 * 去掉思考档位的路由指纹（provider / 模型 / system）。
 *
 * 思考档位是 ACP 的运行时 `config_option`，可在复用或 `session/resume` 时通过
 * `session/set_config_option` 原位切换，无需重开会话或全量重放历史。
 */
export function routeBaseFingerprint(
  options: Pick<GenerateOptions, 'provider' | 'model' | 'system'>,
): string {
  return createHash('sha256').update(stableJson({
    provider: options.provider,
    model: options.model,
    system: options.system ?? '',
  })).digest('hex')
}

/**
 * 去掉模型与思考档位的路由指纹（仅覆盖 provider / system）。
 *
 * 模型与思考档位均为 ACP 的运行时 `config_option`，只要 provider 与 system 保持一致，
 * 切换模型或档位均可在原 ACP 会话上通过 `session/set_config_option` 原位续聊（免重放）；
 * 只有 system 本身变化才视为不可恢复。
 */
export function routeSystemFingerprint(
  options: Pick<GenerateOptions, 'provider' | 'system'>,
): string {
  return createHash('sha256').update(stableJson({
    provider: options.provider,
    system: options.system ?? '',
  })).digest('hex')
}

export function toolsDigest(tools: GenerateOptions['tools'] | undefined): string {
  return createHash('sha256').update(stableJson(
    [...(tools ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
  )).digest('hex')
}

/** 仅用于诊断日志：汇总 `messages` 中所有 `role === 'system'` 消息的内容摘要。 */
export function systemMessagesDigest(messages: readonly RequestMessage[]): string {
  return createHash('sha256').update(stableJson(
    messages.filter((message) => message.role === 'system').map((message) => message.content),
  )).digest('hex')
}

/** 判断消息序列是否包含宿主上下文压缩产生的 `compact-checkpoint`。 */
export function hasCompactionCheckpoint(messages: readonly RequestMessage[]): boolean {
  return messages.some((message) => messageSourceKind(message) === 'compact-checkpoint')
}

export function messageFingerprint(message: RequestMessage): string {
  // DSH 在插件配置变动或热重载时会用 `surfaceOp: replace` 原地替换 `messages` 中的
  // `role === 'system'` 消息（换新 id 与微调段落）。此处仅锚定槽位角色，避免把宿主动态
  // 刷新系统提示误判为前缀改写/上下文压缩，从而触发破坏性的全量冷重放。
  if (message.role === 'system') return stableJson({ role: 'system' })
  return stableJson({ id: messageId(message), value: messageValue(message) })
}

export function prefixHash(messages: readonly RequestMessage[], count: number = messages.length): string {
  const hash = createHash('sha256')
  for (const message of messages.slice(0, count)) hash.update(messageFingerprint(message)).update('\0')
  return hash.digest('hex')
}

export function prefixMatches(messages: readonly RequestMessage[], sentCount: number, sentHash: string): boolean {
  return Number.isSafeInteger(sentCount) && sentCount >= 0 && sentCount <= messages.length
    && prefixHash(messages, sentCount) === sentHash
}

export function outputHash(blocks: readonly ContentBlock[]): string {
  return createHash('sha256').update(stableJson(blocks)).digest('hex')
}

export function outputMatches(fresh: readonly RequestMessage[], expected: string | undefined): boolean {
  if (expected === undefined) return false
  const blocks: ContentBlock[] = []
  let inputSeen = false
  for (const message of fresh) {
    if (message.role === 'assistant') {
      if (inputSeen) return false
      blocks.push(...message.content)
    } else {
      inputSeen = true
    }
  }
  return outputHash(blocks) === expected
}

export function looksLikeInterruptedTurn(fresh: readonly RequestMessage[], expected: string | undefined): boolean {
  if (expected === undefined) return false
  return fresh.some((message) => message.role === 'assistant')
}

export function incrementalMessages(
  messages: readonly RequestMessage[],
  sentCount: number,
  options?: { skipToolResults?: boolean },
): RequestMessage[] {
  const skipTools = options?.skipToolResults === true
  const seen = new Set<string>()
  for (const message of messages.slice(0, sentCount)) {
    const id = messageId(message)
    if (id !== '') seen.add(id)
  }
  const result: RequestMessage[] = []
  for (const [index, message] of messages.entries()) {
    if (index < sentCount) continue
    if (message.role === 'assistant') continue
    if (skipTools && message.role === 'tool') continue
    const id = messageId(message)
    if (id !== '' && seen.has(id)) continue
    if (id !== '') seen.add(id)
    result.push(message)
  }
  const latestUser = result.findLastIndex((message) =>
    message.role === 'user' && (messageSourceKind(message) === undefined || messageSourceKind(message) === 'user'),
  )
  if (latestUser >= 0 && latestUser < result.length - 1) result.push(...result.splice(latestUser, 1))
  return result
}

/* ── 工具续轮完整性状态 ────────────────────────────────────────────── */

interface HistoryEntry {
  id: string
  role: RequestMessage['role']
  value: string
}

export class ContinuationState {
  readonly #routeSystem: string
  readonly #history: HistoryEntry[]
  readonly #knownIds: Set<string>
  readonly #emitted: ContentBlock[] = []

  constructor(options: GenerateOptions) {
    // Якорим продолжение только на provider + system: смена reasoningEffort или model в UI
    // во время выполнения инструмента не должна обрывать активный ACP prompt.
    // Новые параметры применятся на следующем новом ходе через session/set_config_option.
    this.#routeSystem = routeSystemFingerprint(options)
    this.#history = options.messages.map((message) => ({
      id: messageId(message),
      role: message.role,
      value: stableJson(messageValue(message)),
    }))
    this.#knownIds = new Set(this.#history.map((entry) => entry.id))
  }

  emitted(block: ContentBlock): void {
    this.#emitted.push(structuredClone(block))
  }

  isHostContext(message: RequestMessage): boolean {
    if (message.role === 'system') return !this.#knownIds.has(messageId(message))
    if (message.role !== 'user') return false
    if (messageSourceKind(message) === 'user') return false
    return !this.#knownIds.has(messageId(message))
  }

  trimTrailingHostContext(messages: readonly RequestMessage[]): readonly RequestMessage[] {
    let end = messages.length
    while (end > 0 && this.isHostContext(messages[end - 1]!)) end -= 1
    return end === messages.length ? messages : messages.slice(0, end)
  }

  accepts(options: GenerateOptions, resultCount: number): boolean {
    if (routeSystemFingerprint(options) !== this.#routeSystem) return false
    const current = this.trimTrailingHostContext(options.messages)
    const prefix = current.slice(0, -resultCount)
    if (prefix.length < this.#history.length) return false
    for (const [index, entry] of this.#history.entries()) {
      const message = prefix[index]
      if (message === undefined) return false
      // Обновление системных сообщений хостом на месте во время ожидания инструмента не должно рвать продолжение.
      if (entry.role === 'system' && message.role === 'system') continue
      if (messageId(message) !== entry.id) return false
      if (stableJson(messageValue(message)) !== entry.value) return false
    }
    const appended = prefix.slice(this.#history.length).filter((message) => !this.isHostContext(message))
    if (appended.some((message) => message.role !== 'assistant')) return false
    return stableJson(appended.flatMap((message) => [...message.content])) === stableJson(this.#emitted)
  }
}

/** 持有续轮账本的宿主（adapter 里是 `ActiveConversation`）。 */
export interface ContinuationHost {
  continuation: ContinuationState
}

/**
 * 续轮被接受后立刻换一本新账本，返回新账本。
 *
 * `ContinuationState` 的语义是「**一次** prompt 的历史 + 这次 prompt 产出的块」：
 * `#history` 在构造时冻结，`#emitted` 只增不减。一个 ACP 会话里 agent 可以连着
 * 发起多段工具调用（每段都是同一 prompt 的续轮），若不换账本：
 * - `#history` 停在最早那次请求上；
 * - `#emitted` 把第 2、3… 段的输出全部累加。
 *
 * 于是从第二段工具调用起 `accepts()` 恒为假，adapter 会误判「输入已偏离当前
 * 工具续轮」而 abort 整个回合；abort 又把会话标成 `cancelled`，下一轮
 * `evaluateRecordContinuity` 只在尾部看到未投递的工具结果与旧 assistant 输出，
 * 直接报 `AGY_SESSION_UNRECOVERABLE（没有可发送的增量消息）`，对话报废。
 *
 * 因此「接受续轮」与「换账本」必须是同一个原子动作，见
 * `AntigravityAcpAdapter.#streamSerialized`。
 */
export function rotateContinuation(host: ContinuationHost, options: GenerateOptions): ContinuationState {
  const next = new ContinuationState(options)
  host.continuation = next
  return next
}
