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

// В DSH 0.3 purpose объявляет автор запроса; адаптер принимает и внешние служебные назначения.
export type AcpRequest = GenerateOptions<string>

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

export function messageSourceForm(message: RequestMessage): string | undefined {
  const source = (message as { readonly source?: { readonly form?: unknown } }).source
  return source && typeof source.form === 'string' ? source.form : undefined
}

/**
 * Определяет тип пассивного контекстного слота хоста DSH (`role === 'user'`),
 * который хост автоматически подставляет или обновляет на месте между шагами
 * (`time-context`, `runtime-context`, `skill-catalog`, `agent-instructions`, `dsh-mnemon`, `model-selection`, `compact-checkpoint`).
 */
export function ambientStepContextKind(message: RequestMessage): string | undefined {
  if (message.role !== 'user') return undefined
  const kind = messageSourceKind(message)
  if (kind === 'compact-checkpoint') return 'compact-checkpoint'
  const form = messageSourceForm(message)
  if (form === 'snapshot' || form === 'instructions' || form === 'catalog' || form === 'memory-snapshot') {
    return `${kind ?? 'host'}:${form}`
  }
  if (kind === 'model-selection' || kind === 'project-memory' || kind === 'tool-goal') {
    return kind
  }
  return undefined
}

/** Сообщение является фоновым системным/контекстным блоком шага, а не событием диалога. */
export function isAmbientStepContext(message: RequestMessage): boolean {
  return message.role === 'system' || ambientStepContextKind(message) !== undefined
}

/**
 * Сообщение `role === 'user'` представляет реальный входящий запрос или событие
 * (сообщение пользователя, `user-approval`, раунд `/goal`, ответ субагента или сигнал фоновой задачи),
 * способное инициировать новый ход или доставляться в активный цикл инструментов.
 */
export function isTurnTriggerUserMessage(message: RequestMessage): boolean {
  return message.role === 'user' && !isAmbientStepContext(message)
}

export function toolEnvelopeValue(message: Extract<RequestMessage, { role: 'tool' }>): unknown {
  return { role: message.role, toolCallId: message.toolCallId, isError: message.isError === true }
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

export function reusableSessionKey(options: Pick<AcpRequest, 'sessionId' | 'purpose'>): string | undefined {
  if (options.purpose !== undefined || !options.sessionId) return undefined
  return `${options.sessionId}::chat`
}

/**
 * 唯一路由指纹：只覆盖建会话后不可热改的维度（provider / model / effort / system）。
 * 工具目录刻意不参与，由 `toolsDigest` 单独记诊断日志。
 */
export function routeFingerprint(
  options: Pick<AcpRequest, 'provider' | 'model' | 'reasoningEffort' | 'system'>,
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
  options: Pick<AcpRequest, 'provider' | 'model' | 'system'>,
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
  options: Pick<AcpRequest, 'provider' | 'system'>,
): string {
  return createHash('sha256').update(stableJson({
    provider: options.provider,
    system: options.system ?? '',
  })).digest('hex')
}

export function toolsDigest(tools: AcpRequest['tools'] | undefined): string {
  return createHash('sha256').update(stableJson(
    [...(tools ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
  )).digest('hex')
}

// Изменение системного правила или снимка на прежнем месте требует передачи новой версии в дельте.
export function systemMessagesDigest(messages: readonly RequestMessage[]): string {
  return createHash('sha256').update(stableJson(
    messages.filter(isAmbientStepContext).map(message => message.content),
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
  const ambient = ambientStepContextKind(message)
  if (ambient !== undefined && ambient !== 'compact-checkpoint') {
    return stableJson({ role: 'user', ambient })
  }
  // При `compaction/prune` хост DSH укорачивает `content` старых больших `tool/result`,
  // сохраняя их `id`, `toolCallId` и `isError`; это не должно сбрасывать живую ACP-сессию.
  if (message.role === 'tool' && messageId(message) !== '') {
    return stableJson({ id: messageId(message), value: toolEnvelopeValue(message) })
  }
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
  const latestUser = result.findLastIndex((message) => isTurnTriggerUserMessage(message))
  if (latestUser >= 0 && latestUser < result.length - 1) result.push(...result.splice(latestUser, 1))
  return result
}

/* ── 工具续轮完整性状态 ────────────────────────────────────────────── */

interface HistoryEntry {
  id: string
  role: RequestMessage['role']
  value: string
  ambientKind?: string
  toolEnvelope?: string
}

export type ParkedContinuationMatch =
  | {
      ok: true
      toolResults: Array<Extract<RequestMessage, { role: 'tool' }>>
      followupMessages: RequestMessage[]
    }
  | { ok: false }

export class ContinuationState {
  readonly #routeSystem: string
  readonly #history: HistoryEntry[]
  readonly #knownIds: Set<string>
  readonly #emitted: ContentBlock[] = []

  constructor(options: AcpRequest) {
    // Якорим продолжение только на provider + system: смена reasoningEffort или model в UI
    // во время выполнения инструмента не должна обрывать активный ACP prompt.
    // Новые параметры применятся на следующем новом ходе через session/set_config_option.
    this.#routeSystem = routeSystemFingerprint(options)
    this.#history = options.messages.map((message) => {
      const ambient = ambientStepContextKind(message)
      return {
        id: messageId(message),
        role: message.role,
        value: stableJson(messageValue(message)),
        ...(ambient !== undefined && ambient !== 'compact-checkpoint' ? { ambientKind: ambient } : {}),
        ...(message.role === 'tool' ? { toolEnvelope: stableJson(toolEnvelopeValue(message)) } : {}),
      }
    })
    this.#knownIds = new Set(this.#history.map((entry) => entry.id))
  }

  get routeSystem(): string {
    return this.#routeSystem
  }

  emitted(block: ContentBlock): void {
    this.#emitted.push(structuredClone(block))
  }

  isHostContext(message: RequestMessage): boolean {
    if (message.role === 'system') return !this.#knownIds.has(messageId(message))
    if (message.role !== 'user') return false
    const kind = messageSourceKind(message)
    if (kind === undefined || kind === 'user' || kind === 'user-approval' || kind === 'goal') return false
    return !this.#knownIds.has(messageId(message))
  }

  trimTrailingHostContext(messages: readonly RequestMessage[]): readonly RequestMessage[] {
    let end = messages.length
    while (end > 0 && this.isHostContext(messages[end - 1]!)) end -= 1
    return end === messages.length ? messages : messages.slice(0, end)
  }

  #matchesPrefix(prefix: readonly RequestMessage[]): boolean {
    if (prefix.length >= this.#history.length) {
      let prefixOk = true
      for (const [index, entry] of this.#history.entries()) {
        const message = prefix[index]
        if (message === undefined) { prefixOk = false; break }
        // Обновление системных сообщений и фоновых контекстных снимков хостом на месте не должно рвать продолжение.
        if (entry.role === 'system' && message.role === 'system') continue
        if (entry.ambientKind !== undefined && entry.ambientKind === ambientStepContextKind(message)) continue
        if (messageId(message) !== entry.id) { prefixOk = false; break }
        // При compaction/prune хост DSH укорачивает content старых больших tool/result между шагами одного хода,
        // сохраняя их id, toolCallId и isError.
        if (
          entry.role === 'tool'
          && message.role === 'tool'
          && entry.id !== ''
          && entry.toolEnvelope === stableJson(toolEnvelopeValue(message))
        ) {
          continue
        }
        if (stableJson(messageValue(message)) !== entry.value) { prefixOk = false; break }
      }
      if (prefixOk) {
        const appended = prefix.slice(this.#history.length).filter((message) => !this.isHostContext(message))
        if (!appended.some((message) => message.role !== 'assistant')) {
          if (stableJson(appended.flatMap((message) => [...message.content])) === stableJson(this.#emitted)) {
            return true
          }
        }
      }
    }

    // Если прямо между шагами активного хода сработало полное авто-сжатие DSH (новый compact-checkpoint),
    // префикс стал короче #history, но в его хвосте остаётся только что сгенерированный assistant-блок этого хода.
    const hasFreshCheckpoint = prefix.some(
      (message) =>
        messageSourceKind(message) === 'compact-checkpoint'
        && (messageId(message) === '' || !this.#knownIds.has(messageId(message))),
    )
    if (!hasFreshCheckpoint || this.#emitted.length === 0) return false
    const tailAssistants: RequestMessage[] = []
    for (let index = prefix.length - 1; index >= 0; index -= 1) {
      const message = prefix[index]!
      if (message.role === 'assistant') {
        tailAssistants.unshift(message)
        continue
      }
      if (this.isHostContext(message) || isAmbientStepContext(message)) continue
      break
    }
    return tailAssistants.length > 0
      && stableJson(tailAssistants.flatMap((message) => [...message.content])) === stableJson(this.#emitted)
  }

  accepts(options: AcpRequest, resultCount: number): boolean {
    if (resultCount < 0) return false
    if (routeSystemFingerprint(options) !== this.#routeSystem) return false
    const current = this.trimTrailingHostContext(options.messages)
    const prefix = resultCount === 0 ? current : current.slice(0, -resultCount)
    return this.#matchesPrefix(prefix)
  }

  matchParkedContinuation(
    options: AcpRequest,
    parkedCallIds: ReadonlySet<string>,
  ): ParkedContinuationMatch {
    if (parkedCallIds.size === 0) return { ok: false }
    if (routeSystemFingerprint(options) !== this.#routeSystem) return { ok: false }
    let lastAssistantIndex = -1
    for (let index = options.messages.length - 1; index >= 0; index -= 1) {
      if (options.messages[index]?.role === 'assistant') {
        lastAssistantIndex = index
        break
      }
    }
    if (lastAssistantIndex < 0) return { ok: false }
    const afterAssistant = options.messages.slice(lastAssistantIndex + 1)
    const toolResults: Array<Extract<RequestMessage, { role: 'tool' }>> = []
    const remaining = new Set(parkedCallIds)
    const followupMessages: RequestMessage[] = []
    for (const message of afterAssistant) {
      if (message.role === 'tool') {
        if (!remaining.delete(message.toolCallId)) return { ok: false }
        toolResults.push(message)
      } else if (
        isTurnTriggerUserMessage(message)
        && (messageId(message) === '' || !this.#knownIds.has(messageId(message)))
      ) {
        followupMessages.push(message)
      }
    }
    if (remaining.size !== 0 || toolResults.length !== parkedCallIds.size) return { ok: false }
    if (!this.#matchesPrefix(options.messages.slice(0, lastAssistantIndex + 1))) return { ok: false }
    return { ok: true, toolResults, followupMessages }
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
export function rotateContinuation(host: ContinuationHost, options: AcpRequest): ContinuationState {
  const next = new ContinuationState(options)
  host.continuation = next
  return next
}
