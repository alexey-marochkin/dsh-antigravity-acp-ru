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
import type { ContentBlock, GenerateOptions as LlmGenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

type GenerateOptions = LlmGenerateOptions<string>

import {
  isCompactionCheckpointMessage,
  isDirectUserRequest,
  isTurnDriverRequest,
  lastAssistantFromOtherProvider,
  messageContextForm,
} from './transcript.js'

// v3 — прежний upstream, v4 — DevOS 1.2.13 с другим алгоритмом префикса.
export const ROUTE_FINGERPRINT_VERSION = 5

/** `@deepseek-ai/dsh-compaction-tool-result-pruner` 原地替换长工具结果中段时写入的固定标记。 */
export const DSH_TOOL_RESULT_PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n'

export function messageId(message: RequestMessage): string {
  return message.id ?? ''
}

/**
 * 允许被宿主/生态插件原地退休（经空 `system/message` 替换投影为 `null`）而不触发冷重放的
 * `role === 'user'` 瞬态上下文形态（见 DSH `ContextForm`）。
 *
 * 刻意不放行 `'recall'`（如 `dsh-world` 离开世界工作区时撤回记忆块，应继续触发 `reset-fresh`
 * 重建干净上下文）、`'instructions'`、`'relay'` 或未声明 `form` 的消息。
 */
const RETIRABLE_USER_CONTEXT_FORMS = new Set(['notice', 'snapshot'])

/**
 * 判断消息是否为允许被宿主/插件原地退休而不破坏热复用的注入上下文：
 * - 全部 `role === 'developer'` 注入消息（如 `dsh-mnemon` 快照 / 工具目录增量）；
 * - `role === 'user'` 且非真实用户或子智能体驱动请求（`!isTurnDriverRequest(message)`）、
 *   非压缩检查点（`compact-checkpoint` / `spine-checkpoint` / `spine-fold`）、且 `source.form` 明确声明为 `'notice'` / `'snapshot'`
 *   的瞬态上下文（如 `dsh-world` 自动联想与闹钟快照、宿主 `runtime-context` 等）。
 */
export function isRetirableInjectedMessage(message: RequestMessage): boolean {
  if (isCompactionCheckpointMessage(message)) return false
  if (message.role === 'developer') return true
  if (message.role !== 'user') return false
  if (isTurnDriverRequest(message)) return false
  const form = messageContextForm(message)
  return form !== undefined && RETIRABLE_USER_CONTEXT_FORMS.has(form)
}

export function messageValue(message: RequestMessage): unknown {
  return message.role === 'tool'
    ? {
        role: message.role,
        content: message.content,
        toolCallId: message.toolCallId,
        isError: message.isError === true,
      }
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
  return createHash('sha256')
    .update(
      stableJson({
        provider: options.provider,
        model: options.model,
        effort: options.reasoningEffort?.toString(),
        system: options.system ?? '',
      }),
    )
    .digest('hex')
}

/**
 * 去掉思考档位的路由指纹（provider / 模型 / system）。
 *
 * 思考档位是 ACP 的运行时 `config_option`，可在复用或 `session/resume` 时通过
 * `session/set_config_option` 原位切换，无需重开会话或全量重放历史。
 */
export function routeBaseFingerprint(options: Pick<GenerateOptions, 'provider' | 'model' | 'system'>): string {
  return createHash('sha256')
    .update(
      stableJson({
        provider: options.provider,
        model: options.model,
        system: options.system ?? '',
      }),
    )
    .digest('hex')
}

/**
 * 去掉模型与思考档位的路由指纹（仅覆盖 provider / system）。
 *
 * 模型与思考档位均为 ACP 的运行时 `config_option`，只要 provider 与 system 保持一致，
 * 切换模型或档位均可在原 ACP 会话上通过 `session/set_config_option` 原位续聊（免重放）；
 * 只有 system 本身变化才视为不可恢复。
 */
export function routeSystemFingerprint(options: Pick<GenerateOptions, 'provider' | 'system'>): string {
  return createHash('sha256')
    .update(
      stableJson({
        provider: options.provider,
        system: options.system ?? '',
      }),
    )
    .digest('hex')
}

export function toolsDigest(tools: GenerateOptions['tools'] | undefined): string {
  return createHash('sha256')
    .update(stableJson([...(tools ?? [])].sort((a, b) => a.name.localeCompare(b.name))))
    .digest('hex')
}

/** 仅用于诊断日志：汇总 `messages` 中所有 `role === 'system'` 消息的内容摘要。 */
export function systemMessagesDigest(messages: readonly RequestMessage[]): string {
  return createHash('sha256')
    .update(stableJson(messages.filter((message) => message.role === 'system').map((message) => message.content)))
    .digest('hex')
}

/** 判断消息序列是否包含宿主 `/compact` 或 `dsh-live-compact` 产生的压缩检查点。 */
export function hasCompactionCheckpoint(messages: readonly RequestMessage[]): boolean {
  return messages.some((message) => isCompactionCheckpointMessage(message))
}

/** Ищет ещё не обработанный запрос человека. Служебный триггер, ответ или инструмент после него закрывает границу. */
export function pendingHumanInput(messages: readonly RequestMessage[]): { id: string; index: number } | undefined {
  const index = messages.findLastIndex(
    (message) =>
      message.role === 'assistant' ||
      message.role === 'tool' ||
      isTurnDriverRequest(message) ||
      isCompactionCheckpointMessage(message),
  )
  const input = messages[index]
  if (input?.role !== 'user' || input.source?.kind !== 'user') return undefined
  const id = input.id
  if (typeof id !== 'string' || !id.trim() || messages.some((message, i) => i !== index && message.id === id)) {
    return undefined
  }
  return { id, index }
}

/** Ищет любой необработанный драйвер нового хода DSH (человек, goal, субагент, schedule, retry). */
export function pendingTurnDriverInput(messages: readonly RequestMessage[]): { id: string; index: number } | undefined {
  const index = messages.findLastIndex(
    (message) =>
      message.role === 'assistant' ||
      message.role === 'tool' ||
      isTurnDriverRequest(message) ||
      isCompactionCheckpointMessage(message),
  )
  const input = messages[index]
  if (input?.role !== 'user' || !isTurnDriverRequest(input)) return undefined
  const id = input.id
  if (typeof id !== 'string' || !id.trim() || messages.some((message, i) => i !== index && message.id === id)) {
    return undefined
  }
  return { id, index }
}

function stripImageOffloadedBlock(block: ContentBlock): unknown {
  if (block.type !== 'image') return block
  const { offloaded: _ignored, ...rest } = block
  return rest
}

function stripImageOffloadedContent(content: readonly ContentBlock[]): unknown[] {
  return content.map(stripImageOffloadedBlock)
}

function contentBlockMatchesWithOffload(original: ContentBlock, candidate: ContentBlock): boolean {
  if (stableJson(original) === stableJson(candidate)) return true
  if (original.type !== 'image' || candidate.type !== 'image') return false
  if (!candidate.offloaded || original.offloaded) return false
  return stableJson(stripImageOffloadedBlock(original)) === stableJson(stripImageOffloadedBlock(candidate))
}

function hasPrunedToolText(content: readonly ContentBlock[]): boolean {
  return content.some((block) => block.type === 'text' && block.text.includes(DSH_TOOL_RESULT_PRUNE_MARKER))
}

function hasOffloadedImageBlock(content: readonly ContentBlock[]): boolean {
  return content.some((block) => block.type === 'image' && block.offloaded === true)
}

/**
 * 判断消息切片中是否实际出现过 DSH 宿主确定性原地缩减痕迹（工具结果中段裁剪或图片 offload）。
 * 用于约束跨进程重启后 `coreSkeletonHash` 校验仅对真实宿主缩减生效，防止普通内容篡改绕过。
 */
export function hasPrunedOrOffloadedMutation(messages: readonly RequestMessage[]): boolean {
  return messages.some(
    (message) =>
      (message.role === 'tool' && (hasPrunedToolText(message.content) || hasOffloadedImageBlock(message.content))) ||
      (message.role === 'user' && hasOffloadedImageBlock(message.content)),
  )
}

/**
 * 精确校验单条历史消息是否与已发送原消息等价，或仅经历了 DSH 宿主确定性原地缩减：
 * - `system`：仅锚定槽位角色（兼容热重载刷新系统提示）；
 * - `user`：同 ID 下允许 `image/offload` 单调给图片块置 `offloaded: true`，文本不得篡改；
 * - `tool`：同 ID、同 `toolCallId`、同 `isError` 下允许 `dsh-compaction-tool-result-pruner`
 *   将文本中段替换为标准标记（且头尾严格匹配原文本前后缀）以及 `image/offload` 置 `offloaded: true`；
 * - `assistant` / `developer`：必须严格全等。
 */
export function historyMessageMatches(original: RequestMessage, candidate: RequestMessage): boolean {
  if (original.role === 'system') return candidate.role === 'system'
  if (original.role !== candidate.role) return false
  if (messageId(original) !== messageId(candidate)) return false
  if (stableJson(messageValue(original)) === stableJson(messageValue(candidate))) return true

  if (original.role === 'user' && candidate.role === 'user') {
    if (original.content.length !== candidate.content.length) return false
    return original.content.every((block, index) => contentBlockMatchesWithOffload(block, candidate.content[index]!))
  }

  if (original.role === 'tool' && candidate.role === 'tool') {
    if (original.toolCallId !== candidate.toolCallId) return false
    if ((original.isError === true) !== (candidate.isError === true)) return false

    // 1. 仅发生图片 offload（未裁剪文本）
    if (
      original.content.length === candidate.content.length &&
      original.content.every((block, index) => contentBlockMatchesWithOffload(block, candidate.content[index]!))
    ) {
      return true
    }

    // 2. 发生工具结果文本中段裁剪（可叠加图片 offload）：非文本块顺序与内容必须严格一致
    const origNonText = original.content.filter((block) => block.type !== 'text')
    const candNonText = candidate.content.filter((block) => block.type !== 'text')
    if (origNonText.length !== candNonText.length) return false
    for (let index = 0; index < origNonText.length; index += 1) {
      if (!contentBlockMatchesWithOffload(origNonText[index]!, candNonText[index]!)) return false
    }

    const origText = original.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('')
    const candText = candidate.content
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.text)
      .join('')
    if (candText.length >= origText.length) return false

    // 遍历所有标记出现位置：原工具输出本身（例如读取本仓库源码）也可能包含同款标记字面量。
    for (
      let markerIdx = candText.indexOf(DSH_TOOL_RESULT_PRUNE_MARKER);
      markerIdx >= 0;
      markerIdx = candText.indexOf(DSH_TOOL_RESULT_PRUNE_MARKER, markerIdx + 1)
    ) {
      const head = candText.slice(0, markerIdx)
      const tail = candText.slice(markerIdx + DSH_TOOL_RESULT_PRUNE_MARKER.length)
      if (head.length + tail.length < origText.length && origText.startsWith(head) && origText.endsWith(tail)) {
        return true
      }
    }
    return false
  }

  return false
}

export function messageFingerprint(message: RequestMessage): string {
  // DSH 在插件配置变动或热重载时会用 `surfaceOp: replace` 原地替换 `messages` 中的
  // `role === 'system'` 消息（换新 id 与微调段落）。此处仅锚定槽位角色，避免把宿主动态
  // 刷新系统提示误判为前缀改写/上下文压缩，从而触发破坏性的全量冷重放。
  if (message.role === 'system') return stableJson({ role: 'system' })
  return stableJson({ id: messageId(message), value: messageValue(message) })
}

/**
 * 耐宿主原地缩减的骨架指纹：
 * - `tool` 锚定 `id / role / toolCallId / isError`，对 `dsh-compaction-tool-result-pruner`
 *   中段裁剪与 `image/offload` 保持不变；
 * - `user` 仅剥离图片块上的 `offloaded` 标记，任何文本改写仍会令指纹失效；
 * - `system / assistant / developer` 与 `messageFingerprint` 完全一致。
 */
export function messageSkeletonFingerprint(message: RequestMessage): string {
  if (message.role === 'system') return stableJson({ role: 'system' })
  if (message.role === 'tool') {
    return stableJson({
      id: messageId(message),
      role: 'tool',
      toolCallId: message.toolCallId,
      isError: message.isError === true,
    })
  }
  if (message.role === 'user') {
    return stableJson({
      id: messageId(message),
      role: 'user',
      content: stripImageOffloadedContent(message.content),
    })
  }
  return messageFingerprint(message)
}

export function prefixHash(messages: readonly RequestMessage[], count: number = messages.length): string {
  const hash = createHash('sha256')
  for (const message of messages.slice(0, count)) hash.update(messageFingerprint(message)).update('\0')
  return hash.digest('hex')
}

export function turnAnchorKey(sentHash: string, replyHash: string): string {
  return createHash('sha256').update(`turn:v2:${sentHash}:${replyHash}`).digest('hex')
}

export function prefixMatches(messages: readonly RequestMessage[], sentCount: number, sentHash: string): boolean {
  return (
    Number.isSafeInteger(sentCount) &&
    sentCount >= 0 &&
    sentCount <= messages.length &&
    prefixHash(messages, sentCount) === sentHash
  )
}

/** 提取排除可退役注入消息（`developer` 及 `user` 瞬态 `notice`/`snapshot`）后的对话主干消息。 */
export function coreMessages(messages: readonly RequestMessage[]): RequestMessage[] {
  return messages.filter((message) => !isRetirableInjectedMessage(message))
}

/** 计算对话主干（排除可退役注入消息）的前缀哈希。 */
export function corePrefixHash(messages: readonly RequestMessage[], count?: number): string {
  const core = coreMessages(messages)
  return prefixHash(core, count ?? core.length)
}

/** 计算对话主干的耐裁剪骨架前缀哈希（供跨进程 resume 识别工具结果裁剪与图片 offload）。 */
export function coreSkeletonPrefixHash(messages: readonly RequestMessage[], count?: number): string {
  const core = coreMessages(messages)
  const hash = createHash('sha256')
  for (const message of core.slice(0, count ?? core.length)) {
    hash.update(messageSkeletonFingerprint(message)).update('\0')
  }
  return hash.digest('hex')
}

/** 单条可退役注入消息的稳定短指纹（128 bit hex），用于检测纯退休 vs 原地改写/中插。 */
export function developerDigest(message: RequestMessage): string {
  return createHash('sha256').update(messageFingerprint(message)).digest('hex').slice(0, 32)
}

/** 按顺序提取已发送消息序列中全部可退役注入消息（`developer` 及 `user` 瞬态 `notice`/`snapshot`）的指纹。 */
export function developerMessageDigests(messages: readonly RequestMessage[]): string[] {
  const digests: string[] = []
  for (const message of messages) {
    if (isRetirableInjectedMessage(message)) digests.push(developerDigest(message))
  }
  return digests
}

function resolveCoreOffset(
  messages: readonly RequestMessage[],
  record: {
    readonly coreSentCount?: number
    readonly expectedHash?: string
    readonly sentDeveloperDigests?: readonly string[]
  },
  hashCore: (core: readonly RequestMessage[], count: number) => string,
): number | undefined {
  const { coreSentCount, expectedHash, sentDeveloperDigests } = record
  if (coreSentCount === undefined || !Number.isSafeInteger(coreSentCount) || coreSentCount < 0) return undefined
  if (expectedHash === undefined) return undefined

  const currentCore: RequestMessage[] = []
  const coreIndices: number[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!
    if (!isRetirableInjectedMessage(message)) {
      currentCore.push(message)
      coreIndices.push(index)
    }
  }
  if (currentCore.length < coreSentCount) return undefined
  if (hashCore(currentCore, coreSentCount) !== expectedHash) return undefined

  const lastCoreIdx = coreSentCount === 0 ? -1 : coreIndices[coreSentCount - 1]!
  const known = sentDeveloperDigests ?? []
  let knownCursor = 0

  // 校验历史主干区间 [0 .. lastCoreIdx] 内的可退役注入消息必须是原已发序列的严格有序子序列
  for (let index = 0; index <= lastCoreIdx; index += 1) {
    const message = messages[index]!
    if (!isRetirableInjectedMessage(message)) continue
    const digest = developerDigest(message)
    const found = known.indexOf(digest, knownCursor)
    if (found < 0) return undefined
    knownCursor = found + 1
  }

  // 越过紧邻历史主干末尾、上轮已发送且尚未退休的可退役注入消息
  let deltaStartIndex = lastCoreIdx + 1
  while (deltaStartIndex < messages.length) {
    const message = messages[deltaStartIndex]!
    if (!isRetirableInjectedMessage(message)) break
    const digest = developerDigest(message)
    const found = known.indexOf(digest, knownCursor)
    if (found < 0) break
    knownCursor = found + 1
    deltaStartIndex += 1
  }

  return deltaStartIndex
}

/**
 * 尝试在「宿主/插件批量退休历史可退役注入消息（如 `developer` 快照或 `user` 瞬态 `notice`/`snapshot`）」后原位对齐游标。
 *
 * 只有当以下条件全部满足时才返回对齐后的 `deltaStartIndex`，否则返回 `undefined`：
 * 1. 对话主干消息的前 `coreSentCount` 条与 `coreSentHash` 100% 一致；
 * 2. 历史主干区间内的可退役注入消息是 `sentDeveloperDigests` 的严格有序子序列
 *    （即仅发生了纯退休删除，没有原地改写旧内容，也没有在历史中间插入新内容）；
 * 3. 若历史主干末尾紧邻着上轮已发过且未退休的可退役注入消息，游标自动越过它们，
 *    精准停在上一轮 assistant 输出（或新增量）之前。
 */
export function resolveDeveloperRetirementOffset(
  messages: readonly RequestMessage[],
  record: {
    readonly coreSentCount?: number
    readonly coreSentHash?: string
    readonly sentDeveloperDigests?: readonly string[]
  },
): number | undefined {
  return resolveCoreOffset(
    messages,
    {
      coreSentCount: record.coreSentCount,
      expectedHash: record.coreSentHash,
      sentDeveloperDigests: record.sentDeveloperDigests,
    },
    (core, count) => prefixHash(core, count),
  )
}

/**
 * 统一对齐已发送历史前缀，返回紧接已发送区间的游标偏移：
 * 1. 优先 O(1) 严格 `prefixMatches`；
 * 2. 内存持有 `sentMessages` 时，双指针逐条验证：允许 `system` 刷新、`developer` 退休、
 *    `dsh-compaction-tool-result-pruner` 标准中段裁剪与 `image/offload` 单调卸载，
 *    严格拒绝任何其它内容篡改或历史中插；
 * 3. 跨进程持久化记录无 `sentMessages` 时，先尝试精确 `coreSentHash`，再在确认存在真实
 *    工具结果裁剪或图片 offload 痕迹的前提下验证 `coreSkeletonHash`。
 */
export function resolveAlignedPrefixOffset(
  messages: readonly RequestMessage[],
  record: {
    readonly sentCount: number
    readonly sentHash: string
    readonly coreSentCount?: number
    readonly coreSentHash?: string
    readonly coreSkeletonHash?: string
    readonly sentDeveloperDigests?: readonly string[]
    readonly sentMessages?: readonly RequestMessage[]
  },
): { readonly offset: number; readonly adjusted: boolean } | undefined {
  if (prefixMatches(messages, record.sentCount, record.sentHash)) {
    return { offset: record.sentCount, adjusted: false }
  }

  if (record.sentMessages !== undefined) {
    let sentIdx = 0
    let msgIdx = 0
    while (sentIdx < record.sentMessages.length && msgIdx < messages.length) {
      const sentMsg = record.sentMessages[sentIdx]!
      const curMsg = messages[msgIdx]!
      if (historyMessageMatches(sentMsg, curMsg)) {
        sentIdx += 1
        msgIdx += 1
        continue
      }
      if (isRetirableInjectedMessage(sentMsg)) {
        sentIdx += 1
        continue
      }
      return undefined
    }
    while (sentIdx < record.sentMessages.length && isRetirableInjectedMessage(record.sentMessages[sentIdx]!)) {
      sentIdx += 1
    }
    if (sentIdx < record.sentMessages.length) return undefined
    return { offset: msgIdx, adjusted: msgIdx !== record.sentCount }
  }

  const exactRetired = resolveDeveloperRetirementOffset(messages, record)
  if (exactRetired !== undefined) {
    return { offset: exactRetired, adjusted: exactRetired !== record.sentCount }
  }

  if (record.coreSkeletonHash !== undefined) {
    const skeletonOffset = resolveCoreOffset(
      messages,
      {
        coreSentCount: record.coreSentCount,
        expectedHash: record.coreSkeletonHash,
        sentDeveloperDigests: record.sentDeveloperDigests,
      },
      (core, count) => coreSkeletonPrefixHash(core, count),
    )
    if (skeletonOffset !== undefined && hasPrunedOrOffloadedMutation(messages.slice(0, skeletonOffset))) {
      return { offset: skeletonOffset, adjusted: skeletonOffset !== record.sentCount }
    }
  }

  return undefined
}

/**
 * 校验 `prefix` 是否是内存已发送历史 `sentMessages` 的严格有序真前缀（允许 `system` 刷新、
 * 可退役注入消息退休、工具结果中段裁剪与图片 offload）。
 * 用于阶段 2 压缩保留近期尾巴（截断点可落在多步工具回合中间的 `tool/result` 上）时精确验证归属。
 */
export function isVerifiedSentPrefix(
  prefix: readonly RequestMessage[],
  sentMessages: readonly RequestMessage[],
): boolean {
  if (prefix.length === 0) return false
  let prefIdx = 0
  let sentIdx = 0
  while (prefIdx < prefix.length && sentIdx < sentMessages.length) {
    const sentMsg = sentMessages[sentIdx]!
    const curMsg = prefix[prefIdx]!
    if (historyMessageMatches(sentMsg, curMsg)) {
      prefIdx += 1
      sentIdx += 1
      continue
    }
    if (isRetirableInjectedMessage(sentMsg)) {
      sentIdx += 1
      continue
    }
    return false
  }
  return prefIdx === prefix.length
}

/**
 * 兜底判断：当消息条数因宿主/插件退休历史注入而 `<= sentCount`（且无 `compact-checkpoint`）时，
 * 验证当前消息尾部是否保留了上一轮已交付的 `outputHash` 连续 assistant 输出，且其后存在合法的新增量输入。
 *
 * 用于区分「历史注入被批量退休 + 新一轮用户输入（应平滑 reset-fresh）」与
 * 「重复发送旧请求 / 历史被截断回退到早期轮次（仍应保持 unrecoverable）」。
 */
export function hasMatchingTailOutputWithNewInput(
  messages: readonly RequestMessage[],
  expectedOutputHash: string | undefined,
): boolean {
  if (expectedOutputHash === undefined || messages.length === 0) return false
  let tailStart = messages.length
  while (tailStart > 0 && messages[tailStart - 1]!.role !== 'assistant') {
    tailStart -= 1
  }
  // 尾部必须存在跟在最后一段 assistant 之后的新输入，且至少包含一段 assistant 输出
  if (tailStart === messages.length || tailStart === 0) return false

  let assistantStart = tailStart
  while (assistantStart > 0 && messages[assistantStart - 1]!.role === 'assistant') {
    assistantStart -= 1
  }
  const blocks: ContentBlock[] = []
  for (let index = assistantStart; index < tailStart; index += 1) {
    blocks.push(...messages[index]!.content)
  }
  if (outputHash(blocks) !== expectedOutputHash) return false

  const tail = messages.slice(tailStart)
  if (tail.some((message) => message.role === 'tool')) return false
  return incrementalMessages(messages, tailStart).length > 0
}

/**
 * 兜底判断：当消息条数因宿主/插件退休历史注入而 `<= sentCount`（且无 `compact-checkpoint`）时，
 * 验证历史中仍保留上一轮已交付的 `outputHash` 连续 assistant 输出，且其后出现明确来自其它 provider
 * 的最新回复与新输入（含跨 provider 工具续轮回包）。
 *
 * 用于区分「历史注入缩减 + 跨 provider 切回（应平滑 reset-fresh）」与
 * 「重复发送旧前缀 / 截断回退到早期轮次（仍应保持 unrecoverable）」。
 */
export function hasForeignSwitchbackAfterOutput(
  messages: readonly RequestMessage[],
  expectedOutputHash: string | undefined,
  provider: string,
): boolean {
  if (expectedOutputHash === undefined || messages.length === 0) return false
  if (!lastAssistantFromOtherProvider(messages, provider)) return false

  let tailStart = messages.length
  while (tailStart > 0 && messages[tailStart - 1]!.role !== 'assistant') {
    tailStart -= 1
  }
  if (tailStart === messages.length || tailStart === 0) return false
  if (incrementalMessages(messages, tailStart).length === 0) return false

  let index = tailStart
  while (index > 0 && messages[index - 1]!.role === 'assistant') {
    index -= 1
  }
  while (index > 0) {
    while (index > 0 && messages[index - 1]!.role !== 'assistant') {
      index -= 1
    }
    if (index === 0) break
    const spanEnd = index
    while (index > 0 && messages[index - 1]!.role === 'assistant') {
      index -= 1
    }
    const blocks: ContentBlock[] = []
    for (let cursor = index; cursor < spanEnd; cursor += 1) {
      blocks.push(...messages[cursor]!.content)
    }
    if (outputHash(blocks) === expectedOutputHash) {
      return lastAssistantFromOtherProvider(messages.slice(spanEnd), provider)
    }
  }
  return false
}

export function outputHash(blocks: readonly ContentBlock[]): string {
  return createHash('sha256').update(stableJson(blocks)).digest('hex')
}

export function outputMatches(fresh: readonly RequestMessage[], expected: string | undefined): boolean {
  if (expected === undefined) return false
  const blocks: ContentBlock[] = []
  let assistantSeen = false
  let inputSeen = false
  for (const message of fresh) {
    if (message.role === 'assistant') {
      if (inputSeen) return false
      assistantSeen = true
      blocks.push(...message.content)
    } else if (
      !assistantSeen &&
      (message.role === 'system' ||
        message.role === 'developer' ||
        (message.role === 'user' && !isDirectUserRequest(message) && !isCompactionCheckpointMessage(message)))
    ) {
    } else {
      inputSeen = true
    }
  }
  return outputHash(blocks) === expected
}

/**
 * 迟到结果只能配对本次已交付输出中的调用，不能从历史其它轮次搜索同名 ID。
 * 输出必须完整命中 outputHash；调用与结果 ID 均唯一、非空且集合相等。
 * system/developer 与宿主上下文通知不开启新轮次，真实 user 输入之后的结果则不属于本次工具续轮。
 */
export function hasMatchingLateToolResults(fresh: readonly RequestMessage[], expected: string | undefined): boolean {
  if (expected === undefined) return false
  const blocks: ContentBlock[] = []
  const callIds = new Set<string>()
  const remaining = new Set<string>()
  let resultsSeen = false
  let inputSeen = false
  for (const message of fresh) {
    if (isDirectUserRequest(message)) inputSeen = true
    if (message.role === 'assistant') {
      if (inputSeen || resultsSeen) return false
      blocks.push(...message.content)
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        if (typeof block.id !== 'string' || block.id.trim() === '' || callIds.has(block.id)) return false
        callIds.add(block.id)
        remaining.add(block.id)
      }
    } else if (message.role === 'tool') {
      if (inputSeen || !remaining.delete(message.toolCallId)) return false
      resultsSeen = true
    }
  }
  return callIds.size > 0 && remaining.size === 0 && outputHash(blocks) === expected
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
  let latestUser = result.findLastIndex((message) => isDirectUserRequest(message))
  if (latestUser < 0 && !messages.some((message) => isDirectUserRequest(message))) {
    latestUser = result.findLastIndex((message) => isTurnDriverRequest(message))
  }
  if (latestUser >= 0 && latestUser < result.length - 1) result.push(...result.splice(latestUser, 1))
  return result
}

/* ── 工具续轮完整性状态 ────────────────────────────────────────────── */

interface HistoryEntry {
  id: string
  role: RequestMessage['role']
  value: string
  message: RequestMessage
}

export class ContinuationState {
  /**
   * 使用去掉思考档位的路由基线指纹（provider / model / system）：
   * 首次冷启动 `catalog.json` 尚未落盘时，Step 1 期间并发的标题生成或 `session/new`
   * 可能学到上游默认 `thought_level`（例如从 `medium` 更新为 `high`），导致 Step 2 传入的
   * `reasoningEffort` 与 Step 1 不同。思考档位属于可热切旋钮，绝不应因此强杀正在等工具
   * 回包的在途 ACP 回合（否则必然报 `AGY_SESSION_UNRECOVERABLE`）；新的档位将在下一轮
   * 复用时经 `session/set_config_option` 原位生效。
   */
  readonly #routeBase: string
  readonly #history: HistoryEntry[]
  readonly #knownIds: Set<string>
  readonly #emitted: ContentBlock[] = []

  constructor(options: GenerateOptions) {
    this.#routeBase = routeBaseFingerprint(options)
    this.#history = options.messages.map((message) => ({
      id: messageId(message),
      role: message.role,
      value: stableJson(messageValue(message)),
      message,
    }))
    this.#knownIds = new Set(this.#history.map((entry) => entry.id).filter((id) => id !== ''))
  }

  emitted(block: ContentBlock): void {
    this.#emitted.push(structuredClone(block))
  }

  /** До смены ведомости отличаем новую контрольную точку DSH от уже переданной в начале хода. */
  hasNewCheckpoint(messages: readonly RequestMessage[]): boolean {
    return messages.some((message) => isCompactionCheckpointMessage(message) && !this.#knownIds.has(messageId(message)))
  }

  /** После полного сжатия только точный ответ этого шага и все его результаты могут продолжить живой prompt. */
  #matchesCompactedStep(options: GenerateOptions, checkpoint: number): boolean {
    const { messages } = options
    const head = messages.slice(0, checkpoint)
    if (
      head.length &&
      !isVerifiedSentPrefix(
        head,
        this.#history.map((entry) => entry.message),
      )
    )
      return false
    const seen = new Set(this.#knownIds)
    for (const message of messages.slice(checkpoint)) {
      if (message.role === 'assistant' && message.source?.provider !== options.provider) return false
      if (message.role !== 'assistant' && message.role !== 'tool' && !isCompactionCheckpointMessage(message)) continue
      const id = messageId(message)
      if (!id.trim() || seen.has(id)) return false
      seen.add(id)
    }
    return hasMatchingLateToolResults(messages.slice(checkpoint + 1), outputHash(this.#emitted))
  }

  isHostContext(message: RequestMessage): boolean {
    if (message.role === 'system' || message.role === 'developer') return !this.#knownIds.has(messageId(message))
    if (message.role !== 'user') return false
    if (isDirectUserRequest(message)) return false
    return !this.#knownIds.has(messageId(message))
  }

  trimTrailingHostContext(messages: readonly RequestMessage[]): readonly RequestMessage[] {
    let end = messages.length
    while (end > 0 && this.isHostContext(messages[end - 1]!)) end -= 1
    return end === messages.length ? messages : messages.slice(0, end)
  }

  /**
   * 从消息尾部提取当前批次全部 `role === 'tool'` 结果，跨越其中穿插及尾随的新到达宿主上下文通知。
   * 遇到任何真实用户输入或非宿主通知消息即停止，保证不跨越回合边界。
   */
  extractTrailingToolBatch(messages: readonly RequestMessage[]): {
    readonly toolResults: RequestMessage[]
    readonly tailStartIndex: number
    readonly tailHostMessages: RequestMessage[]
  } {
    const toolResults: RequestMessage[] = []
    let firstToolIndex = -1
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (!message) break
      if (message.role === 'tool') {
        toolResults.unshift(message)
        firstToolIndex = index
        continue
      }
      if (this.isHostContext(message)) continue
      break
    }
    if (firstToolIndex < 0) {
      return { toolResults: [], tailStartIndex: messages.length, tailHostMessages: [] }
    }
    const tailHostMessages: RequestMessage[] = []
    for (let index = firstToolIndex; index < messages.length; index += 1) {
      const message = messages[index]
      if (message && message.role !== 'tool') tailHostMessages.push(message)
    }
    return { toolResults, tailStartIndex: firstToolIndex, tailHostMessages }
  }

  /**
   * 校验当前请求是否严格延续本回合，并在匹配时同时提取所有步间新到达、尚未发给 ACP 的宿主消息
   * （同时覆盖 `assistant` 与 `tool` 之间夹带、并行 `tool` 结果间穿插以及 `tool` 结果尾部追加的宿主事件与上下文通知）。
   */
  #matchContinuation(
    options: GenerateOptions,
    resultCount: number,
  ): { readonly hostMessages: RequestMessage[] } | undefined {
    if (routeBaseFingerprint(options) !== this.#routeBase) return undefined
    const batch = this.extractTrailingToolBatch(options.messages)
    if (resultCount <= 0 || batch.toolResults.length !== resultCount) return undefined
    const prefix = options.messages.slice(0, batch.tailStartIndex)

    // 双指针校验前缀：允许宿主在工具等待期间原地刷新 `role === 'system'`、
    // 退休已发送的历史可退役注入消息（`developer` 及 `user` 瞬态 `notice`/`snapshot`）、
    // 对历史 `tool/result` 做标准中段裁剪以及对历史图片做 `image/offload`；
    // 任何内容篡改、缺失或历史中间新插内容仍严格拒绝。
    let histIdx = 0
    let prefIdx = 0
    if (this.hasNewCheckpoint(options.messages)) {
      const checkpoint = options.messages.findLastIndex(isCompactionCheckpointMessage)
      if (checkpoint >= batch.tailStartIndex || !this.#matchesCompactedStep(options, checkpoint)) return undefined
      // Резюме не пересылаем как служебную реплику в MCP: оно заменит историю после завершения prompt.
      histIdx = this.#history.length
      prefIdx = checkpoint + 1
    }
    while (histIdx < this.#history.length && prefIdx < prefix.length) {
      const entry = this.#history[histIdx]!
      const message = prefix[prefIdx]!
      const matched =
        (entry.role === 'system' && message.role === 'system') ||
        (messageId(message) === entry.id && stableJson(messageValue(message)) === entry.value) ||
        historyMessageMatches(entry.message, message)
      if (matched) {
        histIdx += 1
        prefIdx += 1
        continue
      }
      if (isRetirableInjectedMessage(entry.message)) {
        histIdx += 1
        continue
      }
      return undefined
    }
    while (histIdx < this.#history.length && isRetirableInjectedMessage(this.#history[histIdx]!.message)) {
      histIdx += 1
    }
    if (histIdx < this.#history.length) return undefined

    const betweenHost: RequestMessage[] = []
    const appended: RequestMessage[] = []
    for (const message of prefix.slice(prefIdx)) {
      if (this.isHostContext(message)) betweenHost.push(message)
      else appended.push(message)
    }
    if (appended.some((message) => message.role !== 'assistant')) return undefined
    if (stableJson(appended.flatMap((message) => [...message.content])) !== stableJson(this.#emitted)) {
      return undefined
    }

    const hostMessages: RequestMessage[] = []
    const seen = new Set<string>()
    for (const message of [...betweenHost, ...batch.tailHostMessages]) {
      const id = messageId(message)
      if (id !== '' && seen.has(id)) continue
      if (id !== '') seen.add(id)
      hostMessages.push(message)
    }
    return { hostMessages }
  }

  accepts(options: GenerateOptions, resultCount: number): boolean {
    return this.#matchContinuation(options, resultCount) !== undefined
  }

  /**
   * 校验续轮并返回本步新到达、需随 MCP 工具回包透传的宿主消息（必须在 `rotateContinuation` 之前调用）。
   */
  collectMidTurnHostMessages(options: GenerateOptions, resultCount: number): RequestMessage[] {
    return this.#matchContinuation(options, resultCount)?.hostMessages ?? []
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
