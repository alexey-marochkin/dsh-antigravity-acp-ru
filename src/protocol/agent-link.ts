/**
 * ACP v1 stdio 客户端链接层（原创实现）。
 *
 * 以官方 `@agentclientprotocol/sdk` 的纯类型契约（`Stream`、JSON-RPC 消息类型与
 * schema 类型）为基础，配合 `agent-stream.ts` 的原生有界 NDJSON 流实现，自写客户端侧的
 * 请求多路复用、超时/取消、通知分发与协议方法封装。SDK 1.4.0 仅保留为编译期类型依赖，
 * 零运行时开销。
 *
 * 进程启动不在此文件内触碰 child_process：stdio 通道由调用方注入
 * （生产路径经宿主注入的 ctx.subprocess，测试路径注入 fake 双向流）。
 */
import { isRecord } from '../core/guards.js'
import type {
  AgentLinkHandlers,
  AgentLinkOptions,
  AgentLinkRequestOptions,
  AnyMessage,
  AnyNotification,
  AnyRequest,
  AnyResponse,
  CancelNotification,
  ForkSessionRequest,
  ForkSessionResponse,
  Implementation,
  InitializeRequest,
  InitializeResponse,
  JsonRpcId,
  JsonRpcMalformedFrame,
  JsonRpcResponseWire,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  RequestTimerControl,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionNotification,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
  Stream,
} from './acp-types.js'
import {
  AGY_LINK_ERROR,
  AgentLinkError,
  HISTORY_AGENT_VERSION,
  PROTOCOL_VERSION,
  safeMessagePreview,
} from './acp-types.js'

export * from './acp-types.js'
export {
  ACP_MAX_FRAME_BYTES,
  agentStreamFromSubprocess,
  boundedFrameStream,
  createFrameLimitError,
  launchAcpAgent,
  officialAgentEnv,
} from './agent-stream.js'

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | undefined
  method: string
  paused: boolean
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
const DEFAULT_CLOSE_TIMEOUT_MS = 250

/** 创建不阻塞事件循环退出的定时器。 */
function startUnrefTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(callback, delayMs)
  timer.unref?.()
  return timer
}

async function settleSilently(action: () => unknown): Promise<void> {
  try {
    await action()
  } catch {
    // 关闭阶段忽略底层流已关闭/已锁定的清理错误。
  }
}

/**
 * ACP v1 客户端链接。生命周期：new AgentLink({ stream }) → start() →
 * initialize() → 会话方法 … → close() / `await using`。
 */
export class AgentLink implements AsyncDisposable {
  readonly history: AgentLinkOptions['history']
  #stream: Stream
  #clientInfo?: Implementation
  #requestTimeoutMs: number
  #handshakeTimeoutMs: number
  #handlers: AgentLinkHandlers
  #closeTimeoutMs: number
  #closePromise?: Promise<void>

  #pending = new Map<JsonRpcId, PendingEntry>()
  #nextId = 1
  #closed = false
  #pumpPromise?: Promise<void>
  #initialized = false
  #initializeResponse?: InitializeResponse
  #boundSessionId: string | undefined
  /** 出站单例 writer：并发 #write 复用同一个 writer，避免重复 getWriter 撞锁。 */
  #writer?: WritableStreamDefaultWriter<AnyMessage>
  /** 入站单例 reader；close 时 cancel，保证 pump 可结束、close 可完成。 */
  #reader?: ReadableStreamDefaultReader<AnyMessage>

  constructor(options: AgentLinkOptions) {
    this.history = options.history
    this.#stream = options.stream
    this.#clientInfo = options.clientInfo
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.#handlers = options.handlers ? { ...options.handlers } : {}
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS
  }

  /** 链路是否已关闭（主动 close 或对端断流会置位）；已关闭的链路不可复用。 */
  get closed(): boolean {
    return this.#closed
  }

  /** 补齐或更新入站回调（共享链路复用时确保 adapter 回调挂载生效）。 */
  setHandlers(handlers: AgentLinkHandlers): void {
    this.#handlers = {
      ...this.#handlers,
      ...(handlers.onSessionUpdate ? { onSessionUpdate: handlers.onSessionUpdate } : {}),
      ...(handlers.onRequestPermission ? { onRequestPermission: handlers.onRequestPermission } : {}),
      ...(handlers.onUnexpectedAgentRequest ? { onUnexpectedAgentRequest: handlers.onUnexpectedAgentRequest } : {}),
      ...(handlers.onProtocolViolation ? { onProtocolViolation: handlers.onProtocolViolation } : {}),
    }
  }

  /** 是否已完成 initialize。 */
  get initialized(): boolean {
    return this.#initialized
  }

  /** 最近一次 session/new 或 session/fork 保存的会话 id；未创建时为 undefined。 */
  get sessionId(): string | undefined {
    return this.#boundSessionId
  }

  /** 保存的 initialize 响应，供目录/能力观察读取且无需重发 initialize。 */
  get initializeResponse(): InitializeResponse | undefined {
    return this.#initializeResponse
  }

  /** 启动入站消息泵。已关闭或重复调用无副作用。 */
  start(): void {
    if (this.#closed) return
    this.#pumpPromise ??= this.#pump()
  }

  async #pump(): Promise<void> {
    const reader = this.#stream.readable.getReader()
    this.#reader = reader
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        this.#route(value)
      }
    } catch (error) {
      // 本模块自己抛出的协议错误（例如单帧超限）保留原错误码与说明：把
      // 「对端吐了 64 MiB 以上的单帧」显示成通用的「链接关闭」会丢掉诊断。
      this.#rejectAllPending(
        error instanceof AgentLinkError
          ? error
          : new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 流读取失败，链接关闭', { cause: error }),
      )
    } finally {
      this.#reader = undefined
      try {
        reader.releaseLock()
      } catch {
        // 流已取消/释放时忽略重复 releaseLock。
      }
      this.#closed = true
      this.#rejectAllPending(new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 链路已关闭'))
    }
  }

  #route(message: unknown): void {
    if (!isRecord(message)) {
      this.#reportProtocolViolation(`无法路由的 JSON-RPC 消息: ${safeMessagePreview(message)}`)
      return
    }
    if (typeof message.method === 'string') {
      if ('id' in message && message.id !== undefined) {
        void this.#routeInboundRequest(message as unknown as AnyRequest).catch(() => undefined)
      } else {
        this.#routeNotification(message as unknown as AnyNotification)
      }
      return
    }
    if ('id' in message && ('result' in message || 'error' in message)) {
      this.#routeResponse(message as unknown as AnyResponse)
      return
    }
    // 带 id 却没有 result/error：命中在途请求时立即按协议违规拒绝，避免白等超时。
    const malformedId = (message as JsonRpcMalformedFrame).id
    if (malformedId !== undefined && malformedId !== null) {
      const entry = this.#takePendingEntry(malformedId)
      if (entry) {
        entry.reject(
          new AgentLinkError(
            AGY_LINK_ERROR.PROTOCOL_VIOLATION,
            `ACP 响应缺少 result/error (${entry.method}): ${safeMessagePreview(message)}`,
          ),
        )
        return
      }
    }
    // 单条畸形消息只留痕并丢弃，不据此判死整条链路。
    this.#reportProtocolViolation(`无法路由的 JSON-RPC 消息: ${safeMessagePreview(message)}`)
  }

  #reportProtocolViolation(detail: string): void {
    try {
      this.#handlers.onProtocolViolation?.(detail)
    } catch {
      // 留痕回调失败不影响丢弃该帧与在途请求。
    }
  }

  async #routeInboundRequest(request: AnyRequest): Promise<void> {
    if (request.method === 'session/request_permission') {
      const handler = this.#handlers.onRequestPermission
      if (!handler) {
        await this.#write({
          jsonrpc: '2.0',
          id: request.id,
          error: {
            code: -32601,
            message: `本客户端未注册 session/request_permission 处理器（${AGY_LINK_ERROR.NOT_INITIALIZED}）`,
          },
        }).catch(() => undefined)
        return
      }
      try {
        const outcome = await handler(request.params as RequestPermissionRequest)
        if (this.#closed) return
        await this.#write({ jsonrpc: '2.0', id: request.id, result: outcome })
      } catch (cause) {
        if (this.#closed) return
        await this.#write({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32603, message: cause instanceof Error ? cause.message : String(cause) },
        }).catch(() => undefined)
      }
      return
    }
    // 其余 agent→client 方法未实现，先旁路回调观测点再回标准 method-not-found。
    try {
      await this.#handlers.onUnexpectedAgentRequest?.(request.method, request)
    } catch {
      // 仅旁路观测；照旧回 method-not-found。
    }
    if (this.#closed) return
    await this.#write({
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32601, message: `未实现的入站请求方法: ${request.method}` },
    }).catch(() => undefined)
  }

  #routeNotification(notification: AnyNotification): void {
    if (notification.method !== 'session/update') return
    const handler = this.#handlers.onSessionUpdate
    if (!handler) return
    // 隔离同步抛错与异步 reject，防止单条通知处理异常破坏链路或触发 unhandledRejection。
    try {
      const outcome = handler(notification.params as SessionNotification)
      if (outcome) void Promise.resolve(outcome).catch(() => undefined)
    } catch {
      // 单条通知处理失败不影响后续消息与在途请求。
    }
  }

  #routeResponse(response: AnyResponse): void {
    const wire = response as unknown as JsonRpcResponseWire
    const entry = this.#takePendingEntry(wire.id)
    if (!entry) return
    const failure = wire.error
    if (failure !== undefined && failure !== null) {
      const code = isRecord(failure) && typeof failure.code === 'number' ? failure.code : -32603
      const message =
        isRecord(failure) && typeof failure.message === 'string' ? failure.message : safeMessagePreview(failure)
      const data = isRecord(failure) ? failure.data : failure
      entry.reject(
        new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, `ACP 请求被拒绝 (${entry.method}): ${message}`, {
          jsonRpc: { code, message, data },
        }),
      )
      return
    }
    entry.resolve(wire.result)
  }

  #takePendingEntry(id: JsonRpcId): PendingEntry | undefined {
    const entry = this.#pending.get(id)
    if (!entry) return undefined
    this.#pending.delete(id)
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    return entry
  }

  #rejectAllPending(error: AgentLinkError): void {
    const entries = Array.from(this.#pending.values())
    this.#pending.clear()
    for (const entry of entries) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer)
        entry.timer = undefined
      }
      entry.reject(error)
    }
  }

  async #write(message: AnyMessage): Promise<void> {
    if (this.#closed) {
      throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 链路已关闭，无法写出消息')
    }
    // 单例 writer：WritableStream 只允许一个 writer，并发写必须复用。
    this.#writer ??= this.#stream.writable.getWriter()
    await this.#writer.write(message)
  }

  /** 发出一次请求并等待关联响应；超时同时发出协作式取消通知。 */
  async request<Response = unknown>(
    method: string,
    params: unknown,
    options: AgentLinkRequestOptions = {},
  ): Promise<Response> {
    if (this.#closed) {
      throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, `ACP 链路已关闭，无法发起请求 ${method}`)
    }
    if (options.signal?.aborted) {
      throw new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `ACP 请求被中止: ${method}`, {
        cause: options.signal.reason,
      })
    }
    const id: JsonRpcId = this.#nextId++
    const timeoutMs = options.timeoutMs ?? this.#requestTimeoutMs
    let timerControl: RequestTimerControl | undefined
    const pending = new Promise<Response>((resolve, reject) => {
      const onTimeout = (): void => {
        const current = this.#takePendingEntry(id)
        if (!current) return
        // 协作式取消：JSON-RPC 标准的 $/cancel_request 通知（尽力而为）。
        void this.#write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } }).catch(
          () => undefined,
        )
        reject(new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `ACP 请求超时（${timeoutMs}ms）: ${method}`))
      }
      const entry: PendingEntry = {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: startUnrefTimer(onTimeout, timeoutMs),
        method,
        paused: false,
      }
      this.#pending.set(id, entry)
      const arm = (): void => {
        if (this.#closed || !this.#pending.has(id)) return
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        entry.timer = startUnrefTimer(onTimeout, timeoutMs)
      }
      timerControl = {
        touch: () => {
          if (this.#closed || entry.paused || !this.#pending.has(id)) return
          arm()
        },
        pause: () => {
          if (!this.#pending.has(id)) return
          entry.paused = true
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
            entry.timer = undefined
          }
        },
        resume: () => {
          if (this.#closed || !this.#pending.has(id)) return
          entry.paused = false
          arm()
        },
      }
    })
    // 写失败路径不会 await 这个 promise：先挂 no-op 处理器避免 unhandledRejection。
    void pending.catch(() => undefined)
    try {
      if (timerControl) options.onTimerControl?.(timerControl)
    } catch (error) {
      this.#takePendingEntry(id)
      throw error
    }
    if (options.signal?.aborted) {
      this.#takePendingEntry(id)
      throw new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `ACP 请求被中止: ${method}`, {
        cause: options.signal.reason,
      })
    }
    let writeCompleted = false
    let writeFailed = false
    let abortedByCaller = false
    let raceSettled = false
    const abortHandler = (): void => {
      const entry = this.#takePendingEntry(id)
      if (!entry) return
      abortedByCaller = true
      void this.#write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } }).catch(() => undefined)
      entry.reject(
        new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `ACP 请求被中止: ${method}`, {
          cause: options.signal?.reason,
        }),
      )
    }
    options.signal?.addEventListener('abort', abortHandler, { once: true })
    try {
      const sent = this.#write({ jsonrpc: '2.0', id, method, params }).then(
        () => {
          writeCompleted = true
          return pending
        },
        (writeError) => {
          writeFailed = true
          // 若 request() 已先因调用方 abort 结束，则在写失败真正发生时补关已损坏链路；
          // 否则交由 catch 块关闭，避免 #rejectAllPending 抢先覆盖原始 writeError。
          if (raceSettled) void this.close()
          throw writeError
        },
      )
      void sent.catch(() => undefined)
      // 响应 deadline 同时覆盖管道 backpressure；不能先无限等待 write。
      return await Promise.race([sent, pending])
    } catch (error) {
      raceSettled = true
      const answeredByPeer =
        error instanceof AgentLinkError &&
        (error.code === AGY_LINK_ERROR.AGENT_REFUSED || error.code === AGY_LINK_ERROR.PROTOCOL_VIOLATION)
      // 调用方单方 abort 时，ndJsonStream 按整行原子串行写出，不会破坏帧边界；
      // 仅在写出自身 reject 或非调用方中止（如超时）导致写出未完成时才关闭整条共享链路。
      const cancelledByCaller = abortedByCaller || options.signal?.aborted === true
      if (writeFailed || (!writeCompleted && !answeredByPeer && !cancelledByCaller)) void this.close()
      this.#takePendingEntry(id)
      throw error
    } finally {
      options.signal?.removeEventListener('abort', abortHandler)
    }
  }

  /** 发出一条通知（无 id、无响应）。 */
  async notify(method: string, params: unknown): Promise<void> {
    await this.#write({ jsonrpc: '2.0', method, params })
  }

  /**
   * 握手：initialize。请求携带协议版本与客户端信息；握手专用超时触发
   * AGY_HANDSHAKE_TIMEOUT（区别于普通请求超时码）。
   */
  async initialize(params: Partial<InitializeRequest> = {}): Promise<InitializeResponse> {
    try {
      const response = await this.request<InitializeResponse>(
        'initialize',
        {
          protocolVersion: params.protocolVersion ?? PROTOCOL_VERSION,
          clientInfo: params.clientInfo ?? this.#clientInfo,
          ...params,
        },
        { timeoutMs: this.#handshakeTimeoutMs },
      )
      if (!response || response.protocolVersion !== PROTOCOL_VERSION) {
        void this.close()
        throw new AgentLinkError(
          AGY_LINK_ERROR.INCOMPATIBLE_PROTOCOL,
          `ACP 协议版本不兼容：客户端仅支持 ${PROTOCOL_VERSION}，服务端未返回相同版本`,
        )
      }
      this.#initialized = true
      this.#initializeResponse = response
      return response
    } catch (error) {
      if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.REQUEST_TIMEOUT) {
        throw new AgentLinkError(
          AGY_LINK_ERROR.HANDSHAKE_TIMEOUT,
          `ACP initialize 握手超时（${this.#handshakeTimeoutMs}ms）`,
          { cause: error },
        )
      }
      throw error
    }
  }

  /** 创建会话并保存会话 id。 */
  async newSession(request: NewSessionRequest, options?: AgentLinkRequestOptions): Promise<NewSessionResponse> {
    this.#requireInitialized('session/new')
    this.#assertMcpCapabilities(request.mcpServers)
    const response = await this.request<NewSessionResponse>('session/new', request, options)
    this.#boundSessionId = response.sessionId
    return response
  }

  /** 设置会话配置选项（configId/value 形状按 ACP v1 schema）。 */
  async setConfigOption(
    params: SetSessionConfigOptionRequest,
    options?: AgentLinkRequestOptions,
  ): Promise<SetSessionConfigOptionResponse> {
    this.#requireInitialized('session/set_config_option')
    return this.request<SetSessionConfigOptionResponse>('session/set_config_option', params, options)
  }

  /**
   * `_meta.antigravity.systemPrompt.append`：agent 是否接受通过 `session/new._meta`
   * 追加客户端 system prompt。
   */
  supportsSystemPromptAppend(): boolean {
    const meta = this.#initializeResponse?.agentCapabilities?._meta
    if (!isRecord(meta) || !isRecord(meta.antigravity) || !isRecord(meta.antigravity.systemPrompt)) {
      return false
    }
    return meta.antigravity.systemPrompt.append === true
  }

  /** `sessionCapabilities.resume`：支持不重放历史的轻量会话恢复。 */
  supportsResumeSession(): boolean {
    const caps = this.#initializeResponse?.agentCapabilities
    if (!isRecord(caps) || !isRecord(caps.sessionCapabilities)) return false
    return isRecord(caps.sessionCapabilities.resume)
  }

  /** 轻量恢复已有会话（仅当 agent 声明 `sessionCapabilities.resume` 时可用）。 */
  async resumeSession(
    request: ResumeSessionRequest,
    options?: AgentLinkRequestOptions,
    verifyMissing = false,
  ): Promise<ResumeSessionResponse> {
    this.#requireInitialized('session/resume')
    if (!this.supportsResumeSession()) {
      throw new AgentLinkError(
        AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY,
        'ACP 服务端未声明 session/resume，无法轻量恢复会话',
      )
    }
    this.#assertMcpCapabilities(request.mcpServers)
    let response: ResumeSessionResponse
    try {
      response = await this.request<ResumeSessionResponse>('session/resume', request, options)
    } catch (error) {
      // -32603 сам по себе не означает потери сессии. Только по точной подсказке сервера
      // сверяем ту же сессию до начала хода. При успехе load не нужен ни новый чат, ни повтор.
      if (
        !verifyMissing ||
        this.#initializeResponse?.agentInfo?.version !== HISTORY_AGENT_VERSION ||
        this.#initializeResponse.agentCapabilities?.loadSession !== true ||
        !(error instanceof AgentLinkError) ||
        error.code !== AGY_LINK_ERROR.AGENT_REFUSED ||
        error.jsonRpc?.code !== -32603 ||
        error.jsonRpc.message !== `Failed to read session ${request.sessionId}; retry, or load it with session/load`
      )
        throw error
      response = await this.request<ResumeSessionResponse>('session/load', request, options)
    }
    this.#boundSessionId = request.sessionId
    return response
  }

  /** `sessionCapabilities.fork`：`agy 1.5.23+` 支持免重放会话分叉。 */
  supportsForkSession(): boolean {
    const caps = this.#initializeResponse?.agentCapabilities
    if (!isRecord(caps) || !isRecord(caps.sessionCapabilities)) return false
    return isRecord(caps.sessionCapabilities.fork)
  }

  /** 分叉已有会话（仅当 agent 声明 `sessionCapabilities.fork` 时可用）。 */
  async forkSession(request: ForkSessionRequest, options?: AgentLinkRequestOptions): Promise<ForkSessionResponse> {
    this.#requireInitialized('session/fork')
    if (!this.supportsForkSession()) {
      throw new AgentLinkError(
        AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY,
        'ACP 服务端未声明 session/fork，无法免重放分叉会话',
      )
    }
    this.#assertMcpCapabilities(request.mcpServers)
    const response = await this.request<ForkSessionResponse>('session/fork', request, options)
    // Временное ответвление очищается после сжатия. Никогда не передаём туда ID родителя.
    if (
      typeof response?.sessionId !== 'string' ||
      !response.sessionId.trim() ||
      response.sessionId.trim() === request.sessionId.trim()
    ) {
      throw new AgentLinkError(
        AGY_LINK_ERROR.PROTOCOL_VIOLATION,
        'ACP не вернул отдельный идентификатор для session/fork.',
      )
    }
    this.#boundSessionId = response.sessionId
    return response
  }

  /** 设置会话模式（default / accept-edits / auto / plan 由 agent 声明）。 */
  async setMode(request: SetSessionModeRequest, options?: AgentLinkRequestOptions): Promise<SetSessionModeResponse> {
    this.#requireInitialized('session/set_mode')
    return this.request<SetSessionModeResponse>('session/set_mode', request, options)
  }

  /** 关闭一个会话，释放 agent 侧状态；失败原样抛给调用方决定是否忽略。 */
  async closeSession(sessionId: string = this.#boundSessionId ?? '', options?: AgentLinkRequestOptions): Promise<void> {
    this.#requireInitialized('session/close')
    if (!sessionId) return
    await this.request('session/close', { sessionId }, options)
    if (this.#boundSessionId === sessionId) this.#boundSessionId = undefined
  }

  /** 发送一轮用户 prompt；响应包含 stopReason 和可选的回合总用量，流式内容走 session/update。 */
  async prompt(params: PromptRequest, options?: AgentLinkRequestOptions): Promise<PromptResponse> {
    this.#requireInitialized('session/prompt')
    const capabilities = this.#initializeResponse?.agentCapabilities?.promptCapabilities
    for (const content of params.prompt) {
      const unsupported =
        content.type === 'image'
          ? capabilities?.image !== true
          : content.type === 'audio'
            ? capabilities?.audio !== true
            : content.type === 'resource'
              ? capabilities?.embeddedContext !== true
              : false
      if (unsupported) {
        throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, `ACP 服务端未声明 ${content.type} 输入支持`)
      }
    }
    return this.request<PromptResponse>('session/prompt', params, options)
  }

  /** 取消会话当前回合（通知，无响应）。 */
  async cancel(sessionId: string = this.#boundSessionId ?? ''): Promise<void> {
    const payload: CancelNotification = { sessionId }
    await this.notify('session/cancel', payload)
  }

  #requireInitialized(operation: string): void {
    if (!this.#initialized) {
      throw new AgentLinkError(AGY_LINK_ERROR.NOT_INITIALIZED, `调用 ${operation} 前必须先完成 initialize`)
    }
  }

  /**
   * 校验客户端拟挂载的 HTTP / SSE MCP Server 是否被对端明确拒绝。
   * 仅在服务端明确返回 `http: false` / `sse: false` 时拦截，兼容未显式声明该字段的版本。
   */
  #assertMcpCapabilities(mcpServers: NewSessionRequest['mcpServers'] | ForkSessionRequest['mcpServers']): void {
    const mcpCapabilities = this.#initializeResponse?.agentCapabilities?.mcpCapabilities
    for (const server of mcpServers ?? []) {
      if ('type' in server && server.type === 'http' && mcpCapabilities?.http === false) {
        throw new AgentLinkError(
          AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY,
          'ACP 服务端声明不支持 HTTP MCP，无法安全接入 DSH 工具',
        )
      }
      if ('type' in server && server.type === 'sse' && mcpCapabilities?.sse === false) {
        throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'ACP 服务端声明不支持 SSE MCP')
      }
    }
  }

  /** 关闭链接：拒绝所有在途请求、关闭出站流、等待入站泵结束。幂等。 */
  async close(): Promise<void> {
    this.#closePromise ??= this.#closeBounded()
    return this.#closePromise
  }

  /** 支持 `await using link = new AgentLink(...)` 自动释放链路。 */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  async #closeBounded(): Promise<void> {
    this.#closed = true
    this.#rejectAllPending(new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'ACP 链路已关闭'))
    const writer = this.#writer
    this.#writer = undefined
    const closing = Promise.allSettled([
      settleSilently(() => this.#reader?.cancel()),
      settleSilently(() => (writer ? writer.close() : this.#stream.writable.close())),
      settleSilently(() => this.#pumpPromise),
    ])
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        closing,
        new Promise<void>((resolve) => {
          timer = startUnrefTimer(resolve, this.#closeTimeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
