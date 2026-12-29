/**
 * 单个 ACP prompt 回合状态机：显式 `TurnPhase` 生命周期、session/update → DSH StreamChunk、
 * MCP 工具 park 聚合、权限路由、用量对账与上游错误通告拦截。
 */
import type {
  ConfigOptionUpdate,
  ContentBlock,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  SessionUpdate,
  StopReason,
} from '@agentclientprotocol/sdk'
import type { LlmFailure, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { BridgeParkedCall, BridgeToolResult, McpToolBridge } from '../bridge/mcp-bridge.js'
import { BRIDGE_MCP_SERVER_NAME } from '../bridge/mcp-bridge.js'
import { inspectToolArguments, safeKeyNames } from '../bridge/tool-args.js'
import { isRecord } from '../core/guards.js'
import type { AgentLink, RequestTimerControl } from '../protocol/agent-link.js'
import { isResourceNotFoundError } from '../protocol/agent-link.js'
import { redactSensitiveText } from '../runtime/redact.js'
import type { AutoReviewDiagnostic, NativeImageGenerationMatch, PermissionDiagnostic } from './permission.js'
import {
  describePermissionRequest,
  extractAutoReviewMeta,
  isBridgeMcpToolCallUpdate,
  matchNativeImageGeneration,
  matchOffloadedMediaRead,
  parsePermissionHandoff,
} from './permission.js'
import {
  AGY_TURN_ERROR,
  AGY_TURN_UNEXPECTED,
  classifyUpstreamErrorNotice,
  couldBeSingleLineWarningNotice,
  isQuotaExhaustedError,
} from './upstream-errors.js'
import { TurnUsageAccounting } from './usage-accounting.js'

export {
  AGY_TURN_ERROR,
  AGY_TURN_UNEXPECTED,
  classifyUpstreamErrorNotice,
  describeUpstreamErrorNotice,
  isModelNotFoundErrorText,
} from './upstream-errors.js'

/** 显式回合阶段状态机，取代散落的布尔标志组合。 */
export type TurnPhase = 'idle' | 'streaming' | 'awaiting-tools' | 'settled' | 'terminated'

type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

interface OpenBlock {
  index: number
  blockType: 'text' | 'reasoning'
  messageId: string | undefined
  parts: string[]
}

export type PromptContent = ContentBlock[]

/** Подтверждение полной передачи истории по входящим фрагментам эха ACP. */
export interface HistoryGate {
  readonly acknowledged: boolean
  readonly failed: boolean
  observe(text: string): void
  dispose(): void
}

/** 一次被拒的非预期原生活动。`toolName` 只在能安全识别出程序化工具名时给出。 */
export interface NativeRefusalInfo {
  kind: 'permission' | 'request'
  detail: string
  count: number
  toolName?: string
}

export interface PromptTurnOptions {
  link: AgentLink
  bridge: McpToolBridge
  /** MCP 桥作用域键（并发多对话隔离）。 */
  bridgeOwner: string
  promptTimeoutMs: number
  parkSettleMs: number
  oneShot?: boolean
  /** 当前账号允许的 `brain` 根目录（Issue #13 落盘图片只读白名单锁死用）。 */
  allowedBrainRoots?: readonly string[]
  /** 是否允许当前回合调用 `agy` 原生 `generate_image`（Nano Banana）生图（Issue #25）。 */
  enableNativeImageGeneration?: boolean
  /** 当前 DSH 会话工作区目录（用于约束 `generate_image` 的 `ImagePaths` 参考图边界）。 */
  workspaceCwd?: string
  /** 动态解析当前会话工作区目录（覆盖单回合工具续轮中途通过 `enter_worktree` 等切换目录的场景，Issue #29）。 */
  resolveWorkspaceCwd?: () => string | undefined
  onConfigOptions?(options: readonly SessionConfigOption[]): void
  onUsageUpdate?(size: number): void
  onTerminate(
    reason: string,
    info?: { clean?: boolean; aborted?: boolean; resourceNotFound?: boolean; historyUnconfirmed?: boolean },
  ): void
  onPromptSettled?(turn: PromptTurn, response?: PromptResponse): void
  onNativeRefusal?(info: NativeRefusalInfo): void
  onNativeAutoApproved?(info: { toolCallId?: string; toolName?: string; autoReview: AutoReviewDiagnostic }): void
  onPermissionDiagnostic?(diagnostic: PermissionDiagnostic): void
  onBridgePermission?(tool: string): void
  onOffloadedMediaPermission?(mediaPath: string): void
  onNativeImageGenerationPermission?(info: NativeImageGenerationMatch): void
  onArgumentIssues?(info: { tool: string; missing: string[]; unknown: string[]; unknownCount: number }): void
}

export class PromptTurn {
  readonly sessionId: string
  readonly bridgeOwner: string
  readonly #link: AgentLink
  readonly #bridge: McpToolBridge
  readonly #promptTimeoutMs: number
  readonly #parkSettleMs: number
  readonly #oneShot: boolean
  readonly #allowedBrainRoots: readonly string[]
  readonly #enableNativeImageGeneration: boolean
  readonly #workspaceCwd: string | undefined
  readonly #resolveWorkspaceCwd: (() => string | undefined) | undefined
  readonly #queue: StreamChunk[] = []
  #waiters: Array<() => void> = []
  readonly #parked: BridgeParkedCall[] = []
  #settledWaiters: Array<() => void> = []
  readonly #usage = new TurnUsageAccounting()
  #phase: TurnPhase = 'idle'
  #promptStarted = false
  #promptSettled = false
  #historyGate: HistoryGate | undefined
  #producerDone = false
  #nextIndex = 0
  #open: OpenBlock | undefined
  #failure: LlmFailure | undefined
  #aborted = false
  #truncated = false
  #parkTimer: ReturnType<typeof setTimeout> | undefined
  #promptTimer: RequestTimerControl | undefined
  #abortCleanup: (() => void) | undefined
  #hasOutput = false
  #hasDeliveredImage = false
  #hasGeneratedImage = false
  #nativeRefusals = 0
  /** 当前步被拒的原生工具名（按首次出现去重），只用于 `AGY_NATIVE_ACTIVITY_REFUSED` 的报错文案。 */
  readonly #refusedNativeTools: string[] = []
  #stepTextParts: string[] = []
  /** 当前步疑似单行 `⚠ …` 通告的暂缓文本碎片（确认为正常回复时完整回放，确认为错误通告时丢弃）。 */
  #pendingNotice: Array<{ messageId: string | undefined; text: string }> | undefined
  /** 当前步是否已经向流外发过正文 `text` 块。 */
  #stepTextEmitted = false
  #stepToolCallSeen = false
  readonly #stepToolCallIds = new Set<string>()
  readonly #priorStepToolCallIds = new Set<string>()
  readonly #permissionIds = new Set<string>()
  #lastMessageId: string | undefined
  #deferred: Array<{ kind: 'call'; call: BridgeParkedCall } | { kind: 'update'; update: SessionUpdate }> = []
  readonly #callbacks: Pick<
    PromptTurnOptions,
    | 'onConfigOptions'
    | 'onUsageUpdate'
    | 'onTerminate'
    | 'onPromptSettled'
    | 'onNativeRefusal'
    | 'onNativeAutoApproved'
    | 'onPermissionDiagnostic'
    | 'onBridgePermission'
    | 'onOffloadedMediaPermission'
    | 'onNativeImageGenerationPermission'
    | 'onArgumentIssues'
  >

  constructor(sessionId: string, options: PromptTurnOptions) {
    this.sessionId = sessionId
    this.bridgeOwner = options.bridgeOwner
    this.#link = options.link
    this.#bridge = options.bridge
    this.#promptTimeoutMs = options.promptTimeoutMs
    this.#parkSettleMs = options.parkSettleMs
    this.#oneShot = options.oneShot === true
    this.#allowedBrainRoots = options.allowedBrainRoots ?? []
    this.#enableNativeImageGeneration = options.enableNativeImageGeneration === true
    this.#workspaceCwd = options.workspaceCwd
    this.#resolveWorkspaceCwd = options.resolveWorkspaceCwd
    this.#callbacks = options
  }

  get phase(): TurnPhase {
    return this.#phase
  }

  get promptSettled(): boolean {
    return this.#promptSettled
  }

  get promptStarted(): boolean {
    return this.#promptStarted
  }

  get roundEnded(): boolean {
    return this.#phase === 'awaiting-tools' || this.#phase === 'settled' || this.#phase === 'terminated'
  }

  get terminated(): boolean {
    return this.#phase === 'terminated'
  }

  get lastMessageId(): string | undefined {
    return this.#lastMessageId
  }

  get parkedCalls(): readonly BridgeParkedCall[] {
    return this.#parked
  }

  get hasDeferredEvents(): boolean {
    return this.#deferred.length > 0
  }

  // Даже без переданного блока DSH запрос разрешения или нативный вызов исключают автоповтор.
  get hasToolActivity(): boolean {
    return (
      this.#stepToolCallSeen ||
      this.#priorStepToolCallIds.size > 0 ||
      this.#permissionIds.size > 0 ||
      this.#nativeRefusals > 0 ||
      this.#parked.length > 0 ||
      this.hasDeferredEvents
    )
  }

  get awaitingToolResults(): boolean {
    return this.#phase === 'awaiting-tools' && this.#parked.some((call) => this.#bridge.hasPending(call.callId))
  }

  handleSessionUpdate(notification: SessionNotification): void {
    if (notification.sessionId !== this.sessionId || this.terminated || this.#promptSettled) return
    this.#promptTimer?.touch()
    if (!this.#allowHistoryEvent(notification.update)) return
    if (notification.update.sessionUpdate === 'usage_update') {
      this.#usage.observe(notification.update)
      this.#callbacks.onUsageUpdate?.(notification.update.size)
      return
    }
    if (this.roundEnded) {
      this.#deferred.push({ kind: 'update', update: notification.update })
      return
    }
    this.#applyUpdate(notification.update)
  }

  handleRequestPermission(request: RequestPermissionRequest): RequestPermissionResponse {
    if (request.sessionId !== this.sessionId || this.terminated || this.#promptSettled) {
      this.#reportPermissionDiagnostic(request)
      return { outcome: { outcome: 'cancelled' } }
    }
    if (!this.#allowHistoryEvent()) return { outcome: { outcome: 'cancelled' } }
    this.#promptTimer?.touch()
    const rejection =
      request.options.find((option) => option.kind === 'reject_once') ??
      request.options.find((option) => option.kind === 'reject_always')
    const handoff = parsePermissionHandoff(request, {
      sessionId: this.sessionId,
      serverName: BRIDGE_MCP_SERVER_NAME,
      tools: this.#bridge.exposedToolSchemas(this.bridgeOwner),
    })
    const allowance = request.options.find((option) => option.kind === 'allow_once')
    if (handoff && allowance && !this.#oneShot) {
      if (this.#permissionIds.has(request.toolCall.toolCallId)) return { outcome: { outcome: 'cancelled' } }
      this.#permissionIds.add(request.toolCall.toolCallId)
      this.#reportArgumentIssues(handoff)
      this.#callbacks.onBridgePermission?.(handoff.name)
      return { outcome: { outcome: 'selected', optionId: allowance.optionId } }
    }
    const effectiveWorkspaceCwd = this.#resolveWorkspaceCwd?.()?.trim() || this.#workspaceCwd
    const nativeImageGen =
      !this.#oneShot && allowance
        ? matchNativeImageGeneration(request, {
            sessionId: this.sessionId,
            enabled: this.#enableNativeImageGeneration,
            ...(effectiveWorkspaceCwd !== undefined ? { cwd: effectiveWorkspaceCwd } : {}),
            allowedBrainRoots: this.#allowedBrainRoots,
          })
        : undefined
    if (nativeImageGen && allowance) {
      if (this.#permissionIds.has(request.toolCall.toolCallId)) return { outcome: { outcome: 'cancelled' } }
      this.#permissionIds.add(request.toolCall.toolCallId)
      this.#hasGeneratedImage = true
      this.#callbacks.onNativeImageGenerationPermission?.(nativeImageGen)
      return { outcome: { outcome: 'selected', optionId: allowance.optionId } }
    }
    const offloadedMediaPath =
      allowance && !this.#oneShot
        ? matchOffloadedMediaRead(request, {
            sessionId: this.sessionId,
            hasDeliveredImage: this.#hasDeliveredImage,
            hasGeneratedImage: this.#hasGeneratedImage,
            allowedBrainRoots: this.#allowedBrainRoots,
          })
        : undefined
    if (offloadedMediaPath && allowance) {
      if (this.#permissionIds.has(request.toolCall.toolCallId)) return { outcome: { outcome: 'cancelled' } }
      this.#permissionIds.add(request.toolCall.toolCallId)
      this.#callbacks.onOffloadedMediaPermission?.(offloadedMediaPath)
      return { outcome: { outcome: 'selected', optionId: allowance.optionId } }
    }
    this.#reportPermissionDiagnostic(request)
    this.#recordNativeRefusal('permission', 'session/request_permission', nativeToolLabel(request))
    return rejection
      ? { outcome: { outcome: 'selected', optionId: rejection.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  handleUnexpectedNativeRequest(method: string): void {
    if (this.terminated || this.#promptSettled || !this.#allowHistoryEvent()) return
    this.#recordNativeRefusal('request', method, nativeMethodLabel(method))
  }

  handleParkedCall(call: BridgeParkedCall): void {
    if (this.terminated || this.#promptSettled || !this.#allowHistoryEvent()) return
    this.#promptTimer?.touch()
    if (this.#oneShot) {
      this.#fail({
        code: AGY_TURN_ERROR.NATIVE_ACTIVITY_REFUSED,
        message: 'Вспомогательный запрос не может вызывать инструменты.',
      })
      return
    }
    if (this.roundEnded) {
      this.#deferred.push({ kind: 'call', call })
      return
    }
    this.#acceptParkedCall(call)
  }

  startPrompt(prompt: PromptContent, signal?: AbortSignal, historyGate?: HistoryGate): void {
    if (this.terminated) {
      historyGate?.dispose()
      return
    }
    this.#historyGate = historyGate
    if (historyGate?.failed || (historyGate && signal?.aborted)) {
      this.#failUnconfirmedHistory()
      return
    }
    if (historyGate?.acknowledged) this.#releaseHistoryGate()
    this.#promptStarted = true
    if (this.#phase === 'idle') this.#phase = 'streaming'
    if (signal) this.#attachAbort(signal)
    if (this.terminated) return
    void this.#drive(prompt)
  }

  resume(signal?: AbortSignal): void {
    if (this.terminated || !this.#allowHistoryEvent()) return
    this.#phase = 'streaming'
    this.#producerDone = false
    this.#nextIndex = 0
    this.#open = undefined
    // 按步重置当前挂起调用列表，确保 `parkedCalls` 始终严格代表当前步交付等待回喂的调用集合
    // （避免多步工具续轮 Step 2+ 残留旧步 callId 干扰迟到结果匹配，见 Issue #28）。
    this.#parked.length = 0
    // 将上一步出现过的工具调用 ID 归档，防止回喂工具结果后 agent 补发的 `tool_call_update(completed)`
    // 误把当前步的 `#stepToolCallSeen` 置位，导致本步伪正文上游错误漏检。
    for (const id of this.#stepToolCallIds) this.#priorStepToolCallIds.add(id)
    for (const id of this.#permissionIds) this.#priorStepToolCallIds.add(id)
    this.#stepToolCallIds.clear()
    this.#stepToolCallSeen = false
    this.#stepTextParts = []
    this.#pendingNotice = undefined
    this.#stepTextEmitted = false
    this.#hasOutput = false
    this.#nativeRefusals = 0
    this.#refusedNativeTools.length = 0
    this.#lastMessageId = undefined
    this.#abortCleanup?.()
    this.#abortCleanup = undefined
    if (signal) this.#attachAbort(signal)
    const deferred = this.#deferred
    this.#deferred = []
    for (const item of deferred) {
      if (this.roundEnded || this.terminated) {
        this.#deferred.push(item)
        continue
      }
      if (item.kind === 'update') this.#applyUpdate(item.update)
      else this.#acceptParkedCall(item.call)
    }
  }

  async deliverToolResults(results: readonly BridgeToolResult[]): Promise<void> {
    if (!this.#allowHistoryEvent()) return
    for (const result of results) {
      if (!this.#bridge.hasPending(result.callId)) {
        throw new Error(`${AGY_TURN_ERROR.NO_PENDING_TOOL_CALL}: 本回合没有等待回喂的工具调用 ${result.callId}`)
      }
    }
    if (results.some((result) => result.content?.some((block) => block.type === 'image'))) {
      this.#hasDeliveredImage = true
    }
    await this.#bridge.deliverResults(results)
    this.#promptTimer?.resume()
  }

  abort(reason: string): void {
    // Неизвестную доставку нельзя фиксировать как штатную отмену и снимать inFlight.
    if (this.terminated || !this.#allowHistoryEvent()) return
    this.#aborted = true
    this.#fail({ code: AGY_TURN_ERROR.ABORTED, message: reason })
  }

  async nextChunk(): Promise<StreamChunk | undefined> {
    for (;;) {
      const chunk = this.#queue.shift()
      if (chunk !== undefined) return chunk
      if (this.#producerDone) return undefined
      await new Promise<void>((resolve) => this.#waiters.push(resolve))
    }
  }

  async settled(): Promise<void> {
    if (this.#promptSettled) return
    await new Promise<void>((resolve) => this.#settledWaiters.push(resolve))
  }

  dispose(): void {
    if (!this.#failure && !this.#allowHistoryEvent()) return
    this.#releaseHistoryGate()
    if (this.#parkTimer) {
      clearTimeout(this.#parkTimer)
      this.#parkTimer = undefined
    }
    this.#promptTimer = undefined
    this.#abortCleanup?.()
    this.#abortCleanup = undefined
  }

  finishRound(usage?: TokenUsage, terminating = false): void {
    if (this.roundEnded || (!this.#failure && !this.#allowHistoryEvent())) return
    this.#phase = terminating ? 'terminated' : this.#promptSettled ? 'settled' : 'awaiting-tools'
    this.closeOpenBlock()
    if (usage) this.#push({ type: 'usage', usage })
    this.#push({ type: 'finish', reason: this.#resolveFinish() })
    this.#producerDone = true
    this.#wake()
    if (this.#parkTimer) clearTimeout(this.#parkTimer)
    this.#parkTimer = undefined
    if (this.#promptSettled || terminating) this.dispose()
    else if (this.awaitingToolResults) this.#promptTimer?.pause()
  }

  closeOpenBlock(): void {
    const open = this.#open
    if (!open) return
    this.#open = undefined
    this.#push({ type: 'block-end', index: open.index, block: { type: open.blockType, text: open.parts.join('') } })
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  #acceptParkedCall(call: BridgeParkedCall): void {
    this.#parked.push(call)
    this.#emitToolCallBlock(call)
    if (this.#parkTimer) clearTimeout(this.#parkTimer)
    this.#parkTimer = setTimeout(() => {
      this.#parkTimer = undefined
      this.finishRound(this.#usage.takeStep())
    }, this.#parkSettleMs)
    this.#parkTimer.unref?.()
  }

  #recordNativeRefusal(kind: 'permission' | 'request', detail: string, toolName?: string): void {
    this.#nativeRefusals += 1
    if (toolName !== undefined && !this.#refusedNativeTools.includes(toolName)) {
      this.#refusedNativeTools.push(toolName)
    }
    this.#callbacks.onNativeRefusal?.({
      kind,
      detail,
      count: this.#nativeRefusals,
      ...(toolName !== undefined ? { toolName } : {}),
    })
  }

  #reportPermissionDiagnostic(request: RequestPermissionRequest): void {
    this.#callbacks.onPermissionDiagnostic?.(
      describePermissionRequest(request, {
        sessionId: this.sessionId,
        serverName: BRIDGE_MCP_SERVER_NAME,
        toolNames: this.#bridge.exposedToolNames(this.bridgeOwner),
      }),
    )
  }

  #reportArgumentIssues(handoff: { name: string; arguments: string }): void {
    if (!this.#callbacks.onArgumentIssues) return
    const tool = this.#bridge.exposedToolSchemas(this.bridgeOwner).find((item) => item.name === handoff.name)
    if (!tool) return
    let args: unknown
    try {
      args = JSON.parse(handoff.arguments)
    } catch {
      return
    }
    const { missing, unknown } = inspectToolArguments(tool, args)
    if (missing.length === 0 && unknown.length === 0) return
    this.#callbacks.onArgumentIssues({
      tool: handoff.name,
      missing: safeKeyNames(missing),
      unknown: safeKeyNames(unknown),
      unknownCount: unknown.length,
    })
  }

  // До подтверждения пропускаем дальше только конфигурацию и учёт токенов. Без update
  // проверяем отдельные запросы и действия, в том числе прямой вызов моста без permission.
  #allowHistoryEvent(update?: SessionUpdate): boolean {
    const gate = this.#historyGate
    if (!gate) return true
    if (gate.failed) return this.#failUnconfirmedHistory()
    switch (update?.sessionUpdate) {
      case 'config_option_update':
      case 'usage_update':
        return true
      case 'session_info_update':
      case 'available_commands_update':
        return false
      case 'user_message_chunk': {
        const text = renderContentText(update.content)
        if (text === undefined) return this.#failUnconfirmedHistory()
        try {
          gate.observe(text)
        } catch {
          return this.#failUnconfirmedHistory()
        }
        if (gate.failed) return this.#failUnconfirmedHistory()
        if (gate.acknowledged) this.#releaseHistoryGate()
        return false
      }
      default:
        return this.#failUnconfirmedHistory()
    }
  }

  // Отцепляем шлюз сразу после подтверждения, не удерживая историю до конца ответа.
  #releaseHistoryGate(): void {
    const gate = this.#historyGate
    this.#historyGate = undefined
    gate?.dispose()
  }

  // Не включаем в ошибку ни эхо, ни исходную причину RPC: загрузку нельзя повторять автоматически.
  #failUnconfirmedHistory(): false {
    this.#fail({
      code: AGY_TURN_ERROR.HISTORY_UNCONFIRMED,
      message: 'ACP не подтвердил получение всей истории. Ход остановлен без автоматического повтора.',
    })
    return false
  }

  async #drive(prompt: PromptContent): Promise<void> {
    try {
      const response = await this.#link.prompt(
        { sessionId: this.sessionId, prompt },
        {
          timeoutMs: this.#promptTimeoutMs,
          onTimerControl: (control) => {
            this.#promptTimer = control
          },
        },
      )
      this.#markPromptSettled(response)
      if (!this.terminated) this.#finishWith(response)
    } catch (error) {
      this.#markPromptSettled()
      if (this.terminated) return
      const resourceNotFound = isResourceNotFoundError(error)
      this.#fail(
        {
          code: !this.hasToolActivity && isQuotaExhaustedError(error) ? AGY_TURN_ERROR.QUOTA : readErrorCode(error),
          message: resourceNotFound
            ? 'Сессия ACP больше недоступна (-32002). Проверьте результат последнего действия и отправьте новое сообщение.'
            : redactSensitiveText(error instanceof Error ? error.message : String(error)),
        },
        false,
        resourceNotFound,
      )
    }
  }

  #markPromptSettled(response?: PromptResponse): void {
    this.#promptSettled = true
    // RPC завершился, но без полного эха даже end_turn не подтверждает доставку истории.
    if (this.#historyGate) this.#failUnconfirmedHistory()
    this.dispose()
    const waiters = this.#settledWaiters
    this.#settledWaiters = []
    for (const resolve of waiters) resolve()
    this.#callbacks.onPromptSettled?.(
      this,
      this.#failure?.code === AGY_TURN_ERROR.HISTORY_UNCONFIRMED ? undefined : response,
    )
  }

  #finishWith(response: PromptResponse): void {
    const reason = this.#mapStopReason(response.stopReason)
    if (reason) {
      this.#fail(reason, true)
      return
    }
    if (response.stopReason === 'end_turn' && !this.#hasOutput) {
      if (this.#nativeRefusals > 0) {
        this.#fail(
          {
            code: AGY_TURN_ERROR.NATIVE_ACTIVITY_REFUSED,
            // 被插件拒绝的权限请求会让 agy 直接结束回合（docs/claims.md #72）：报错里点名被拒的工具，
            // 用户才知道是模型改用了原生工具，而不是桥工具出错。
            message:
              `Antigravity ACP завершил ход без ответа. Отклонено запросов встроенных или неизвестных инструментов: ${this.#nativeRefusals}.` +
              describeRefusedNativeTools(this.#refusedNativeTools),
          },
          true,
        )
        return
      }
      this.#fail(
        {
          code: AGY_TURN_ERROR.EMPTY_RESPONSE,
          message: 'Antigravity ACP завершил ход без текста и вызовов инструментов. Ответ не получен.',
        },
        true,
      )
      return
    }
    if (response.stopReason === 'end_turn') {
      const stepText = this.#stepTextParts.join('')
      const notice = classifyUpstreamErrorNotice(stepText, this.#stepToolCallSeen)
      if (notice !== undefined) {
        this.#fail(notice, true)
        return
      }
    }
    this.#flushPendingNotice()
    // agy 的末帧总账不属于 SDK 2.x PromptResponse；与 turnUsage 同样按原生六桶校验。
    this.finishRound(this.#usage.finish('usage' in response ? response.usage : undefined))
  }

  #mapStopReason(stopReason: StopReason): LlmFailure | undefined {
    if (this.#failure) return this.#failure
    switch (stopReason) {
      case 'end_turn':
        return undefined
      case 'refusal':
        return { code: AGY_TURN_ERROR.REFUSED, message: 'Antigravity ACP отклонил запрос (stopReason=refusal).' }
      case 'cancelled':
        return {
          code: AGY_TURN_UNEXPECTED,
          message: 'Antigravity ACP отменил запрос без сигнала отмены от DSH (stopReason=cancelled).',
        }
      case 'max_tokens':
      case 'max_turn_requests':
        this.#truncated = true
        return undefined
      default:
        return { code: AGY_TURN_UNEXPECTED, message: `Неизвестная причина завершения ACP: ${String(stopReason)}` }
    }
  }

  #fail(failure: LlmFailure, clean = false, resourceNotFound = false): void {
    if (this.#failure) return
    this.#failure = failure
    this.#pendingNotice = undefined
    this.finishRound(undefined, true)
    this.dispose()
    this.#deferred = []
    this.#phase = 'terminated'
    if (this.#promptStarted && !this.#promptSettled) void this.#link.cancel(this.sessionId).catch(() => undefined)
    this.#callbacks.onTerminate(failure.message, {
      ...(clean ? { clean: true } : {}),
      ...(failure.code === AGY_TURN_ERROR.HISTORY_UNCONFIRMED ? { clean: false, historyUnconfirmed: true } : {}),
      ...(this.#aborted ? { aborted: true } : {}),
      ...(resourceNotFound ? { resourceNotFound: true } : {}),
    })
  }

  #resolveFinish(): FinishChunk['reason'] {
    if (this.#failure) {
      return this.#aborted ? { kind: 'aborted', failure: this.#failure } : { kind: 'error', failure: this.#failure }
    }
    if (this.#parked.some((call) => this.#bridge.hasPending(call.callId))) return { kind: 'tool-calls' }
    if (this.#truncated) return { kind: 'max-tokens' }
    return { kind: 'stop' }
  }

  #applyUpdate(update: SessionUpdate): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        this.#appendText('text', update.messageId ?? undefined, update.content)
        return
      case 'agent_thought_chunk':
        this.#appendText('reasoning', update.messageId ?? undefined, update.content)
        return
      case 'config_option_update': {
        const configUpdate: ConfigOptionUpdate = update
        this.#callbacks.onConfigOptions?.(configUpdate.configOptions)
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId =
          'toolCallId' in update && typeof update.toolCallId === 'string' ? update.toolCallId : undefined
        if (update.sessionUpdate === 'tool_call') {
          const autoReview = extractAutoReviewMeta((update as { _meta?: unknown })._meta)
          if (autoReview?.decision === 'approved' && !isBridgeMcpToolCallUpdate(update, BRIDGE_MCP_SERVER_NAME)) {
            const toolName =
              'name' in update && typeof update.name === 'string'
                ? update.name
                : 'title' in update && typeof update.title === 'string'
                  ? update.title
                  : undefined
            this.#callbacks.onNativeAutoApproved?.({
              ...(toolCallId ? { toolCallId } : {}),
              ...(toolName ? { toolName } : {}),
              autoReview,
            })
          }
        }
        if (toolCallId !== undefined && this.#priorStepToolCallIds.has(toolCallId)) return
        if (toolCallId !== undefined) this.#stepToolCallIds.add(toolCallId)
        this.#stepToolCallSeen = true
        this.#flushPendingNotice()
        return
      }
      default:
        return
    }
  }

  #appendText(blockType: 'text' | 'reasoning', messageId: string | undefined, content: unknown): void {
    if (isRecord(content) && 'type' in content && content.type !== 'text') {
      this.#fail({
        code: 'UNSUPPORTED_CONTENT',
        message: 'ACP вернул нетекстовое содержимое, которое DSH не может сохранить.',
      })
      return
    }
    const text = renderContentText(content)
    if (text === undefined) return
    if (typeof messageId === 'string' && messageId.trim().length > 0) {
      this.#lastMessageId = messageId.trim()
    }
    if (blockType === 'text') this.#stepTextParts.push(text)
    if (blockType === 'text' && text.trim().length > 0) this.#hasOutput = true
    if (blockType === 'text' && !this.#stepTextEmitted && !this.#stepToolCallSeen) {
      if (couldBeSingleLineWarningNotice(this.#stepTextParts.join(''))) {
        this.#pendingNotice ??= []
        this.#pendingNotice.push({ messageId, text })
        return
      }
      this.#flushPendingNotice()
    } else if (blockType === 'reasoning') {
      this.#flushPendingNotice()
    }
    this.#emitText(blockType, messageId, text)
  }

  #flushPendingNotice(): void {
    const buffered = this.#pendingNotice
    if (!buffered) return
    this.#pendingNotice = undefined
    for (const part of buffered) this.#emitText('text', part.messageId, part.text)
  }

  #emitText(blockType: 'text' | 'reasoning', messageId: string | undefined, text: string): void {
    if (blockType === 'text') this.#stepTextEmitted = true
    if (this.#open && (this.#open.blockType !== blockType || this.#open.messageId !== messageId)) {
      this.closeOpenBlock()
    }
    if (!this.#open) {
      this.#open = { index: this.#nextIndex++, blockType, messageId, parts: [] }
      this.#push({ type: 'block-start', index: this.#open.index, blockType })
    }
    this.#open.parts.push(text)
    this.#push(
      blockType === 'text'
        ? { type: 'text-delta', index: this.#open.index, text }
        : { type: 'reasoning-delta', index: this.#open.index, text },
    )
  }

  #emitToolCallBlock(call: BridgeParkedCall): void {
    this.#flushPendingNotice()
    this.#hasOutput = true
    this.#stepToolCallSeen = true
    this.closeOpenBlock()
    const index = this.#nextIndex++
    this.#push({ type: 'block-start', index, blockType: 'tool-call' })
    this.#push({
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: ToolCallId(call.callId), name: call.name, arguments: call.arguments },
    })
  }

  #push(chunk: StreamChunk): void {
    if (this.#producerDone) return
    this.#queue.push(chunk)
    this.#wake()
  }

  #wake(): void {
    const waiters = this.#waiters
    this.#waiters = []
    for (const resolve of waiters) resolve()
  }

  #attachAbort(signal: AbortSignal): void {
    if (signal.aborted) {
      this.abort(String(signal.reason ?? 'aborted'))
      return
    }
    const onAbort = (): void => this.abort(String(signal.reason ?? 'aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    this.#abortCleanup = () => signal.removeEventListener('abort', onAbort)
  }
}

/**
 * 可以原样写进报错的名称，各自只收程序化标识符的字符：原生工具名是 snake_case（`read_file`、`view_file`），
 * ACP 方法名是 `fs/read_text_file` 这种带斜杠的两段式。title、参数、路径一律进不来。
 */
const NATIVE_TOOL_NAME_RE = /^[A-Za-z0-9_]{1,64}$/
const ACP_METHOD_NAME_RE = /^[a-z][a-z0-9_]*(?:\/[a-z][a-z0-9_]*)+$/

function safeNativeLabel(name: unknown, pattern: RegExp): string | undefined {
  // 正则的行尾锚点会匹配结尾换行之前的位置，所以另外把换行排除掉。
  return typeof name === 'string' && !/[\r\n]/.test(name) && pattern.test(name) ? name : undefined
}

/** 权限请求里的工具名；`mcp_` 前缀的是桥工具（哪怕没匹配上），不能当成原生工具点名。 */
function nativeToolLabel(request: RequestPermissionRequest): string | undefined {
  const label = safeNativeLabel(request.toolCall.name, NATIVE_TOOL_NAME_RE)
  return label !== undefined && !label.startsWith('mcp_') ? label : undefined
}

function nativeMethodLabel(method: string): string | undefined {
  return safeNativeLabel(method, ACP_METHOD_NAME_RE)
}

function describeRefusedNativeTools(toolNames: readonly string[]): string {
  if (toolNames.length === 0) return ''
  return (
    ` Инструменты: ${toolNames.join(', ')}. ` +
    `Вместо них модель должна использовать инструменты сессии mcp_${BRIDGE_MCP_SERVER_NAME}_*.`
  )
}

function readErrorCode(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string') return error.code
  return AGY_TURN_UNEXPECTED
}

function renderContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (isRecord(content) && content.type === 'text' && typeof content.text === 'string') {
    return content.text
  }
  return undefined
}
