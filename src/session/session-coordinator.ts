/**
 * 单一权威的 ACP 会话协调器：统一内存句柄与持久化映射的复用/恢复决策。
 *
 * 彻底消除旧版 `#findReusableSession` 与 `#resumeSession` 两份平行且微妙分叉的校验逻辑，
 * 所有决策走同一个纯函数 `evaluateRecordContinuity`，结果显式分为四种：
 * - `reuse`：当前内存连接、账号与桥作用域均有效，直接增量发送（模型或思考档位变化时先原位 `session/set_config_option`，免重放）；
 * - `resume`：历史合法，走 `session/resume` 接回原 ACP 会话并同步当前模型/档位（免重放）；
 * - `reset-fresh`：账号切换 / 无工具切有工具 / 前缀压缩 / 跨 provider 切回 / 异常中断 / 指纹升级 / 上轮失效会话清理后重试，
 *   丢弃旧映射并明确重开新会话（保留历史）；
 * - `unrecoverable`：系统提示变化、历史不合法或映射缺失，直接报 `AGY_SESSION_UNRECOVERABLE`。
 */
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { ContentBlock, GenerateOptions as LlmGenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

type GenerateOptions = LlmGenerateOptions<string>

import { isValidAccountId } from '../accounts/store.js'
import type { AgentLink } from '../protocol/agent-link.js'
import { canForkLegacyForCompaction, DEVOS_LEGACY_VERSION, legacyPrefixMatches } from './legacy-continuity.js'
import { findModelSelector } from './model-router.js'
import { SESSION_DELETE_REASON } from './session-map-journal.js'
import {
  coreMessages,
  corePrefixHash,
  coreSkeletonPrefixHash,
  developerMessageDigests,
  hasCompactionCheckpoint,
  hasForeignSwitchbackAfterOutput,
  hasMatchingLateToolResults,
  hasMatchingTailOutputWithNewInput,
  incrementalMessages,
  isVerifiedSentPrefix,
  looksLikeInterruptedTurn,
  outputHash,
  outputMatches,
  pendingHumanInput,
  pendingTurnDriverInput,
  prefixHash,
  prefixMatches,
  ROUTE_FINGERPRINT_VERSION,
  resolveAlignedPrefixOffset,
  reusableSessionKey,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
  systemMessagesDigest,
  toolsDigest,
  turnAnchorKey,
} from './session-reuse.js'
import type { SessionMapEntry, SessionStore } from './session-store.js'
import { hasPriorConversation, lastAssistantFromOtherProvider } from './transcript.js'

export interface LiveSession {
  key: string
  sessionId: string
  link: AgentLink
  cwd: string
  sentCount: number
  sentHash: string
  coreSentCount?: number
  coreSentHash?: string
  coreSkeletonHash?: string
  sentDeveloperDigests?: readonly string[]
  /** 仅内存态：上一步发送给 ACP 的消息引用快照（用于精确识别工具结果裁剪、图片 offload 与真前缀压缩截断）。 */
  sentMessages?: readonly RequestMessage[]
  outputHash?: string
  route: string
  routeBase?: string
  routeSystem?: string
  routeVersion: number
  accountId?: string
  accountRevision?: number
  usesTools: boolean
  toolsDigest?: string
  systemDigest?: string
  systemViaMeta: boolean
  cancelled?: boolean
  /** 仅内存态：当前 ACP 会话最近一次观测到的 `configOptions`（供复用轮原位切换模型/思考档位）。 */
  configOptions?: readonly SessionConfigOption[]
  /** 仅内存态：上游模型目录短暂收缩或报错后置位，下次复用前强制重发 `session/set_config_option` 防止静默漂移。 */
  configDirty?: boolean
  /** 仅内存态：该 ACP 会话连续以 error 结束的次数，达到阈值后放弃复用。 */
  consecutiveErrors?: number
  /** 历史前缀和回复的联合指纹 → ACP messageId。 */
  turnMessageIds?: Record<string, string>
}

export type SessionDecision =
  | { kind: 'reuse'; live: LiveSession; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | { kind: 'resume'; entry: SessionMapEntry; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | {
      kind: 'fork'
      parentKey: string
      parentEntry: EvaluatedRecord
      needsConfigUpdate: boolean
      deltaStartIndex?: number
    }
  | { kind: 'reset-fresh'; reason: string }
  | { kind: 'unrecoverable'; reason: string }

export type TurnDeliveryOutcome = 'delivered' | 'cancelled' | 'failed'

export interface EvaluatedRecord {
  sessionId: string
  cwd: string
  sentCount: number
  sentHash: string
  coreSentCount?: number
  coreSentHash?: string
  coreSkeletonHash?: string
  sentDeveloperDigests?: readonly string[]
  sentMessages?: readonly RequestMessage[]
  outputHash?: string
  route: string
  routeBase?: string
  routeSystem?: string
  routeVersion: number
  accountId?: string
  updatedAt?: number
  turnMessageIds?: Record<string, string>
  cancelled?: boolean
  inFlight?: boolean
  resetPending?: boolean
}

const MAX_TURN_MESSAGE_IDS = 64

type IsNewUserTurn = (sessionId: string, messageId: string, since: number) => boolean
type VerifyInput = (messageId: string, since: number) => boolean

/** Все отпечатки одного курсора вычисляются по одной и той же истории, в том числе перед prompt. */
function historyCursor(messages: readonly RequestMessage[]) {
  return {
    sentCount: messages.length,
    sentHash: prefixHash(messages),
    coreSentCount: coreMessages(messages).length,
    coreSentHash: corePrefixHash(messages),
    coreSkeletonHash: coreSkeletonPrefixHash(messages),
    sentDeveloperDigests: developerMessageDigests(messages),
  }
}

/** Подтверждение из журнала DSH обязательно после сжатия. Без журнала допустимо только строгое добавление к известному префиксу. */
function hasNewHumanInput(options: GenerateOptions, record?: EvaluatedRecord, verify?: VerifyInput): boolean {
  if (options.purpose !== undefined) return false
  const input = pendingHumanInput(options.messages)
  if (!input) return false
  if (!record) return verify?.(input.id, 0) === true

  const matches =
    record.routeVersion === DEVOS_LEGACY_VERSION
      ? legacyPrefixMatches(options.messages, record)
      : record.sentCount > 0 && prefixMatches(options.messages, record.sentCount, record.sentHash)
  if (matches && input.index < record.sentCount) return false
  if (verify) {
    const since = record.updatedAt
    return since !== undefined && Number.isSafeInteger(since) && since > 0 && verify(input.id, since) === true
  }
  // В upstream v3 при повторном использовании сохранялся курсор прошлого хода, а не текущего запроса.
  const reliable = record.routeVersion === ROUTE_FINGERPRINT_VERSION || record.routeVersion === DEVOS_LEGACY_VERSION
  return (
    matches &&
    (reliable || (!record.inFlight && record.routeVersion === 3)) &&
    !hasCompactionCheckpoint(options.messages)
  )
}

/** Не снимает маркер до успешной записи следующего запроса, даже если создание новой сессии оборвётся. */
function protectedDecision(
  record: EvaluatedRecord,
  options: GenerateOptions,
  verify?: VerifyInput,
): Extract<SessionDecision, { kind: 'reset-fresh' | 'unrecoverable' }> | undefined {
  if (!record.inFlight && record.routeVersion === ROUTE_FINGERPRINT_VERSION) return undefined
  if (!hasNewHumanInput(options, record, verify)) {
    return {
      kind: 'unrecoverable',
      reason: 'Нет подтверждения нового запроса. Проверьте результат предыдущего действия и отправьте новое сообщение.',
    }
  }
  return { kind: 'reset-fresh', reason: 'Для нового запроса создаём сессию ACP с историей DSH.' }
}

function recordTurnMessageId(
  existing: Record<string, string> | undefined,
  hash: string,
  acpMessageId: string,
): Record<string, string> {
  const next: Record<string, string> = { ...(existing ?? {}) }
  delete next[hash]
  next[hash] = acpMessageId
  const keys = Object.keys(next)
  while (keys.length > MAX_TURN_MESSAGE_IDS) {
    const oldest = keys.shift()
    if (oldest !== undefined) delete next[oldest]
  }
  return next
}

/**
 * 内存与磁盘共用的纯校验函数。
 */
export function evaluateRecordContinuity(
  record: EvaluatedRecord,
  options: GenerateOptions,
  cwd: string,
  currentAccountId?: string,
):
  | { ok: true; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | { ok: false; kind: 'reset-fresh' | 'unrecoverable'; reason: string } {
  const protectedResult = protectedDecision(record, options)
  if (protectedResult) return { ok: false, ...protectedResult }
  if (record.resetPending) {
    return {
      ok: false,
      kind: 'reset-fresh',
      reason: '会话已标记待重建（上一轮重建未完成或远端会话已失效），按新会话继续（历史保留）',
    }
  }
  if (record.cwd !== cwd) {
    return { ok: false, kind: 'reset-fresh', reason: '会话工作目录已变化，按新会话继续（历史保留）' }
  }
  if (currentAccountId !== undefined && record.accountId !== undefined && record.accountId !== currentAccountId) {
    return { ok: false, kind: 'reset-fresh', reason: '当前账号已切换，按新会话继续（历史保留）' }
  }
  let needsConfigUpdate = false
  if (record.route !== routeFingerprint(options)) {
    // 模型与思考档位均是 ACP 运行时可调的 `config_option`（真机实测：live 复用与跨进程 resume
    // 均支持原位 `session/set_config_option` 热切模型与思考档位并保留上下文）。
    // 只要 provider 与 system 保持一致（routeBase 或 routeSystem 匹配），就原位切换而非冷重放，
    // 彻底避免长会话重放撞上 agy 单次 USER_INPUT ~180KB 截断上限。
    const sameBase = record.routeBase !== undefined && record.routeBase === routeBaseFingerprint(options)
    const sameSystem = record.routeSystem !== undefined && record.routeSystem === routeSystemFingerprint(options)
    if (!sameBase && !sameSystem) {
      return { ok: false, kind: 'unrecoverable', reason: '模型、思考档位或系统提示已变化' }
    }
    needsConfigUpdate = true
  }

  let deltaStartIndex: number | undefined
  let adjustedByPrefixAlignment = false
  const aligned = resolveAlignedPrefixOffset(options.messages, record)
  if (aligned !== undefined && aligned.offset < options.messages.length) {
    deltaStartIndex = aligned.offset
    adjustedByPrefixAlignment = aligned.adjusted
  }

  if (deltaStartIndex === undefined) {
    // Уже принятая контрольная точка сама по себе не является новым запросом.
    if (aligned?.offset === options.messages.length) {
      return { ok: false, kind: 'unrecoverable', reason: 'Нет новых сообщений после уже переданной истории.' }
    }
    // 上下文压缩（/compact）会把消息条数大幅缩减并插入 compact-checkpoint；
    // 必须在长度检查阶段识别，否则会被误判为「没有严格追加的新输入」而判死对话。
    if (hasCompactionCheckpoint(options.messages)) {
      return { ok: false, kind: 'reset-fresh', reason: '会话已触发上下文压缩，按新会话开始' }
    }
    if (options.messages.length <= record.sentCount) {
      const exactSamePrefix =
        options.messages.length === record.sentCount &&
        prefixMatches(options.messages, record.sentCount, record.sentHash)
      if (!exactSamePrefix && hasMatchingTailOutputWithNewInput(options.messages, record.outputHash)) {
        return { ok: false, kind: 'reset-fresh', reason: '历史注入消息已缩减或改写，按新会话继续（历史保留）' }
      }
      if (!exactSamePrefix && hasForeignSwitchbackAfterOutput(options.messages, record.outputHash, options.provider)) {
        return { ok: false, kind: 'reset-fresh', reason: '最近一条回复来自其它 provider，按新会话继续（历史保留）' }
      }
      return { ok: false, kind: 'unrecoverable', reason: '没有严格追加的新输入' }
    }
    return { ok: false, kind: 'reset-fresh', reason: '历史前缀已变化（如触发上下文压缩），按新会话开始' }
  }

  const fresh = options.messages.slice(deltaStartIndex)
  if (lastAssistantFromOtherProvider(fresh, options.provider)) {
    // 跨 provider 切回（如 Gemini → DeepSeek 执行若干轮/工具调用 → 切回 Gemini）：
    // 旧 ACP 会话从未见过外部 provider 的回复与工具交互，且即使上次被取消也不能复用旧句柄，
    // 必须丢弃旧映射并保留完整历史冷重放，而不是拿外部工具结果去核对旧 outputHash 误判死。
    return { ok: false, kind: 'reset-fresh', reason: '最近一条回复来自其它 provider，按新会话继续（历史保留）' }
  }
  if (record.cancelled !== true && fresh.some((message) => message.role === 'tool')) {
    // 已结束的 prompt 无法再通过 MCP 续轮。先严格锚定本次已交付输出，
    // 不允许不匹配的结果落入下方「疑似异常中断」的宽松恢复分支。
    if (hasMatchingLateToolResults(fresh, record.outputHash)) {
      return { ok: false, kind: 'reset-fresh', reason: '已交付工具调用的迟到结果完整匹配，按新会话继续（历史保留）' }
    }
    return { ok: false, kind: 'unrecoverable', reason: '新增工具结果未与上一轮已交付输出中的调用一一匹配' }
  }
  if (hasCompactionCheckpoint(fresh)) {
    return {
      ok: false,
      kind: 'reset-fresh',
      reason: 'Поступила новая контрольная точка DSH. Переносим сжатую историю.',
    }
  }
  if (record.cancelled !== true && !outputMatches(fresh, record.outputHash)) {
    if (looksLikeInterruptedTurn(fresh, record.outputHash)) {
      return {
        ok: false,
        kind: 'reset-fresh',
        reason: `上一轮疑似异常中断（映射停在 sent=${record.sentCount}），按新会话开始`,
      }
    }
    return { ok: false, kind: 'unrecoverable', reason: '上一轮输出已变化或来自其他会话' }
  }
  if (
    incrementalMessages(options.messages, deltaStartIndex, { skipToolResults: record.cancelled === true }).length === 0
  ) {
    return { ok: false, kind: 'unrecoverable', reason: '没有可发送的增量消息' }
  }
  return adjustedByPrefixAlignment ? { ok: true, needsConfigUpdate, deltaStartIndex } : { ok: true, needsConfigUpdate }
}

export interface CompactionForkSource {
  readonly sessionId: string
  readonly needsConfigUpdate: boolean
  /** 当压缩范围保留近期尾巴且命中历史回合 `ACP messageId` 时，透传给 `_meta.jetbrains.air.fork` 精确截断分叉。 */
  readonly forkMessageId?: string
  /** 被压缩区间是否严格短于源会话已发送历史（宿主保留了近期尾巴），用于精确决定是否附带 `<dsh-compaction-scope>`。 */
  readonly truncatedPrefix?: boolean
  /** 步间 `context-overflow`（`retainTokens=0`）包含已执行但尚未交付给 ACP 的工具结果时，随分叉增量一并补发。 */
  readonly extraUndeliveredMessages?: readonly RequestMessage[]
}

function lookupTrailingTurnMessageId(
  shadowedPrefix: readonly RequestMessage[],
  knownIds: Record<string, string> | undefined,
): { readonly hasTrailingAssistant: boolean; readonly forkMessageId?: string } {
  const trailingAssistants: RequestMessage[] = []
  let start = shadowedPrefix.length
  for (let i = shadowedPrefix.length - 1; i >= 0; i -= 1) {
    const candidate = shadowedPrefix[i]
    if (!candidate || candidate.role === 'system') continue
    if (candidate.role === 'assistant') {
      start = i
      trailingAssistants.unshift(candidate)
      continue
    }
    break
  }
  if (trailingAssistants.length === 0) return { hasTrailingAssistant: false }
  const trailingHash = outputHash(trailingAssistants.flatMap((m) => [...m.content]))
  const key = turnAnchorKey(prefixHash(shadowedPrefix, start), trailingHash)
  return {
    hasTrailingAssistant: true,
    ...(knownIds?.[key] ? { forkMessageId: knownIds[key] } : {}),
  }
}

/**
 * 纯校验函数：判断指定源会话记录是否可安全用于 `purpose === 'compaction'` 的临时 `session/fork`。
 * 只做只读安全性校验，绝不改动或删除源会话映射；任一条件不满足均由调用方平滑回退冷重放。
 */
export function evaluateCompactionForkSource(
  record: EvaluatedRecord,
  options: GenerateOptions,
  cwd: string,
  currentAccountId?: string,
): { ok: true; source: CompactionForkSource } | { ok: false; reason: string } {
  if (record.resetPending === true) {
    return { ok: false, reason: '源会话已标记待重建，跳过压缩分叉' }
  }
  if (record.inFlight === true) {
    return { ok: false, reason: '源会话仍在途，跳过压缩分叉' }
  }
  if (record.cancelled === true) {
    return { ok: false, reason: '源会话上一轮已取消，跳过压缩分叉' }
  }
  const legacy = record.routeVersion === DEVOS_LEGACY_VERSION
  if (legacy) {
    if (!canForkLegacyForCompaction(record, options, currentAccountId)) {
      return { ok: false, reason: 'Не подтверждена принадлежность прежней сессии DevOS для сжатия.' }
    }
  } else {
    if (record.cwd !== cwd) {
      return { ok: false, reason: '源会话工作目录已变化' }
    }
    if (record.routeVersion !== ROUTE_FINGERPRINT_VERSION) {
      return { ok: false, reason: '源会话路由指纹版本不匹配' }
    }
    if (currentAccountId !== undefined && record.accountId !== undefined && record.accountId !== currentAccountId) {
      return { ok: false, reason: '当前账号已切换' }
    }
  }
  let needsConfigUpdate = false
  if (record.route !== routeFingerprint(options)) {
    const sameBase = record.routeBase !== undefined && record.routeBase === routeBaseFingerprint(options)
    const sameSystem = record.routeSystem !== undefined && record.routeSystem === routeSystemFingerprint(options)
    if (!sameBase && !sameSystem) {
      return { ok: false, reason: '源会话 provider 或系统提示已变化' }
    }
    needsConfigUpdate = true
  }
  if (legacy) return { ok: true, source: { sessionId: record.sessionId, needsConfigUpdate } }
  if (record.sentCount <= 0 || options.messages.length < 2) {
    return { ok: false, reason: '压缩消息不足，直接走冷重放' }
  }
  const trailing = options.messages[options.messages.length - 1]
  if (trailing?.role !== 'user') {
    return { ok: false, reason: '压缩请求末尾缺少用户指令消息' }
  }
  const shadowedPrefix = options.messages.slice(0, -1)
  if (lastAssistantFromOtherProvider(shadowedPrefix, options.provider)) {
    return { ok: false, reason: '压缩前缀包含其它 provider 的最新回复' }
  }
  let forkMessageId: string | undefined
  let truncatedPrefix = false
  let extraUndeliveredMessages: readonly RequestMessage[] | undefined

  const aligned = resolveAlignedPrefixOffset(shadowedPrefix, record)
  if (aligned !== undefined) {
    const extra = shadowedPrefix.slice(aligned.offset)
    if (extra.length > 0) {
      const onlyMatchingReply =
        extra.every((m) => m.role === 'assistant') &&
        (record.outputHash === undefined || outputMatches(extra, record.outputHash))
      if (!onlyMatchingReply) {
        if (hasMatchingLateToolResults(extra, record.outputHash)) {
          extraUndeliveredMessages = extra.filter((m) => m.role !== 'assistant')
        } else {
          return { ok: false, reason: '压缩前缀包含源会话未见过的增量消息' }
        }
      }
    } else if (record.outputHash !== undefined && record.outputHash !== outputHash([])) {
      // 源会话已经产出过最新一轮/步的 assistant 输出，但本次压缩范围排除了它（将其保留在尾部）。
      truncatedPrefix = true
    }
  } else if (record.sentMessages !== undefined) {
    // 内存会话持有完整已发送前缀：精确校验保留近期尾巴时的真前缀（含截断点落在多步工具回合中间 tool/result 的常见场景）
    if (!isVerifiedSentPrefix(shadowedPrefix, record.sentMessages)) {
      return { ok: false, reason: '压缩前缀与源会话历史不连续' }
    }
    truncatedPrefix = true
  } else {
    if (shadowedPrefix.length >= record.sentCount) {
      return { ok: false, reason: '压缩前缀与源会话历史不连续' }
    }
    truncatedPrefix = true
  }
  if (truncatedPrefix) {
    const lookup = lookupTrailingTurnMessageId(shadowedPrefix, record.turnMessageIds)
    forkMessageId = lookup.forkMessageId
    // 只有内存中验证过的非助手边界（如工具结果）可用范围提示。旧键或被淘汰的键不能证明轮次。
    if (!forkMessageId && (lookup.hasTrailingAssistant || !record.sentMessages)) {
      if (hasCompactionCheckpoint(shadowedPrefix)) {
        return { ok: false, reason: '压缩前缀包含既有压缩检查点且未命中源会话锚点，跳过分叉' }
      }
      return { ok: false, reason: '压缩截断前缀未命中源会话历史回合锚点，跳过分叉' }
    }
  }
  return {
    ok: true,
    source: {
      sessionId: record.sessionId,
      needsConfigUpdate,
      ...(forkMessageId === undefined ? {} : { forkMessageId }),
      ...(truncatedPrefix ? { truncatedPrefix: true } : {}),
      ...(extraUndeliveredMessages && extraUndeliveredMessages.length > 0 ? { extraUndeliveredMessages } : {}),
    },
  }
}

export class SessionCoordinator {
  readonly #live = new Map<string, LiveSession>()
  /** 记录刚因首轮上游错误或连续失败主动清理掉失效 ACP 会话的键，允许下一次明确以全新会话重试。 */
  readonly #recoverableFreshResets = new Set<string>()
  /** 记录已完成一次压缩、等待下一轮聊天 `reset-fresh` 重建 ACP 会话的键，防止背靠背二次压缩误分叉过期源会话。 */
  readonly #compactionPendingReset = new Set<string>()
  readonly #cwd: string
  readonly #isNewUserTurn?: IsNewUserTurn
  readonly #isActiveTurnDriver?: IsNewUserTurn
  #store: SessionStore | undefined

  constructor(cwd: string, store?: SessionStore, isNewUserTurn?: IsNewUserTurn, isActiveTurnDriver?: IsNewUserTurn) {
    this.#cwd = cwd
    this.#store = store
    this.#isNewUserTurn = isNewUserTurn
    this.#isActiveTurnDriver = isActiveTurnDriver ?? isNewUserTurn
  }

  getLive(key: string): LiveSession | undefined {
    return this.#live.get(key)
  }

  /** Только после await decide(): карта уже прочитана, а новая сессия ещё не заменила прежнюю привязку. */
  canRestoreHistory(key: string, options: GenerateOptions, accountId: string): boolean {
    const { sessionId, messages, provider } = options
    const verify = this.#isNewUserTurn
    if (!this.#store || !verify || !sessionId?.trim() || key !== reusableSessionKey(options)) return false
    if (!isValidAccountId(accountId)) return false
    const live = this.#live.get(key)
    if (live && (live.routeVersion !== ROUTE_FINGERPRINT_VERSION || live.accountId !== accountId)) return false

    const entry = this.#store.peek(key)
    const legacy = entry?.routeVersion === DEVOS_LEGACY_VERSION
    const reset = !legacy && entry?.resetPending === true && !entry.inFlight
    if (entry) {
      if (reset) {
        if (
          entry.routeVersion !== 3 &&
          entry.routeVersion !== DEVOS_LEGACY_VERSION &&
          entry.routeVersion !== ROUTE_FINGERPRINT_VERSION
        ) {
          return false
        }
        const baseAccount = entry.accountId?.endsWith('::cli')
          ? entry.accountId.slice(0, -'::cli'.length)
          : entry.accountId
        if (!baseAccount || !isValidAccountId(baseAccount)) return false
      } else {
        if (!legacy && entry.routeVersion !== ROUTE_FINGERPRINT_VERSION) return false
        if (entry.accountId !== (legacy ? `${accountId}::cli` : accountId)) return false
      }
      if (!hasPriorConversation(messages) && !hasCompactionCheckpoint(messages)) {
        // После обрыва до первого ответа в префиксе могут остаться одни сообщения человека.
        const matches = legacy
          ? legacyPrefixMatches(messages, entry)
          : prefixMatches(messages, entry.sentCount, entry.sentHash)
        if (!matches || !messages.slice(0, entry.sentCount).some((m) => m.role === 'user' && m.source?.kind === 'user'))
          return false
      }
    } else if (
      !provider?.trim() ||
      !messages.some((message) => message.role === 'assistant' && message.source?.provider === provider)
    ) {
      return false
    }

    // В v5 decide мог записать resetPending уже после начала хода. Для inFlight и v4 границу не ослабляем.
    return hasNewHumanInput(options, entry, (messageId, since) => verify(sessionId, messageId, reset ? 0 : since))
  }

  // После записи inFlight временная метка карты уже относится к новому ходу. Сверяем ID с живым журналом DSH.
  isCurrentInput(sessionId: string | undefined, messageId: string | undefined): boolean {
    return !!sessionId && !!messageId && this.#isNewUserTurn?.(sessionId, messageId, 0) === true
  }

  findBySessionId(sessionId: string): LiveSession | undefined {
    for (const item of this.#live.values()) {
      if (item.sessionId === sessionId) return item
    }
    return undefined
  }

  /** 判断指定共享链路上是否存在其它未失效的内存活会话（含处于两轮间隙的空闲对话）。 */
  hasOtherLiveSessionsOnLink(link: AgentLink, excludeSessionId: string): boolean {
    for (const item of this.#live.values()) {
      if (item.link === link && item.sessionId !== excludeSessionId) return true
    }
    return false
  }

  /**
   * 为 `purpose === 'compaction'` 只读解析可安全分叉的源 ACP 会话。
   * 无论命中与否，绝不修改或删除源会话的内存句柄与磁盘映射。
   */
  async resolveCompactionForkSource(input: {
    sourceKey: string
    options: GenerateOptions
    cwd?: string
    resumeEnabled: boolean
    currentAccountId?: string
    currentAccountRevision?: number
  }): Promise<{ ok: true; source: CompactionForkSource } | { ok: false; reason: string }> {
    const { sourceKey, options, cwd, resumeEnabled, currentAccountId, currentAccountRevision } = input
    const effectiveCwd = cwd ?? this.#cwd
    if (this.#compactionPendingReset.has(sourceKey)) {
      return { ok: false, reason: '源会话已压缩待下一轮重建，跳过再次分叉' }
    }
    const live = this.#live.get(sourceKey)
    if (live) {
      if (
        currentAccountId !== undefined &&
        live.accountId === currentAccountId &&
        currentAccountRevision !== undefined &&
        live.accountRevision !== undefined &&
        live.accountRevision !== currentAccountRevision
      ) {
        return { ok: false, reason: '当前账号已重新登录' }
      }
      return evaluateCompactionForkSource(live, options, effectiveCwd, currentAccountId)
    }
    if (!resumeEnabled) {
      return { ok: false, reason: 'resumeSessions 未开启且无内存源会话' }
    }
    const entry = await this.#store?.get(sourceKey)
    if (!entry) {
      return { ok: false, reason: '没有可分叉的源会话映射' }
    }
    if (
      entry.routeVersion === DEVOS_LEGACY_VERSION &&
      (!options.sessionId || sourceKey !== `${options.sessionId}::chat`)
    ) {
      return { ok: false, reason: 'Привязка прежней сессии не соответствует чату DSH.' }
    }
    return evaluateCompactionForkSource(entry, options, effectiveCwd, currentAccountId)
  }

  /** 标记源会话已完成一次压缩摘要，在下一轮主会话新建/恢复前不再复用旧源会话分叉。 */
  markCompactionPendingReset(sourceKey: string): void {
    this.#compactionPendingReset.add(sourceKey)
  }

  /** 允许下一次对该键的请求走干净 `reset-fresh`（例如 `openNew()` 或 `buildFullPrompt()` 瞬态失败后保留重试令牌）。 */
  markAllowFreshRetry(key: string): void {
    this.#recoverableFreshResets.add(key)
  }

  /**
   * 丢弃内存句柄并将磁盘映射标记为 `resetPending: true`（不删除条目），
   * 避免 `openNew()` 瞬态失败或 `-32002` 后发生进程重启 / 插件重载导致永久锁死（Issue #23）。
   */
  markResetPending(
    key: string,
    options?: {
      live?: LiveSession
      entry?: SessionMapEntry
      allowFreshRetry?: boolean
      /** Только подтверждённый отказ до вывода и инструментов может снять защиту прерванного хода. */
      confirmedQuotaRefusal?: boolean
    },
  ): void {
    const live = options?.live ?? this.#live.get(key)
    const stored = this.#store?.peek(key)
    if (options?.confirmedQuotaRefusal && live && stored && live.sessionId !== stored.sessionId) return
    this.#live.delete(key)
    this.#compactionPendingReset.delete(key)
    if (options?.allowFreshRetry === true) this.#recoverableFreshResets.add(key)
    else this.#recoverableFreshResets.delete(key)
    if (!this.#store) return
    const existing = stored?.inFlight ? stored : (options?.entry ?? stored)
    const base = existing ?? (live ? this.snapshotEntry(live) : undefined)
    if (!base || (base.inFlight && options?.confirmedQuotaRefusal !== true)) return
    const { inFlight: _inFlight, ...entry } = base
    this.#store.set(key, {
      ...entry,
      resetPending: true,
      updatedAt: Math.max(Date.now(), base.updatedAt),
    })
  }

  /** 等待队列中的持久化写入落盘（供关键状态转换确保跨崩溃/重启不丢失）。 */
  async flushStore(): Promise<void> {
    await this.#store?.flush()
  }

  /**
   * 决定本轮聊天对指定 `key` 应走哪条路径。
   */
  async decide(input: {
    key: string
    options: GenerateOptions
    cwd?: string
    hasPriorHistory: boolean
    isSeededSession?: boolean
    /** 分叉/种子会话的父会话键（`<parentSessionId>::chat`），用于尝试免冷重放 `session/fork`。 */
    parentKey?: string
    /** 最近一条 assistant 回复明确来自其它 provider（见 `lastAssistantFromOtherProvider`）。 */
    lastAssistantForeign?: boolean
    resumeEnabled: boolean
    hasValidBridgeScope: (key: string) => boolean
    /** 检查父会话是否处于在途回合或取消宽限期，防止 seeded `session/fork` 与活跃父会话竞态。 */
    isParentBusy?: (parentKey: string) => boolean
    currentAccountId?: string
    currentAccountRevision?: number
    log?: { info(msg: string): void }
  }): Promise<SessionDecision> {
    const {
      key,
      options,
      cwd,
      hasPriorHistory,
      isSeededSession = false,
      parentKey,
      lastAssistantForeign = false,
      resumeEnabled,
      hasValidBridgeScope,
      isParentBusy,
      currentAccountId,
      currentAccountRevision,
      log,
    } = input
    const effectiveCwd = cwd ?? this.#cwd
    // Маркер важнее памяти, смены аккаунта, признака первого хода и разрешения на повтор после сбоя.
    const entry = await this.#store?.get(key)
    const verify = this.#isNewUserTurn
      ? (messageId: string, since: number) => {
          const id = options.sessionId ?? key.slice(0, -'::chat'.length)
          return !!id && key === `${id}::chat` && this.#isNewUserTurn?.(id, messageId, since) === true
        }
      : undefined
    const hasConfirmedLiveTurn = (): boolean => {
      if (options.purpose !== undefined || !this.#isActiveTurnDriver) return false
      const id = options.sessionId ?? key.slice(0, -'::chat'.length)
      if (!id || key !== `${id}::chat`) return false
      const driver = pendingTurnDriverInput(options.messages)
      return !!driver && this.#isActiveTurnDriver(id, driver.id, 0) === true
    }
    const canRecoverStaleRecord = (record: EvaluatedRecord, reason: string): boolean => {
      if (record.inFlight === true) return false
      if (
        reason === 'Нет новых сообщений после уже переданной истории.' ||
        reason === '没有可发送的增量消息' ||
        (options.messages.length === record.sentCount &&
          prefixMatches(options.messages, record.sentCount, record.sentHash))
      ) {
        return false
      }
      return hasConfirmedLiveTurn()
    }
    const protectedResult = entry && protectedDecision(entry, options, verify)
    if (protectedResult) {
      if (protectedResult.kind === 'reset-fresh') this.drop(key, false)
      return protectedResult
    }
    const live = this.#live.get(key)

    // 1. 优先检查内存句柄
    if (live) {
      // 当前账号重新登录（同 accountId 但 revision 递增）：清掉旧句柄并新建会话以启用新凭据。
      if (
        currentAccountId !== undefined &&
        live.accountId === currentAccountId &&
        currentAccountRevision !== undefined &&
        live.accountRevision !== undefined &&
        live.accountRevision !== currentAccountRevision
      ) {
        this.markResetPending(key, { live })
        await this.#store?.flush()
        return { kind: 'reset-fresh', reason: '当前账号已重新登录，按新会话继续（历史保留）' }
      }
      const check = evaluateRecordContinuity(live, options, effectiveCwd, currentAccountId)
      if (!check.ok) {
        if (check.kind === 'unrecoverable' && canRecoverStaleRecord(live, check.reason)) {
          this.markResetPending(key, { live })
          await this.#store?.flush()
          return {
            kind: 'reset-fresh',
            reason: `Прежняя сессия ACP устарела (${check.reason}); пересоздаём с сохранением истории DSH.`,
          }
        }
        // 仅 reset-fresh 需放弃旧句柄并写盘标记待重建（保留占位而非删空，防止重启后锁死）；
        // unrecoverable 仅拒绝本次异常请求，绝不顺手清空原本有效的会话映射。
        if (check.kind === 'reset-fresh') {
          this.markResetPending(key, { live })
          await this.#store?.flush()
        }
        return { kind: check.kind, reason: check.reason }
      }
      // 第 1 轮未挂 MCP 桥，本轮首次带上工具：旧 ACP 会话上没有 dsh-tools server，必须重建挂载。
      const needsTools = (options.tools?.length ?? 0) > 0
      if (!live.usesTools && needsTools) {
        this.markResetPending(key, { live })
        await this.#store?.flush()
        return { kind: 'reset-fresh', reason: '当前会话首次启用工具，需新建 ACP 会话以挂载 MCP 桥' }
      }
      // 旧 ACP 会话仍挂着 dsh-tools MCP server，而本轮显式切换为无工具：
      // agy 不维持独立 GET SSE，无法在 prompt 前通知清空 tools/list，必须重建无 MCP 桥的会话彻底卸桥。
      if (live.usesTools && !needsTools) {
        this.markResetPending(key, { live })
        await this.#store?.flush()
        return { kind: 'reset-fresh', reason: '当前会话已停用工具，需新建无 MCP 桥的 ACP 会话' }
      }
      const linkAlive = !live.link.closed
      const bridgeValid = !live.usesTools || hasValidBridgeScope(key)
      if (linkAlive && bridgeValid) {
        const currentTools = toolsDigest(options.tools)
        if (live.toolsDigest !== undefined && live.toolsDigest !== currentTools) {
          log?.info(
            `antigravity-acp: 工具目录已变化（${live.toolsDigest.slice(0, 8)} → ${currentTools.slice(0, 8)}），` +
              '本轮仍复用原 ACP 会话；新工具从下一个新会话开始可用',
          )
        }
        const currentSystem = systemMessagesDigest(options.messages)
        if (live.systemDigest !== undefined && live.systemDigest !== currentSystem) {
          live.systemDigest = currentSystem
          log?.info('antigravity-acp: 系统提示消息已刷新，本轮仍复用原 ACP 会话；' + '新系统提示从下一个新会话开始生效')
        }
        if (check.deltaStartIndex !== undefined) {
          log?.info(
            `antigravity-acp: 检测到历史注入消息已退休（offset ${live.sentCount} → ${check.deltaStartIndex}），` +
              '已按主干原位对齐复用原 ACP 会话（免冷重放）',
          )
        }
        return {
          kind: 'reuse',
          live,
          needsConfigUpdate: check.needsConfigUpdate,
          ...(check.deltaStartIndex === undefined ? {} : { deltaStartIndex: check.deltaStartIndex }),
        }
      }
      // 链路已断或桥作用域失效：清内存句柄但保留磁盘映射，转入 resume 路径。
      this.#live.delete(key)
    }

    // 2. 没有历史的新对话直接开新会话
    if (!hasPriorHistory) {
      this.#recoverableFreshResets.delete(key)
      return { kind: 'reset-fresh', reason: '新对话首次请求' }
    }

    // 2.5 上一轮因新建会话首轮失败或连续上游失败主动丢弃了废 ACP 会话：允许干净重开，避免复用毒丸会话或误判不可恢复。
    if (this.#recoverableFreshResets.delete(key)) {
      return { kind: 'reset-fresh', reason: '上一轮失效的 ACP 会话已清理，按全新会话重试' }
    }

    // 3. 有历史：尝试从磁盘映射恢复（分叉会话无自身映射时优先尝试 `session/fork` 父会话）
    const tryForkFromParent = async (): Promise<SessionDecision | undefined> => {
      if (!isSeededSession || !parentKey || parentKey === key) return undefined
      if (isParentBusy?.(parentKey) || this.#store?.peek(parentKey)?.inFlight) return undefined
      const parentLive = this.#live.get(parentKey)
      if (
        parentLive &&
        currentAccountId !== undefined &&
        parentLive.accountId === currentAccountId &&
        currentAccountRevision !== undefined &&
        parentLive.accountRevision !== undefined &&
        parentLive.accountRevision !== currentAccountRevision
      ) {
        return undefined
      }
      const parentRecord: EvaluatedRecord | undefined = parentLive ?? (await this.#store?.get(parentKey))
      if (!parentRecord) return undefined
      const parentCheck = evaluateRecordContinuity(parentRecord, options, effectiveCwd, currentAccountId)
      if (!parentCheck.ok) return undefined
      return {
        kind: 'fork',
        parentKey,
        parentEntry: parentRecord,
        needsConfigUpdate: parentCheck.needsConfigUpdate,
        ...(parentCheck.deltaStartIndex === undefined ? {} : { deltaStartIndex: parentCheck.deltaStartIndex }),
      }
    }

    if (!entry && !isSeededSession && (hasNewHumanInput(options, undefined, verify) || hasConfirmedLiveTurn())) {
      return { kind: 'reset-fresh', reason: 'Привязка ACP отсутствует. Продолжаем новый запрос с историей DSH.' }
    }
    if (!resumeEnabled) {
      if (isSeededSession && !entry) {
        const forkDecision = await tryForkFromParent()
        if (forkDecision) return forkDecision
        return { kind: 'reset-fresh', reason: '分叉会话首次接入 ACP，按新会话开始（历史保留）' }
      }
      this.#store?.delete(key, SESSION_DELETE_REASON.resumeDisabled)
      return { kind: 'unrecoverable', reason: 'resumeSessions 未开启' }
    }
    if (!entry) {
      if (isSeededSession) {
        const forkDecision = await tryForkFromParent()
        if (forkDecision) return forkDecision
        return { kind: 'reset-fresh', reason: '分叉会话首次接入 ACP，按新会话开始（历史保留）' }
      }
      if (lastAssistantForeign) {
        // 切回场景：上一条回复明确来自其它 provider，ACP 侧不存在需要对齐的输出，冷重放安全。
        return { kind: 'reset-fresh', reason: '从其它 provider 切回且缺少会话映射，按新会话继续（历史保留）' }
      }
      return { kind: 'unrecoverable', reason: '没有可用的会话映射' }
    }
    const check = evaluateRecordContinuity(entry, options, effectiveCwd, currentAccountId)
    if (!check.ok) {
      if (check.kind === 'unrecoverable' && canRecoverStaleRecord(entry, check.reason)) {
        this.markResetPending(key, { entry })
        await this.#store?.flush()
        return {
          kind: 'reset-fresh',
          reason: `Прежняя привязка ACP устарела (${check.reason}); пересоздаём с сохранением истории DSH.`,
        }
      }
      if (check.kind === 'reset-fresh' && entry.resetPending !== true) {
        this.markResetPending(key, { entry })
        await this.#store?.flush()
      }
      return { kind: check.kind, reason: check.reason }
    }
    if (check.deltaStartIndex !== undefined) {
      log?.info(
        `antigravity-acp: 检测到历史注入消息已退休（offset ${entry.sentCount} → ${check.deltaStartIndex}），` +
          '将按主干原位对齐 session/resume（免冷重放）',
      )
    }
    return {
      kind: 'resume',
      entry,
      needsConfigUpdate: check.needsConfigUpdate,
      ...(check.deltaStartIndex === undefined ? {} : { deltaStartIndex: check.deltaStartIndex }),
    }
  }

  registerNew(input: {
    key: string
    sessionId: string
    link: AgentLink
    options: GenerateOptions
    cwd?: string
    systemViaMeta: boolean
    configOptions?: readonly SessionConfigOption[]
    accountId?: string
    accountRevision?: number
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    this.#compactionPendingReset.delete(input.key)
    const live: LiveSession = {
      key: input.key,
      sessionId: input.sessionId,
      link: input.link,
      cwd: input.cwd ?? this.#cwd,
      ...historyCursor(input.options.messages),
      sentMessages: [...input.options.messages],
      route: routeFingerprint(input.options),
      routeBase: routeBaseFingerprint(input.options),
      routeSystem: routeSystemFingerprint(input.options),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      usesTools: (input.options.tools?.length ?? 0) > 0,
      toolsDigest: toolsDigest(input.options.tools),
      systemDigest: systemMessagesDigest(input.options.messages),
      systemViaMeta: input.systemViaMeta,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  registerResumed(input: {
    key: string
    entry: SessionMapEntry
    link: AgentLink
    usesTools: boolean
    /** 恢复时已完成原位模型/档位同步的新路由指纹（优先覆盖旧映射）。 */
    route?: string
    /** 恢复时已完成原位模型同步的新 routeBase（优先覆盖旧映射，旧映射缺省时顺便补齐）。 */
    routeBase?: string
    /** 旧映射没有 `routeSystem` 时用它补上（调用方按当前请求算）。 */
    routeSystem?: string
    configOptions?: readonly SessionConfigOption[]
    systemDigest?: string
    accountId?: string
    accountRevision?: number
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    this.#compactionPendingReset.delete(input.key)
    const resolvedAccountId = input.entry.accountId ?? input.accountId
    const resolvedRoute = input.route ?? input.entry.route
    const resolvedRouteBase = input.routeBase ?? input.entry.routeBase
    const resolvedRouteSystem = input.routeSystem ?? input.entry.routeSystem
    const live: LiveSession = {
      key: input.key,
      sessionId: input.entry.sessionId,
      link: input.link,
      cwd: input.entry.cwd,
      sentCount: input.entry.sentCount,
      sentHash: input.entry.sentHash,
      ...(input.entry.coreSentCount === undefined ? {} : { coreSentCount: input.entry.coreSentCount }),
      ...(input.entry.coreSentHash === undefined ? {} : { coreSentHash: input.entry.coreSentHash }),
      ...(input.entry.coreSkeletonHash === undefined ? {} : { coreSkeletonHash: input.entry.coreSkeletonHash }),
      ...(input.entry.sentDeveloperDigests === undefined
        ? {}
        : { sentDeveloperDigests: [...input.entry.sentDeveloperDigests] }),
      outputHash: input.entry.outputHash,
      route: resolvedRoute,
      // 旧映射没有 routeBase/routeSystem 时由调用方按当前请求补齐；两处都没有则留空，
      // 判定退回「不可恢复」的保守语义。
      ...(resolvedRouteBase === undefined ? {} : { routeBase: resolvedRouteBase }),
      ...(resolvedRouteSystem === undefined ? {} : { routeSystem: resolvedRouteSystem }),
      routeVersion: input.entry.routeVersion,
      ...(resolvedAccountId === undefined ? {} : { accountId: resolvedAccountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      usesTools: input.usesTools,
      ...(input.systemDigest === undefined ? {} : { systemDigest: input.systemDigest }),
      systemViaMeta: true,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
      ...(input.entry.cancelled === true ? { cancelled: true } : {}),
      ...(input.entry.turnMessageIds ? { turnMessageIds: { ...input.entry.turnMessageIds } } : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  registerForked(input: {
    key: string
    sessionId: string
    parentEntry: EvaluatedRecord
    link: AgentLink
    usesTools: boolean
    route: string
    routeBase: string
    routeSystem: string
    configOptions?: readonly SessionConfigOption[]
    systemDigest?: string
    accountId?: string
    accountRevision?: number
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    this.#compactionPendingReset.delete(input.key)
    const resolvedAccountId = input.parentEntry.accountId ?? input.accountId
    const live: LiveSession = {
      key: input.key,
      sessionId: input.sessionId,
      link: input.link,
      cwd: input.parentEntry.cwd,
      sentCount: input.parentEntry.sentCount,
      sentHash: input.parentEntry.sentHash,
      ...(input.parentEntry.coreSentCount === undefined ? {} : { coreSentCount: input.parentEntry.coreSentCount }),
      ...(input.parentEntry.coreSentHash === undefined ? {} : { coreSentHash: input.parentEntry.coreSentHash }),
      ...(input.parentEntry.coreSkeletonHash === undefined
        ? {}
        : { coreSkeletonHash: input.parentEntry.coreSkeletonHash }),
      ...(input.parentEntry.sentDeveloperDigests === undefined
        ? {}
        : { sentDeveloperDigests: [...input.parentEntry.sentDeveloperDigests] }),
      ...(input.parentEntry.sentMessages === undefined ? {} : { sentMessages: [...input.parentEntry.sentMessages] }),
      ...(input.parentEntry.outputHash === undefined ? {} : { outputHash: input.parentEntry.outputHash }),
      route: input.route,
      routeBase: input.routeBase,
      routeSystem: input.routeSystem,
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      ...(resolvedAccountId === undefined ? {} : { accountId: resolvedAccountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      usesTools: input.usesTools,
      ...(input.systemDigest === undefined ? {} : { systemDigest: input.systemDigest }),
      systemViaMeta: true,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
      ...(input.parentEntry.cancelled === true ? { cancelled: true } : {}),
      ...(input.parentEntry.turnMessageIds ? { turnMessageIds: { ...input.parentEntry.turnMessageIds } } : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  /** 原位 `session/set_config_option` 切换模型或思考档位成功后，同步内存句柄的路由指纹与配置快照。 */
  updateLiveRoute(live: LiveSession, options: GenerateOptions, configOptions?: readonly SessionConfigOption[]): void {
    live.route = routeFingerprint(options)
    live.routeBase = routeBaseFingerprint(options)
    live.routeSystem = routeSystemFingerprint(options)
    if (configOptions !== undefined) live.configOptions = configOptions
    delete live.configDirty
  }

  /** 标记指定共享链路上的内存会话需在下次复用前强制重发 `session/set_config_option`。 */
  markLinkConfigDirty(link: AgentLink): number {
    let count = 0
    for (const item of this.#live.values()) {
      if (item.link === link) {
        item.configDirty = true
        count += 1
      }
    }
    return count
  }

  /** 当某次 `session/new` / `session/resume` 返回的模型列表不再包含某活跃会话所选模型时，标记其需强制校准配置。 */
  markLinkConfigDirtyIfModelMissing(
    link: AgentLink,
    advertised: readonly SessionConfigOption[] | null | undefined,
  ): number {
    const selector = findModelSelector(advertised)
    if (!selector || selector.options.length === 0) return 0
    const available = new Set(selector.options.map((opt) => opt.value))
    let count = 0
    for (const item of this.#live.values()) {
      if (item.link !== link) continue
      const activeModel = findModelSelector(item.configOptions)?.currentValue
      if (activeModel && !available.has(activeModel)) {
        item.configDirty = true
        count += 1
      }
    }
    return count
  }

  /** До prompt фиксируем именно текущую историю DSH. При ошибке записи отправлять запрос нельзя. */
  async markInFlightBeforePrompt(live: LiveSession, messages?: readonly RequestMessage[]): Promise<void> {
    // 这是新 prompt 的起点，只清除上一轮遗留的取消标记。
    // 本轮之后发生的取消由 markCancelled 重新设置，不能在 advance(delivered) 中误删。
    delete live.cancelled
    if (!this.#store) return
    const snapshot = messages ? { ...live, ...historyCursor(messages) } : live
    await this.#store.setCritical(live.key, {
      ...this.#mapEntry(snapshot, live.outputHash ?? outputHash([])),
      inFlight: true,
    })
  }

  /** 回合完成、取消或干净失败后推进已发送游标并落盘；异常/不可复用失败时丢弃映射。 */
  advance(
    live: LiveSession,
    options: GenerateOptions,
    emitted: readonly ContentBlock[],
    promptSettled: boolean,
    outcome: TurnDeliveryOutcome,
    advanceOptions?: { allowFreshRetry?: boolean; acpMessageId?: string; replayAfterPrompt?: boolean },
  ): void {
    if (this.#live.get(live.key) !== live) return
    if (outcome === 'failed') {
      // Неизвестный результат не даёт разрешения выполнить запрос повторно, даже в том же процессе.
      this.drop(live.key, false, { allowFreshRetry: advanceOptions?.allowFreshRetry })
      return
    }
    Object.assign(live, historyCursor(options.messages))
    live.sentMessages = [...options.messages]
    const emittedHash = outputHash(emitted)
    live.outputHash = emittedHash
    if (promptSettled && outcome === 'delivered' && advanceOptions?.acpMessageId) {
      live.turnMessageIds = recordTurnMessageId(
        live.turnMessageIds,
        turnAnchorKey(live.sentHash, emittedHash),
        advanceOptions.acpMessageId,
      )
    }
    live.systemDigest = systemMessagesDigest(options.messages)
    if (outcome === 'cancelled') live.cancelled = true
    if (promptSettled && outcome === 'delivered') {
      delete live.consecutiveErrors
      this.#recoverableFreshResets.delete(live.key)
      if (advanceOptions?.replayAfterPrompt) {
        // После межшагового сжатия не должно быть окна, когда старую сессию можно возобновить по новой истории.
        this.#store?.set(live.key, { ...this.#mapEntry(live, emittedHash), resetPending: true })
        this.drop(live.key, false)
        return
      }
    }
    if (promptSettled) this.persist(live)
  }

  markCancelled(sessionId: string, promptSettled: boolean): void {
    const live = this.findBySessionId(sessionId)
    if (!live) return
    live.cancelled = true
    if (promptSettled) this.persist(live)
  }

  persist(live: LiveSession): void {
    if (!this.#store) return
    const entry = this.snapshotEntry(live)
    if (!entry) return
    this.#store.set(live.key, entry)
  }

  /** 将内存活会话快照为可持久化 / 可跨进程 `session/resume` 接续的映射条目。 */
  snapshotEntry(live: LiveSession): SessionMapEntry | undefined {
    const hash = live.outputHash ?? (live.cancelled === true ? outputHash([]) : undefined)
    return hash === undefined ? undefined : this.#mapEntry(live, hash)
  }

  /** Записываем только метаданные сессии, не содержимое сообщений или соединение ACP. */
  #mapEntry(live: LiveSession, hash: string): SessionMapEntry {
    return {
      sessionId: live.sessionId,
      cwd: live.cwd,
      sentCount: live.sentCount,
      sentHash: live.sentHash,
      ...(live.coreSentCount !== undefined && live.coreSentHash !== undefined
        ? { coreSentCount: live.coreSentCount, coreSentHash: live.coreSentHash }
        : {}),
      ...(live.coreSentCount !== undefined && live.coreSkeletonHash !== undefined
        ? { coreSkeletonHash: live.coreSkeletonHash }
        : {}),
      ...(live.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...live.sentDeveloperDigests] }),
      outputHash: hash,
      route: live.route,
      ...(live.routeBase === undefined ? {} : { routeBase: live.routeBase }),
      ...(live.routeSystem === undefined ? {} : { routeSystem: live.routeSystem }),
      routeVersion: live.routeVersion,
      ...(live.accountId === undefined ? {} : { accountId: live.accountId }),
      updatedAt: Date.now(),
      ...(live.turnMessageIds ? { turnMessageIds: { ...live.turnMessageIds } } : {}),
      ...(live.cancelled === true ? { cancelled: true } : {}),
    }
  }

  /** 丢弃内存句柄；`deletePersisted=true` 时同步删磁盘映射。 */
  drop(key: string, deletePersisted: boolean, options?: { allowFreshRetry?: boolean }): LiveSession | undefined {
    const live = this.#live.get(key)
    this.#live.delete(key)
    this.#compactionPendingReset.delete(key)
    if (deletePersisted) this.#store?.delete(key, SESSION_DELETE_REASON.explicitRelease)
    if (options?.allowFreshRetry === true) this.#recoverableFreshResets.add(key)
    else this.#recoverableFreshResets.delete(key)
    return live
  }

  /** 链路异常断连：清掉该链接上的所有内存句柄，但保留磁盘映射以便后续 resume。 */
  evictForLink(link: AgentLink): LiveSession[] {
    const evicted: LiveSession[] = []
    for (const [key, live] of this.#live) {
      if (live.link === link) {
        this.#live.delete(key)
        evicted.push(live)
      }
    }
    return evicted
  }

  clearMemory(): LiveSession[] {
    const all = [...this.#live.values()]
    this.#live.clear()
    this.#recoverableFreshResets.clear()
    this.#compactionPendingReset.clear()
    return all
  }
}
