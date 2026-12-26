/**
 * 单个 ACP prompt 回合状态机：session/update → DSH StreamChunk、
 * MCP 工具 park 聚合、权限路由、用量对账与上游错误通告拦截。
 */
import { CONTEXT_WINDOW_EXCEEDED_CODE, ToolCallId, isContextWindowExceededError } from '@deepseek-ai/dsh-llm'
import type { LlmFailure, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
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
import { AgentLinkError, AGY_LINK_ERROR } from '../protocol/agent-link.js'
import type { AgentLink, RequestTimerControl } from '../protocol/agent-link.js'
import type { BridgeParkedCall, BridgeToolResult, McpToolBridge } from '../bridge/mcp-bridge.js'
import { BRIDGE_MCP_SERVER_NAME } from '../bridge/mcp-bridge.js'
import { describePermissionRequest, parsePermissionHandoff } from './permission.js'
import type { PermissionDiagnostic } from './permission.js'
import { inspectToolArguments, safeKeyNames } from './tool-args.js'
import { normalizeAcpUsage } from './usage-accounting.js'
import { redactSensitiveText } from '../runtime/redact.js'

export const AGY_TURN_ERROR = {
  PERMISSION_DENIED: 'AGY_PERMISSION_DENIED',
  NATIVE_ACTIVITY_REFUSED: 'AGY_NATIVE_ACTIVITY_REFUSED',
  ABORTED: 'AGY_ABORTED',
  REFUSED: 'AGY_AGENT_REFUSED',
  NO_PENDING_TOOL_CALL: 'AGY_NO_PENDING_TOOL_CALL',
  EMPTY_RESPONSE: 'AGY_EMPTY_RESPONSE',
  UPSTREAM_ERROR_NOTICE: 'AGY_UPSTREAM_ERROR_NOTICE',
} as const

export const AGY_TURN_UNEXPECTED = 'AGY_UNEXPECTED'
export const ACP_EXECUTOR_JSON_NOTICE = 'Agent execution error: unexpected end of JSON input'

type FinishChunk = Extract<StreamChunk, { type: 'finish' }>

interface OpenBlock {
  index: number
  blockType: 'text' | 'reasoning'
  messageId: string | undefined
  parts: string[]
}

export type PromptContent = ContentBlock[]

export interface PromptTurnOptions {
  link: AgentLink
  bridge: McpToolBridge
  /** MCP 桥作用域键（并发多对话隔离）。 */
  bridgeOwner: string
  promptTimeoutMs: number
  parkSettleMs: number
  oneShot?: boolean
  onConfigOptions?(options: readonly SessionConfigOption[]): void
  onUsageUpdate?(size: number | undefined, used: number | undefined): void
  onTerminate(reason: string, info?: { clean?: boolean; aborted?: boolean }): void
  onPromptSettled?(turn: PromptTurn, response?: PromptResponse): void
  onNativeRefusal?(info: { kind: 'permission' | 'request'; detail: string; count: number }): void
  onPermissionDiagnostic?(diagnostic: PermissionDiagnostic): void
  onBridgePermission?(tool: string): void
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
  readonly #queue: StreamChunk[] = []
  #waiters: Array<() => void> = []
  readonly #parked: BridgeParkedCall[] = []
  #settledWaiters: Array<() => void> = []
  #nextIndex = 0
  #open: OpenBlock | undefined
  #producerDone = false
  #roundEnded = false
  #promptSettled = false
  #promptStarted = false
  #failure: LlmFailure | undefined
  #aborted = false
  #truncated = false
  #parkTimer: ReturnType<typeof setTimeout> | undefined
  #promptTimer: RequestTimerControl | undefined
  #abortCleanup: (() => void) | undefined
  #terminated = false
  #hasOutput = false
  #nativeRefusals = 0
  #roundTextParts: string[] = []
  #toolCallSeen = false
  #roundToolCallSeen = false
  #roundReasoningSeen = false
  #executorRetrySafe = false
  #quotaExhausted = false
  #reportedUsage = false
  readonly #permissionIds = new Set<string>()
  #deferred: Array<{ kind: 'call'; call: BridgeParkedCall } | { kind: 'update'; update: SessionUpdate }> = []
  readonly #callbacks: Pick<
    PromptTurnOptions,
    'onConfigOptions' | 'onUsageUpdate' | 'onTerminate' | 'onPromptSettled' | 'onNativeRefusal' | 'onPermissionDiagnostic' | 'onBridgePermission' | 'onArgumentIssues'
  >

  constructor(sessionId: string, options: PromptTurnOptions) {
    this.sessionId = sessionId
    this.bridgeOwner = options.bridgeOwner
    this.#link = options.link
    this.#bridge = options.bridge
    this.#promptTimeoutMs = options.promptTimeoutMs
    this.#parkSettleMs = options.parkSettleMs
    this.#oneShot = options.oneShot === true
    this.#callbacks = options
  }

  get promptSettled(): boolean { return this.#promptSettled }
  get promptStarted(): boolean { return this.#promptStarted }
  get terminated(): boolean { return this.#terminated }
  get executorRetrySafe(): boolean { return this.#executorRetrySafe }
  get quotaExhausted(): boolean { return this.#quotaExhausted }
  get parkedCalls(): readonly BridgeParkedCall[] { return this.#parked }
  get awaitingToolResults(): boolean {
    return !this.#terminated && this.#roundEnded && this.#parked.some((call) => this.#bridge.hasPending(call.callId))
  }

  handleSessionUpdate(notification: SessionNotification): void {
    if (notification.sessionId !== this.sessionId || this.#terminated || this.#promptSettled) return
    this.#promptTimer?.touch()
    if (notification.update.sessionUpdate === 'usage_update') {
      const update = notification.update as { size?: number; used?: number }
      if (typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0) {
        this.#reportedUsage = true
      }
      this.#callbacks.onUsageUpdate?.(update.size, update.used)
      return
    }
    if (this.#roundEnded) {
      this.#deferred.push({ kind: 'update', update: notification.update })
      return
    }
    this.#applyUpdate(notification.update)
  }

  handleRequestPermission(request: RequestPermissionRequest): RequestPermissionResponse {
    if (request.sessionId !== this.sessionId || this.#terminated || this.#promptSettled) {
      this.#reportPermissionDiagnostic(request)
      return { outcome: { outcome: 'cancelled' } }
    }
    this.#promptTimer?.touch()
    const rejection = request.options.find((option) => option.kind === 'reject_once')
      ?? request.options.find((option) => option.kind === 'reject_always')
    const handoff = parsePermissionHandoff(request, {
      sessionId: this.sessionId,
      serverName: BRIDGE_MCP_SERVER_NAME,
      tools: this.#bridge.toolSchemas(this.bridgeOwner),
    })
    const allowance = request.options.find((option) => option.kind === 'allow_once')
    if (handoff && allowance) {
      if (this.#permissionIds.has(request.toolCall.toolCallId)) return { outcome: { outcome: 'cancelled' } }
      this.#permissionIds.add(request.toolCall.toolCallId)
      this.#reportArgumentIssues(handoff)
      this.#callbacks.onBridgePermission?.(handoff.name)
      return { outcome: { outcome: 'selected', optionId: allowance.optionId } }
    }
    this.#reportPermissionDiagnostic(request)
    this.#recordNativeRefusal('permission', 'session/request_permission')
    return rejection
      ? { outcome: { outcome: 'selected', optionId: rejection.optionId } }
      : { outcome: { outcome: 'cancelled' } }
  }

  handleUnexpectedNativeRequest(method: string): void {
    if (this.#terminated || this.#promptSettled) return
    this.#recordNativeRefusal('request', method)
  }

  handleParkedCall(call: BridgeParkedCall): void {
    if (this.#terminated || this.#promptSettled) return
    this.#promptTimer?.touch()
    if (this.#oneShot) {
      this.#fail({
        code: AGY_TURN_ERROR.NATIVE_ACTIVITY_REFUSED,
        message: 'Одноразовый служебный запрос (заголовок/сжатие) не может вызывать инструменты — вызов отклонён',
      })
      return
    }
    if (this.#roundEnded) {
      this.#deferred.push({ kind: 'call', call })
      return
    }
    this.#acceptParkedCall(call)
  }

  startPrompt(prompt: PromptContent, signal?: AbortSignal): void {
    this.#promptStarted = true
    if (signal) this.#attachAbort(signal)
    if (this.#terminated) return
    const response = this.#link.prompt(
      { sessionId: this.sessionId, prompt },
      {
        timeoutMs: this.#promptTimeoutMs,
        onTimerControl: (control) => { this.#promptTimer = control },
      },
    )
    void this.#drive(response)
  }

  resume(signal?: AbortSignal): void {
    if (this.#terminated) return
    this.#roundEnded = false
    this.#producerDone = false
    this.#nextIndex = 0
    this.#open = undefined
    this.#roundTextParts = []
    this.#roundToolCallSeen = false
    this.#roundReasoningSeen = false
    this.#quotaExhausted = false
    this.#abortCleanup?.()
    this.#abortCleanup = undefined
    if (signal) this.#attachAbort(signal)
    const deferred = this.#deferred
    this.#deferred = []
    for (const item of deferred) {
      if (this.#roundEnded || this.#terminated) {
        this.#deferred.push(item)
        continue
      }
      if (item.kind === 'update') this.#applyUpdate(item.update)
      else this.#acceptParkedCall(item.call)
    }
  }

  async deliverToolResults(results: readonly BridgeToolResult[]): Promise<void> {
    for (const result of results) {
      if (!this.#bridge.hasPending(result.callId)) {
        throw new Error(`${AGY_TURN_ERROR.NO_PENDING_TOOL_CALL}: в текущем ходе нет ожидающего вызова инструмента ${result.callId}`)
      }
    }
    await this.#bridge.deliverResults(results)
    this.#promptTimer?.resume()
  }

  abort(reason: string): void {
    if (this.#terminated) return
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
    if (this.#parkTimer) {
      clearTimeout(this.#parkTimer)
      this.#parkTimer = undefined
    }
    this.#promptTimer = undefined
    this.#abortCleanup?.()
    this.#abortCleanup = undefined
  }

  finishRound(usage?: TokenUsage): void {
    if (this.#roundEnded) return
    this.#roundEnded = true
    this.closeOpenBlock()
    if (usage) this.#push({ type: 'usage', usage })
    this.#push({ type: 'finish', reason: this.#resolveFinish() })
    this.#producerDone = true
    this.#wake()
    if (this.#parkTimer) clearTimeout(this.#parkTimer)
    this.#parkTimer = undefined
    if (this.#promptSettled) this.dispose()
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
      this.finishRound()
    }, this.#parkSettleMs)
  }

  #recordNativeRefusal(kind: 'permission' | 'request', detail: string): void {
    this.#nativeRefusals += 1
    this.#callbacks.onNativeRefusal?.({ kind, detail, count: this.#nativeRefusals })
  }

  #reportPermissionDiagnostic(request: RequestPermissionRequest): void {
    this.#callbacks.onPermissionDiagnostic?.(describePermissionRequest(request, {
      sessionId: this.sessionId,
      serverName: BRIDGE_MCP_SERVER_NAME,
      toolNames: this.#bridge.toolNames(this.bridgeOwner),
    }))
  }

  #reportArgumentIssues(handoff: { name: string; arguments: string }): void {
    if (!this.#callbacks.onArgumentIssues) return
    const tool = this.#bridge.toolSchemas(this.bridgeOwner).find((item) => item.name === handoff.name)
    if (!tool) return
    let args: unknown
    try { args = JSON.parse(handoff.arguments) } catch { return }
    const { missing, unknown } = inspectToolArguments(tool, args)
    if (missing.length === 0 && unknown.length === 0) return
    this.#callbacks.onArgumentIssues({
      tool: handoff.name,
      missing: safeKeyNames(missing),
      unknown: safeKeyNames(unknown),
      unknownCount: unknown.length,
    })
  }

  async #drive(prompt: Promise<PromptResponse>): Promise<void> {
    try {
      const response = await prompt
      this.#markPromptSettled(response)
      this.#finishWith(response)
    } catch (error) {
      this.#markPromptSettled()
      if (isContextOverflowError(error)) {
        this.#fail(contextOverflowFailure(), true)
        return
      }
      const cleanQuotaError = isQuotaExhaustedError(error)
        && !this.#roundToolCallSeen
        && !this.#roundReasoningSeen
        && this.#roundTextParts.join('').trim() === ''
      if (cleanQuotaError) this.#quotaExhausted = true
      this.#fail({
        code: readErrorCode(error),
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      }, cleanQuotaError)
    }
  }

  #markPromptSettled(response?: PromptResponse): void {
    this.#promptSettled = true
    this.dispose()
    const waiters = this.#settledWaiters
    this.#settledWaiters = []
    for (const resolve of waiters) resolve()
    this.#callbacks.onPromptSettled?.(this, response)
  }

  #finishWith(response: PromptResponse): void {
    const reason = this.#mapStopReason(response.stopReason)
    if (reason) {
      this.#fail(reason, true)
      return
    }
    if (response.stopReason === 'end_turn' && !this.#hasOutput) {
      if (this.#nativeRefusals > 0) {
        this.#fail({
          code: AGY_TURN_ERROR.NATIVE_ACTIVITY_REFUSED,
          message: `Ход Antigravity ACP завершился пустым ответом после отклонения ${this.#nativeRefusals} запросов нативных возможностей или неопознанных разрешений инструментов`,
        }, true)
        return
      }
      this.#fail({
        code: AGY_TURN_ERROR.EMPTY_RESPONSE,
        message: 'Antigravity ACP завершил ход без видимого текста и вызовов инструментов; это не является успешным ответом',
      }, true)
      return
    }
    if (response.stopReason === 'end_turn') {
      const text = this.#roundTextParts.join('')
      if (!this.#roundToolCallSeen && !this.#roundReasoningSeen && isContextOverflowNotice(text)) {
        this.#fail(contextOverflowFailure(), true)
        return
      }
      const notice = describeUpstreamErrorNotice(text, this.#roundToolCallSeen)
      if (notice !== undefined) {
        // Повтор безопасен только для точного уведомления без признаков генерации или запроса инструментов.
        this.#executorRetrySafe = text.trim() === ACP_EXECUTOR_JSON_NOTICE
          && !this.#reportedUsage && response.usage == null
          && this.#permissionIds.size === 0 && !this.#toolCallSeen && this.#nativeRefusals === 0
        this.#quotaExhausted = isQuotaExhaustedNotice(text) && !this.#roundReasoningSeen
        this.#fail({ code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE, message: redactSensitiveText(notice) }, true)
        return
      }
    }
    // У ACP итоговая статистика охватывает все шаги prompt. При нескольких шагах нельзя
    // выдавать её за счётчики последнего запроса или подменять значением usage_update.used.
    this.finishRound(this.#parked.length || this.#toolCallSeen ? undefined : normalizeAcpUsage(response.usage))
  }

  #mapStopReason(stopReason: StopReason): LlmFailure | undefined {
    if (this.#failure) return this.#failure
    switch (stopReason) {
      case 'end_turn':
        return undefined
      case 'refusal':
        return { code: AGY_TURN_ERROR.REFUSED, message: 'Агент Antigravity ACP отклонил запрос в этом ходе (stopReason=refusal)' }
      case 'cancelled':
        return { code: AGY_TURN_UNEXPECTED, message: 'Агент Antigravity ACP отменил ход без запроса отмены со стороны клиента (stopReason=cancelled)' }
      case 'max_tokens':
      case 'max_turn_requests':
        this.#truncated = true
        return undefined
      default:
        return { code: AGY_TURN_UNEXPECTED, message: `Antigravity ACP вернул неизвестный stopReason: ${String(stopReason)}` }
    }
  }

  #fail(failure: LlmFailure, clean = false): void {
    if (this.#failure) return
    this.#failure = failure
    this.finishRound()
    this.dispose()
    this.#deferred = []
    this.#terminated = true
    if (!this.#promptSettled) void this.#link.cancel(this.sessionId).catch(() => undefined)
    this.#callbacks.onTerminate(failure.message, {
      ...(clean ? { clean: true } : {}),
      ...(this.#aborted ? { aborted: true } : {}),
    })
  }

  #resolveFinish(): FinishChunk['reason'] {
    if (this.#failure) {
      return this.#aborted
        ? { kind: 'aborted', failure: this.#failure }
        : { kind: 'error', failure: this.#failure }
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
      case 'tool_call_update':
        this.#toolCallSeen = true
        this.#roundToolCallSeen = true
        return
      default:
        return
    }
  }

  #appendText(blockType: 'text' | 'reasoning', messageId: string | undefined, content: unknown): void {
    if (content && typeof content === 'object' && 'type' in content && content.type !== 'text') {
      this.#fail({ code: 'AGY_UNSUPPORTED_CONTENT', message: 'ACP вернул нетекстовое содержимое, которое текущий канал вывода DSH пока не умеет сохранять' })
      return
    }
    const text = renderContentText(content)
    if (text === undefined) return
    if (blockType === 'text') this.#roundTextParts.push(text)
    if (blockType === 'text' && text.trim().length > 0) this.#hasOutput = true
    if (blockType === 'reasoning' && text.trim().length > 0) this.#roundReasoningSeen = true
    if (this.#open && (this.#open.blockType !== blockType || this.#open.messageId !== messageId)) {
      this.closeOpenBlock()
    }
    if (!this.#open) {
      this.#open = { index: this.#nextIndex++, blockType, messageId, parts: [] }
      this.#push({ type: 'block-start', index: this.#open.index, blockType })
    }
    this.#open.parts.push(text)
    this.#push(blockType === 'text'
      ? { type: 'text-delta', index: this.#open.index, text }
      : { type: 'reasoning-delta', index: this.#open.index, text })
  }

  #emitToolCallBlock(call: BridgeParkedCall): void {
    this.#hasOutput = true
    this.#toolCallSeen = true
    this.#roundToolCallSeen = true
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

const UPSTREAM_STATUS_NOTICE_RE = /^\s*⚠\s+([A-Z][A-Z0-9_]*)\s+\(code\s+(\d{3})\)\s*:\s*([^\n]*?)\s*$/
const QUOTA_EXHAUSTED_STATUSES = new Set(['RESOURCE_EXHAUSTED', 'QUOTA_EXHAUSTED', 'RATE_LIMIT_EXCEEDED'])

// В дополнение к DSH распознаём явный лимит входа Gemini и численный отказ Claude.
function exceedsContext(detail: string): boolean {
  return isContextWindowExceededError(detail)
    || /\binput token count\s*(?:\([\d,]+\))?\s*exceeds the maximum number of tokens allowed\b/i.test(detail)
    || /\bprompt is too long:\s*[\d,]+ tokens?\s*>\s*[\d,]+ maximum\b/i.test(detail)
}

// Анализируем только служебные ошибки, а не произвольный текст ответа или исходный промпт.
function isContextOverflowNotice(text: string): boolean {
  const notice = UPSTREAM_STATUS_NOTICE_RE.exec(text)
  if (notice) return notice[2] !== '429' && exceedsContext(`${notice[1]} ${notice[3]}`)
  return /^\s*Agent execution error:\s*[^\n]+\s*$/i.test(text) && exceedsContext(text)
}

// Не превращаем сбой авторизации, тайм-аут или 429 в сигнал для повторного сжатия.
export function isContextOverflowError(error: unknown): boolean {
  if (error instanceof AgentLinkError) {
    if (error.code !== AGY_LINK_ERROR.AGENT_REFUSED || error.jsonRpc?.code === -32000 || error.jsonRpc?.code === 429) return false
    if (error.jsonRpc) {
      const { message, data } = error.jsonRpc
      if (exceedsContext(message)) return true
      if (typeof data === 'string') return exceedsContext(data)
      if (data && typeof data === 'object') {
        const detail = 'error' in data ? data.error : data
        if (typeof detail === 'string') return exceedsContext(detail)
        if (detail && typeof detail === 'object') {
          const fields = detail as Record<string, unknown>
          return [fields.code, fields.type, fields.message, fields.status].some(v => typeof v === 'string' && exceedsContext(v))
        }
      }
      return false
    }
  }
  return error instanceof Error && (readErrorCode(error) === CONTEXT_WINDOW_EXCEEDED_CODE || exceedsContext(error.message))
}

// Машинный код включает штатное восстановление DSH, а текст не содержит фрагментов запроса.
export function contextOverflowFailure(): LlmFailure {
  return { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'Запрос превышает доступное окно контекста модели Antigravity ACP.' }
}

const QUOTA_EXHAUSTED_ERROR_RE = /\bRESOURCE_EXHAUSTED\b|\bQUOTA_EXHAUSTED\b|\bRATE_LIMIT_EXCEEDED\b|\b(?:http|status|code)\s*[:=]?\s*429\b|\b429\b[^\n]{0,80}(?:too many requests|resource_exhausted|quota|rate.?limit)|(?:quota|usage\s+limit|rate.?limit)[^\n]{0,80}(?:reached|exceeded|exhausted)/i

/**
 * Текстовые уведомления Antigravity об исчерпании квоты без HTTP-кода,
 * например:
 * - «⚠ Individual quota reached. Please upgrade your subscription… Resets in 4h4m33s.»
 * - «⚠ 5-hour third-party usage limit reached. Switch to Gemini models… Resets in 4h57m10s.»
 */
export const QUOTA_REACHED_PHRASES = [
  'individual quota reached',
  'quota reached',
  'quota exceeded',
  'quota exhausted',
  'usage limit reached',
  'usage limit exceeded',
  'rate limit reached',
  'rate limit exceeded',
] as const
const QUOTA_REACHED_NOTICE_RE = new RegExp(
  `^\\s*⚠\\s+(?:[^\\n.:]{0,60}\\b)?(?:${QUOTA_REACHED_PHRASES.map((p) => p.replace(/ /g, '\\s+')).join('|')})\\b[^\\n]*\\s*$`,
  'i',
)

/** Проверяет текстовое уведомление «⚠ … quota reached …» без HTTP-кода. */
export function isQuotaReachedTextNotice(text: string): boolean {
  return QUOTA_REACHED_NOTICE_RE.test(text)
}

/** Проверяет, является ли текстовое уведомление upstream ACP сообщением об исчерпании квоты (429 / RESOURCE_EXHAUSTED). */
export function isQuotaExhaustedNotice(text: string): boolean {
  if (isQuotaReachedTextNotice(text)) return true
  const match = UPSTREAM_STATUS_NOTICE_RE.exec(text)
  if (match === null) return false
  const status = match[1] ?? ''
  const code = match[2] ?? ''
  return code === '429' || QUOTA_EXHAUSTED_STATUSES.has(status)
}

/** Определяет, вызвана ли ошибка JSON-RPC / исключения исчерпанием квоты (429 / RESOURCE_EXHAUSTED). */
export function isQuotaExhaustedError(error: unknown): boolean {
  if (!error) return false
  const code = readErrorCode(error)
  if (
    code === AGY_LINK_ERROR.LINK_CLOSED
    || code === AGY_LINK_ERROR.REQUEST_TIMEOUT
    || code === AGY_TURN_ERROR.ABORTED
    || code === 'AGY_ACCOUNT_AUTH_REQUIRED'
  ) {
    return false
  }
  const parts: string[] = []
  if (error instanceof Error) parts.push(error.message)
  else parts.push(String(error))

  const jsonRpc = error instanceof AgentLinkError
    ? error.jsonRpc
    : (typeof error === 'object' && error !== null && 'jsonRpc' in error
      ? (error as { jsonRpc?: { code?: number; message?: string; data?: unknown } }).jsonRpc
      : undefined)
  if (jsonRpc) {
    if (jsonRpc.code === -32000) return false
    if (jsonRpc.code === 429) return true
    if (typeof jsonRpc.message === 'string') parts.push(jsonRpc.message)
    if (typeof jsonRpc.data === 'string') parts.push(jsonRpc.data)
    else if (jsonRpc.data !== undefined) {
      try { parts.push(JSON.stringify(jsonRpc.data)) } catch { /* игнорируем несериализуемое поле */ }
    }
  }
  return QUOTA_EXHAUSTED_ERROR_RE.test(parts.join('\n'))
}

export function describeUpstreamErrorNotice(text: string, toolCallSeen: boolean): string | undefined {
  if (toolCallSeen) return undefined
  if (text.trim() === ACP_EXECUTOR_JSON_NOTICE) return `Antigravity ACP не выполнил запрос. ${ACP_EXECUTOR_JSON_NOTICE}`
  if (/^\s*⚠\s+Verification Required\s*$/i.test(text)) {
    return 'Вышестоящий сервис Google Antigravity требует подтверждения аккаунта (Verification Required). '
      + 'Войдите в этот аккаунт Google в браузере или выполните повторный вход на вкладке «Аккаунты».'
  }
  if (isQuotaReachedTextNotice(text)) {
    const detail = text.trim().replace(/^⚠\s*/, '')
    return `Квота аккаунта Antigravity исчерпана: ${detail.length > 240 ? `${detail.slice(0, 240)}…` : detail} `
      + 'Добавьте или выберите другой аккаунт на вкладке «Аккаунты», либо выберите модель другой группы квоты.'
  }
  const match = UPSTREAM_STATUS_NOTICE_RE.exec(text)
  if (match === null) return undefined
  const status = match[1] ?? ''
  const code = match[2] ?? ''
  const rawDetail = match[3] ?? ''
  const detail = rawDetail.length > 200 ? `${rawDetail.slice(0, 200)}…` : rawDetail
  return `Вышестоящий сервис завершил ход с ошибкой ${status} (HTTP ${code}), вернув только уведомление: ${detail}. `
    + 'Сбой сервиса был возвращён агентом как обычный текст, полезного ответа нет; проверьте инструкции или повторите попытку позже.'
}

function readErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') return error.code
  return AGY_TURN_UNEXPECTED
}

function renderContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (content && typeof content === 'object' && 'type' in content) {
    const block = content as { type: string; text?: unknown }
    if (block.type === 'text' && typeof block.text === 'string') return block.text
  }
  return undefined
}
