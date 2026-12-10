/**
 * ACP v1 stdio 客户端链接层（原创实现）。
 *
 * 以官方 `@agentclientprotocol/sdk` 的 transport 原语（`ndJsonStream`、
 * `Stream`、JSON-RPC 消息类型与 schema 类型）为基础，自写客户端侧的
 * 请求多路复用、超时/取消、通知分发与协议方法封装。SDK 1.4.0 的高层
 * `ClientApp` 面向一次性 `connectWith` 工作流，不适合长生命周期 adapter，
 * 因此不复用其连接编排，仅用其帧协议原语与类型。
 *
 * 进程启动不在此文件内触碰 child_process：stdio 通道由调用方注入
 * （生产路径经宿主注入的 ctx.subprocess，测试路径注入 fake 双向流）。
 */
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Writable, Readable } from 'node:stream'
import { PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'
import type {
  AnyMessage,
  AnyNotification,
  AnyRequest,
  AnyResponse,
  AuthMethodId,
  AuthenticateResponse,
  CancelNotification,
  Implementation,
  InitializeRequest,
  InitializeResponse,
  JsonRpcId,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionNotification,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
  Stream,
} from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { ProxySettings } from '../runtime/proxy.js'
import { buildSubprocessEnv } from '../runtime/process-env.js'

/** 本包原创协议层错误码（AGY_* 前缀命名体系）。 */
export const AGY_LINK_ERROR = {
  /** 子进程启动失败或 stdio 形状不符合预期。 */
  LAUNCH_FAILED: 'AGY_LAUNCH_FAILED',
  /** initialize 握手超时。 */
  HANDSHAKE_TIMEOUT: 'AGY_HANDSHAKE_TIMEOUT',
  /** 普通请求等待响应超时。 */
  REQUEST_TIMEOUT: 'AGY_REQUEST_TIMEOUT',
  /** authenticate 等待人工授权超时（与普通请求超时区分，便于诊断与重试策略）。 */
  AUTH_TIMEOUT: 'AGY_AUTH_TIMEOUT',
  /** 链接已关闭后再发起请求，或链接对端断开。 */
  LINK_CLOSED: 'AGY_LINK_CLOSED',
  /**
   * 收到无法路由/结构非法的消息。
   *
   * 单帧畸形只丢弃并通过 `onProtocolViolation` 留痕，不再以此码关闭链路；
   * 保留该码供诊断与既有调用方识别语义。
   */
  PROTOCOL_VIOLATION: 'AGY_PROTOCOL_VIOLATION',
  /** 对端以 JSON-RPC error 显式拒绝。 */
  AGENT_REFUSED: 'AGY_AGENT_REFUSED',
  /** 未完成 initialize 就调用会话方法。 */
  NOT_INITIALIZED: 'AGY_NOT_INITIALIZED',
  INCOMPATIBLE_PROTOCOL: 'AGY_INCOMPATIBLE_PROTOCOL',
  UNSUPPORTED_CAPABILITY: 'AGY_UNSUPPORTED_CAPABILITY',
} as const

export class AgentLinkError extends Error {
  /** AGY_* 机器错误码。 */
  public readonly code: string
  /** 对端返回的 JSON-RPC 错误细节（AGY_AGENT_REFUSED 时存在）。 */
  public readonly jsonRpc?: { code: number; message: string; data?: unknown }

  constructor(code: string, message: string, options?: { cause?: unknown; jsonRpc?: { code: number; message: string; data?: unknown } }) {
    super(message, options)
    this.name = 'AgentLinkError'
    this.code = code
    this.jsonRpc = options?.jsonRpc
  }
}

export interface AgentLinkHandlers {
  /**
   * `session/update` 通知回调（流式 chunk、工具调用、计划等）。
   * 上层在此挂点上把 ACP 更新映射为 DSH StreamChunk。
   */
  onSessionUpdate?(notification: SessionNotification): void | Promise<void>
  /**
   * `session/request_permission` 入站请求处理（agent 请用户授权工具调用）。
   * 返回值作为响应发回 agent。
   */
  onRequestPermission?(request: RequestPermissionRequest): Promise<RequestPermissionResponse> | RequestPermissionResponse
  /**
   * 其余 agent→client 方法（`fs/*`、`terminal/*`、`session/create_elicitation` 等，
   * 即 clientCapabilities 未声明支持的原生能力）的入站观测点。没有注册该回调时按原样回
   * method-not-found；注册后先回调再照旧回错误响应，便于上层在同一次交互里记录
   * 「非预期原生活动」并终止回合。
   */
  onUnexpectedAgentRequest?(method: string, request: AnyRequest): void | Promise<void>
  /**
   * 收到无法路由的 JSON-RPC 消息（对端 bug 或版本漂移）。
   *
   * 该帧被丢弃，链路与在途请求都不受影响；回调只用于留痕。
   */
  onProtocolViolation?(detail: string): void
}

export interface AgentLinkOptions {
  /** Обрабатывает отказ авторизации без интерактивного входа и без повтора исходного RPC. */
  onAuthRequired?: () => Promise<never>
  /** 已连接的 JSON-RPC 双向流（可来自子进程 stdio 或测试 fake）。 */
  stream: Stream
  /** initialize 时上报的客户端信息。 */
  clientInfo?: Implementation
  /** 单请求默认超时（毫秒）。 */
  requestTimeoutMs?: number
  /** initialize 握手专用超时（毫秒）。 */
  handshakeTimeoutMs?: number
  /**
   * authenticate 专用超时（毫秒）。官方 personal OAuth 认证需要人工在浏览器里
   * 完成授权，普通请求超时（默认 30s）会把正常登录直接判死，因此单列一档。
   */
  authTimeoutMs?: number
  handlers?: AgentLinkHandlers
  /** 关闭仅等待有界时间；进程回收仍由宿主负责。 */
  closeTimeoutMs?: number
}

/** 在途请求的活跃超时控制器：用于长耗时流式 RPC（如 session/prompt）按进展续期与等待工具期间暂停。 */
export interface RequestTimerControl {
  /** 收到对端进展时重置超时计时（暂停期间无操作）。 */
  touch(): void
  /** 等待宿主执行工具期间暂停超时计时。 */
  pause(): void
  /** 工具结果回喂对端后恢复超时计时并从头起算。 */
  resume(): void
}

export interface AgentLinkRequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
  /** 请求登记后立即同步回调，提供活跃续期/暂停控制器。 */
  onTimerControl?: (control: RequestTimerControl) => void
}

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: ReturnType<typeof setTimeout> | undefined
  method: string
  paused: boolean
}

/** 官方 personal OAuth 认证方法 id（ACP v1 规范约定的固定值）。 */
export const OAUTH_PERSONAL_AUTH_METHOD: AuthMethodId = 'oauth-personal'

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000
/** 认证默认上限：人工点浏览器授权的时间尺度，与普通请求超时分开。 */
const DEFAULT_AUTH_TIMEOUT_MS = 5 * 60_000

/**
 * 畸形帧的诊断预览：只用于定位，不进入模型上下文。
 *
 * 截断长度并压成单行，避免把一条超大/多行的坏消息整段写进日志。
 * 环形引用等序列化异常也在这里兜住。
 */
function safeMessagePreview(message: unknown): string {
  try {
    return JSON.stringify(message).slice(0, 200)
  } catch {
    return '<сообщение не поддаётся сериализации>'
  }
}

/** 官方 client 实现信息（initialize 上报）。 */
export const AGY_CLIENT_INFO: Implementation = { name: 'dsh-bundle-antigravity-acp', version: readPackageVersion() }

/** 读本包 package.json 的版本（src 与 dist 到它的相对路径一致）；读不到不影响启动。 */
function readPackageVersion(): string {
  try {
    const file = fileURLToPath(new URL('../../package.json', import.meta.url))
    const version = (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version
    return typeof version === 'string' && version.length > 0 ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * ACP v1 客户端链接。生命周期：new AgentLink({ stream }) → start() →
 * initialize() → authenticate() → 会话方法 … → close()。
 */
export class AgentLink {
  #stream: Stream
  #clientInfo?: Implementation
  #requestTimeoutMs: number
  #handshakeTimeoutMs: number
  #authTimeoutMs: number
  #onAuthRequired: AgentLinkOptions['onAuthRequired']
  #handlers: AgentLinkHandlers
  #closeTimeoutMs: number
  /** 无法路由的畸形帧只留痕并丢弃，不据此关闭链路（见 #route）。 */
  #onProtocolViolation: ((detail: string) => void) | undefined
  #closePromise?: Promise<void>
  // Зафиксированная ошибка авторизации при перехвате интерактивного OAuth-потока сервера.
  #interactiveAuthFailure?: Promise<never>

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
    this.#stream = options.stream
    this.#clientInfo = options.clientInfo
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS
    this.#authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
    this.#handlers = options.handlers ?? {}
    this.#onAuthRequired = options.onAuthRequired
    this.#closeTimeoutMs = options.closeTimeoutMs ?? 250
    this.#onProtocolViolation = options.handlers?.onProtocolViolation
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
    if (handlers.onProtocolViolation) {
      this.#onProtocolViolation = handlers.onProtocolViolation
    }
  }

  /** 是否已完成 initialize。 */
  get initialized(): boolean {
    return this.#initialized
  }

  /** 最近一次 session/new 保存的会话 id；未创建时为 undefined。 */
  get sessionId(): string | undefined {
    return this.#boundSessionId
  }

  /**
   * worker2 补丁：保存的 initialize 响应。目录/能力观察需要读到协议版本与
   * agentCapabilities，且不得为此重发一次 initialize。
   */
  get initializeResponse(): InitializeResponse | undefined {
    return this.#initializeResponse
  }

  /** 启动入站消息泵。重复调用无副作用。 */
  start(): void {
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
      this.#rejectAllPending(error instanceof AgentLinkError
        ? error
        : new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'Ошибка чтения потока ACP, соединение закрыто', { cause: error }))
    } finally {
      reader.releaseLock()
      this.#closed = true
      this.#rejectAllPending(new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'Соединение ACP закрыто'))
    }
  }

  #route(message: AnyMessage): void {
    if ('method' in message) {
      if ('id' in message && message.id !== undefined) {
        void this.#routeInboundRequest(message as AnyRequest)
      } else {
        this.#routeNotification(message as AnyNotification)
      }
      return
    }
    if ('id' in message && ('result' in message || 'error' in message)) {
      this.#routeResponse(message as AnyResponse)
      return
    }
    // 带 id 却没有 result/error：这是「形状非法的响应」，而不是无关垃圾帧。
    // 命中在途请求时必须立即按协议违规拒绝它——丢弃会让那个请求白等到
    // requestTimeoutMs（默认 30s）才报超时。
    // 上面两个分支已把 AnyMessage 的联合类型窄到 never，这里按原始形状取值。
    // 带 method 的帧上面已归入请求/通知，所以到这里必然没有 method；此时若还带着
    // 我方 pending id，只可能是在回应那个请求（只是形状坏了）。不必再验证其它响应
    // 侧字段——那会漏掉「只有 id」这种最常见的畸形形态。
    const malformedId = (message as { id?: JsonRpcId | null }).id
    if (malformedId !== undefined && malformedId !== null) {
      const entry = this.#pending.get(malformedId)
      if (entry) {
        this.#pending.delete(malformedId)
        clearTimeout(entry.timer)
        entry.reject(new AgentLinkError(
          AGY_LINK_ERROR.PROTOCOL_VIOLATION,
          `Ответ ACP не содержит result/error (${entry.method}): ${safeMessagePreview(message)}`,
        ))
        return
      }
    }
    // 单条畸形消息不足以判定整条链路失效：抛错会沿 #pump 关闭链路并让所有在途
    // 请求以 LINK_CLOSED 失败。这里只记录（截断、不含正文之外的材料）并丢弃这一帧，
    // 真正的断流仍由 `reader.read()` 的 done/异常路径处理。
    // 回调属于上层（adapter）逻辑，与 #routeNotification 一样必须隔离：它抛错会
    // 沿 #pump 重新把整条链路判死，正好抵消这条修复。
    try {
      this.#onProtocolViolation?.(`Не удалось маршрутизировать JSON-RPC сообщение: ${safeMessagePreview(message)}`)
    } catch {
      // 留痕失败不影响丢弃该帧。
    }
  }

  async #routeInboundRequest(request: AnyRequest): Promise<void> {
    if (request.method === 'session/request_permission') {
      const handler = this.#handlers.onRequestPermission
      if (!handler) {
        await this.#write({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32601, message: `В клиенте не зарегистрирован обработчик session/request_permission (${AGY_LINK_ERROR.NOT_INITIALIZED})` },
        }).catch(() => undefined)
        return
      }
      try {
        const outcome = await handler(request.params as RequestPermissionRequest)
        await this.#write({ jsonrpc: '2.0', id: request.id, result: outcome })
      } catch (cause) {
        await this.#write({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32000, message: cause instanceof Error ? cause.message : String(cause) },
        }).catch(() => undefined)
      }
      return
    }
    // 其余 agent→client 方法本阶段未实现，回标准 method-not-found。
    // 先给可选观测回调一个机会（worker2 补丁）：它只旁路记录，不改变回包。
    // 观测回调出错不能让 agent 的请求永远得不到应答，也不能变成 unhandledRejection。
    try {
      await this.#handlers.onUnexpectedAgentRequest?.(request.method, request)
    } catch {
      // 仅旁路观测；照旧回 method-not-found。
    }
    await this.#write({
      jsonrpc: '2.0',
      id: request.id,
      error: { code: -32601, message: `Не реализованный метод входящего запроса: ${request.method}` },
    }).catch(() => undefined)
  }

  #routeNotification(notification: AnyNotification): void {
    if (notification.method !== 'session/update') return
    const handler = this.#handlers.onSessionUpdate
    if (!handler) return
    // 回调属于上层（adapter）逻辑：同步抛错会沿 #route → #pump 把整条链路判死，
    // 异步 reject 无人接会变成 unhandledRejection 终止宿主进程。两者都隔离在这里。
    try {
      const outcome = handler(notification.params as SessionNotification)
      if (outcome) void Promise.resolve(outcome).catch(() => undefined)
    } catch {
      // 单条通知处理失败不影响后续消息与在途请求。
    }
  }

  #routeResponse(response: AnyResponse): void {
    const entry = this.#pending.get(response.id)
    if (!entry) return
    this.#pending.delete(response.id)
    clearTimeout(entry.timer)
    const failure = (response as { error?: { code: number; message: string; data?: unknown } }).error
    if (failure) {
      if (failure.code === -32000 && this.#onAuthRequired) {
        void Promise.resolve().then(this.#onAuthRequired).catch(entry.reject)
        return
      }
      entry.reject(
        new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, failure.code === -32000
          ? 'ACP требует входа. Откройте Настройки → Antigravity ACP → Аккаунты → Войти заново. История чата сохранена.'
          : `Запрос ACP отклонён (${entry.method}): ${failure.message}`, {
          jsonRpc: { code: failure.code, message: failure.message, data: failure.data },
        }),
      )
      return
    }
    entry.resolve((response as { result?: unknown }).result)
  }

  #rejectAllPending(error: AgentLinkError): void {
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.#pending.clear()
  }

  async #write(message: AnyMessage): Promise<void> {
    if (this.#closed) {
      throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'Соединение ACP закрыто, невозможно отправить сообщение')
    }
    // 单例 writer：WritableStream 只允许一个 writer，并发写必须复用。
    this.#writer ??= this.#stream.writable.getWriter()
    await this.#writer.write(message)
  }

  /** 发出一次请求并等待关联响应；超时同时发出协作式取消通知。 */
  async request<Response = unknown>(method: string, params: unknown, options: AgentLinkRequestOptions = {}): Promise<Response> {
    if (this.#interactiveAuthFailure) {
      return await this.#interactiveAuthFailure
    }
    if (this.#closed) {
      throw new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, `Соединение ACP закрыто, невозможно отправить запрос ${method}`)
    }
    // signal 在发起前就已中止：不发请求（否则会留下一个无人关心的在途请求）。
    if (options.signal?.aborted) {
      throw new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `Запрос ACP прерван: ${method}`, { cause: options.signal.reason })
    }
    const id: JsonRpcId = this.#nextId++
    const timeoutMs = options.timeoutMs ?? this.#requestTimeoutMs
    let timerControl: RequestTimerControl | undefined
    const pending = new Promise<Response>((resolve, reject) => {
      const onTimeout = (): void => {
        const current = this.#pending.get(id)
        if (!current) return
        current.timer = undefined
        this.#pending.delete(id)
        // 协作式取消：JSON-RPC 标准的 $/cancel_request 通知（尽力而为）。
        void this.#write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } }).catch(() => undefined)
        reject(new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `Таймаут запроса ACP (${timeoutMs} мс): ${method}`))
      }
      const entry: PendingEntry = {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: setTimeout(onTimeout, timeoutMs),
        method,
        paused: false,
      }
      this.#pending.set(id, entry)
      const arm = (): void => {
        if (!this.#pending.has(id)) return
        if (entry.timer !== undefined) clearTimeout(entry.timer)
        entry.timer = setTimeout(onTimeout, timeoutMs)
      }
      timerControl = {
        touch: () => {
          if (entry.paused || !this.#pending.has(id)) return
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
          if (!this.#pending.has(id)) return
          entry.paused = false
          arm()
        },
      }
    })
    if (timerControl) options.onTimerControl?.(timerControl)
    // 写失败路径不会 await 这个 promise：先挂一个 no-op 处理器，保证任何时序下
    // 它的 rejection 都不会变成 unhandledRejection（那会终止宿主进程）。
    // 正常路径仍用 `await pending` 取到同一 rejection，语义不变。
    void pending.catch(() => undefined)
    const abortHandler = () => {
      const entry = this.#pending.get(id)
      if (!entry) return
      this.#pending.delete(id)
      clearTimeout(entry.timer)
      void this.#write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: id } }).catch(() => undefined)
      entry.reject(new AgentLinkError(AGY_LINK_ERROR.REQUEST_TIMEOUT, `Запрос ACP прерван: ${method}`, { cause: options.signal?.reason }))
    }
    options.signal?.addEventListener('abort', abortHandler, { once: true })
    let writeCompleted = false
    try {
      const sent = this.#write({ jsonrpc: '2.0', id, method, params }).then(() => {
        writeCompleted = true
        return pending
      })
      // Изолируем отложенный сбой записи (например, при закрытии pipe после таймаута/отмены),
      // чтобы не возникал необработанный rejection, роняющий процесс хоста.
      void sent.catch(() => undefined)
      // 响应 deadline 同时覆盖管道 backpressure；不能先无限等待 write。
      return await Promise.race([sent, pending])
    } catch (error) {
      // 写入是否已完整送达无法确认时，不允许复用这条连接。但「对端已经回过帧」
      // 本身就是送达证据：AGENT_REFUSED 与 PROTOCOL_VIOLATION 只可能来自收到的
      // 响应（哪怕形状非法）。不排除这两种时，一个畸形响应会在 write 尚未落定
      // 的时序下把链路误关掉，等于把这次修复又撤销了。
      const answeredByPeer = error instanceof AgentLinkError
        && (error.code === AGY_LINK_ERROR.AGENT_REFUSED || error.code === AGY_LINK_ERROR.PROTOCOL_VIOLATION)
      if (!writeCompleted && !answeredByPeer) void this.close()
      // 写出失败（对端断流、链路关闭）时 pending 条目没有人消费：必须当场摘除并
      // 清掉超时定时器，否则它会一直留在表里，定时器到期后写出多余的
      // $/cancel_request，并 reject 一个无人等待的 promise。
      const entry = this.#pending.get(id)
      if (entry) {
        this.#pending.delete(id)
        clearTimeout(entry.timer)
      }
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
  async initialize(params: Partial<InitializeRequest> = {}, options?: AgentLinkRequestOptions): Promise<InitializeResponse> {
    try {
      const response = await this.request<InitializeResponse>(
        'initialize',
        {
          protocolVersion: params.protocolVersion ?? PROTOCOL_VERSION,
          clientInfo: params.clientInfo ?? this.#clientInfo,
          ...params,
        },
        {
          timeoutMs: options?.timeoutMs ?? this.#handshakeTimeoutMs,
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      )
      if (!response || response.protocolVersion !== PROTOCOL_VERSION) {
        void this.close()
        throw new AgentLinkError(AGY_LINK_ERROR.INCOMPATIBLE_PROTOCOL,
          `Несовместимая версия протокола ACP: клиент поддерживает только ${PROTOCOL_VERSION}, сервер вернул другую версию`)
      }
      this.#initialized = true
      this.#initializeResponse = response
      return response
    } catch (error) {
      if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.REQUEST_TIMEOUT && !options?.signal?.aborted) {
        throw new AgentLinkError(AGY_LINK_ERROR.HANDSHAKE_TIMEOUT, `Таймаут рукопожатия ACP initialize (${options?.timeoutMs ?? this.#handshakeTimeoutMs} мс)`, { cause: error })
      }
      throw error
    }
  }

  /**
   * 认证；默认官方 personal OAuth 方法。
   *
   * 走**独立的** `authTimeoutMs`（默认 5 分钟）：该流程要人工在浏览器里完成
   * 授权，用普通请求的 30s 超时会在用户还没点完就判死。
   *
   * 超时被改写成 `AGY_AUTH_TIMEOUT` 而不是通用的 `AGY_REQUEST_TIMEOUT`：认证超时
   * 之后重放请求等于重新 spawn 一次官方进程并重新弹一次登录，**不可重试**，必须
   * 与普通请求超时在错误码上分开。
   */
  async authenticate(methodId: AuthMethodId = OAUTH_PERSONAL_AUTH_METHOD): Promise<AuthenticateResponse> {
    this.#requireInitialized('authenticate')
    try {
      return await this.request<AuthenticateResponse>('authenticate', { methodId }, { timeoutMs: this.#authTimeoutMs })
    } catch (error) {
      if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.REQUEST_TIMEOUT) {
        throw new AgentLinkError(
          AGY_LINK_ERROR.AUTH_TIMEOUT,
          `Таймаут ACP authenticate (${this.#authTimeoutMs} мс): не удалось дождаться завершения авторизации`,
          { cause: error },
        )
      }
      throw error
    }
  }

  /** 创建会话并保存会话 id。 */
  async newSession(request: NewSessionRequest, options?: AgentLinkRequestOptions): Promise<NewSessionResponse> {
    this.#requireInitialized('session/new')
    /*
     * 只按**明确否定**拒绝。ACP v1 没有要求 agent 必须声明 `mcpCapabilities`，
     * 而官方 `agy acp`（Antigravity CLI 1.5.x）正是这种情况：它的 initialize 不
     * 带这个字段，却会在 session/new 里正常接受 http mcpServers——实测它拿到注册
     * 后立刻对桥做 server/discover → initialize → tools/list。
     * 把「未声明」当「不支持」会让官方 CLI 这条路径完全不可用（官方文档推荐用
     * `agy acp` 接入编辑器，独立 ACP server 的节奏与版本都落后于 CLI）。
     * 端口在这里仍保留：服务端一旦**声明** http:false，就不再发 session/new。
     */
    const mcpCapabilities = this.#initializeResponse?.agentCapabilities?.mcpCapabilities
    for (const server of request.mcpServers) {
      if ('type' in server && server.type === 'http' && mcpCapabilities?.http === false) {
        throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'Сервер ACP явно не поддерживает HTTP MCP; безопасное подключение инструментов DSH невозможно')
      }
      if ('type' in server && server.type === 'sse' && mcpCapabilities?.sse === false) {
        throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'Сервер ACP явно не поддерживает SSE MCP')
      }
    }
    const response = await this.request<NewSessionResponse>('session/new', request, options)
    this.#boundSessionId = response.sessionId
    return response
  }

  /** 设置会话配置选项（configId/value 形状按 ACP v1 schema）。 */
  async setConfigOption(params: SetSessionConfigOptionRequest, options?: AgentLinkRequestOptions): Promise<SetSessionConfigOptionResponse> {
    this.#requireInitialized('session/set_config_option')
    return this.request<SetSessionConfigOptionResponse>('session/set_config_option', params, options)
  }

  /**
   * `_meta.antigravity.systemPrompt.append`：agent 愿意把客户端给的 system prompt
   * 追加进它自己的系统提示。声明为 true 时，适配器不再把 system 编成文本块塞进
   * prompt，而是随 `session/new` 的 `_meta` 交过去（实测 1.5.10 生效）。
   */
  supportsSystemPromptAppend(): boolean {
    const meta = this.#initializeResponse?.agentCapabilities?._meta as
      { antigravity?: { systemPrompt?: { append?: unknown } } } | null | undefined
    return meta?.antigravity?.systemPrompt?.append === true
  }

  /**
   * `sessionCapabilities.resume`：支持轻量恢复。与 `session/load` 的区别是
   * resume 不重放历史，客户端不必再屏蔽入站 update。
   */
  supportsResumeSession(): boolean {
    const caps = this.#initializeResponse?.agentCapabilities as
      { sessionCapabilities?: { resume?: unknown }; session_capabilities?: { resume?: unknown } } | null | undefined
    const resume = caps?.sessionCapabilities?.resume ?? caps?.session_capabilities?.resume
    return resume !== undefined && resume !== null
  }

  /** 轻量恢复已有会话（仅当 agent 声明 `sessionCapabilities.resume` 时可用）。 */
  async resumeSession(request: ResumeSessionRequest, options?: AgentLinkRequestOptions): Promise<ResumeSessionResponse> {
    this.#requireInitialized('session/resume')
    if (!this.supportsResumeSession()) {
      throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY, 'Сервер ACP не заявил поддержку session/resume; лёгкое восстановление сессии невозможно')
    }
    const response = await this.request<ResumeSessionResponse>('session/resume', request, options)
    this.#boundSessionId = request.sessionId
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

  /** 发送一轮用户 prompt；响应只含 stopReason，流式内容走 session/update。 */
  async prompt(params: PromptRequest, options?: AgentLinkRequestOptions): Promise<PromptResponse> {
    this.#requireInitialized('session/prompt')
    const capabilities = this.#initializeResponse?.agentCapabilities?.promptCapabilities
    for (const content of params.prompt) {
      const unsupported = content.type === 'image' ? capabilities?.image !== true
        : content.type === 'audio' ? capabilities?.audio !== true
          : content.type === 'resource' ? capabilities?.embeddedContext !== true : false
      if (unsupported) throw new AgentLinkError(AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY,
        `Сервер ACP не заявил поддержку ввода типа ${content.type}`)
    }
    return this.request<PromptResponse>('session/prompt', params, options)
  }

  /** 请求-响应版的权限询问（客户端代用户作答时使用）。 */
  async requestPermission(params: RequestPermissionRequest, options?: AgentLinkRequestOptions): Promise<RequestPermissionResponse> {
    this.#requireInitialized('session/request_permission')
    return this.request<RequestPermissionResponse>('session/request_permission', params, options)
  }

  /** 取消会话当前回合（通知，无响应）。 */
  async cancel(sessionId: string = this.#boundSessionId ?? ''): Promise<void> {
    const payload: CancelNotification = { sessionId }
    await this.notify('session/cancel', payload)
  }

  #requireInitialized(operation: string): void {
    if (!this.#initialized) {
      throw new AgentLinkError(AGY_LINK_ERROR.NOT_INITIALIZED, `Перед вызовом ${operation} необходимо выполнить initialize`)
    }
  }

  /**
   * 关闭链接：拒绝所有在途请求、关闭出站流、等待入站泵结束。幂等。
   */
  async close(): Promise<void> {
    this.#closePromise ??= this.#closeBounded()
    return this.#closePromise
  }

  // Немедленно прерывает запросы и закрывает ссылку при попытке ACP-сервера открыть браузерный OAuth.
  abortForInteractiveAuth(): void {
    if (this.#interactiveAuthFailure) return
    this.#closed = true
    const failure = this.#onAuthRequired
      ? Promise.resolve().then(this.#onAuthRequired)
      : Promise.reject(new AgentLinkError(
        AGY_LINK_ERROR.AGENT_REFUSED,
        'ACP требует входа. Откройте Настройки → Antigravity ACP → Аккаунты → Войти заново. История чата сохранена.',
        { jsonRpc: { code: -32000, message: 'Authentication required' } },
      ))
    void failure.catch(() => undefined)
    this.#interactiveAuthFailure = failure
    const entries = [...this.#pending.values()]
    this.#pending.clear()
    for (const entry of entries) {
      clearTimeout(entry.timer)
      void failure.catch(entry.reject)
    }
    void this.close()
  }

  async #closeBounded(): Promise<void> {
    this.#closed = true
    this.#rejectAllPending(new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, 'Соединение ACP закрыто'))
    const closing = Promise.allSettled([
      this.#reader?.cancel(),
      this.#writer ? this.#writer.close() : this.#stream.writable.close(),
      this.#pumpPromise,
    ])
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([closing, new Promise<void>((resolve) => { timer = setTimeout(resolve, this.#closeTimeoutMs) })])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

/**
 * ACP 单帧上限（字节）。
 *
 * 对端若吐出一条永远不换行的超长行（畸形输出、二进制垃圾、被劫持的 stdout），
 * SDK 的行缓冲没有上限，内存会一路涨到宿主被杀。这里设一个远大于任何合法
 * 消息的上限（对齐社区 magpie / agy bridge 的 64 MiB 口径），超限即按协议
 * 违规让链路失败——有界 + 可诊断，而不是静默无界增长。
 */
export const ACP_MAX_FRAME_BYTES = 64 * 1024 * 1024

/**
 * 按 `\n` 统计当前未完成帧的累计长度，超限时让流报错（调用方据此关闭链路）。
 * `limitBytes` 可注入：生产用 {@link ACP_MAX_FRAME_BYTES}，测试用小上限验证边界。
 */
export function boundedFrameStream(source: ReadableStream<Uint8Array>, limitBytes: number = ACP_MAX_FRAME_BYTES): ReadableStream<Uint8Array> {
  let pending = 0
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let frameStart = 0
      for (let index = 0; index < chunk.byteLength; index += 1) {
        if (chunk[index] !== 0x0a) continue
        if (pending + (index - frameStart) > limitBytes) {
          controller.error(new AgentLinkError(
            AGY_LINK_ERROR.PROTOCOL_VIOLATION,
            `Размер кадра ACP превысил лимит (>${String(limitBytes)} байт); зафиксировано нарушение протокола, соединение закрыто`,
          ))
          return
        }
        frameStart = index + 1
        pending = 0
      }
      pending += chunk.byteLength - frameStart
      if (pending > limitBytes) {
        controller.error(new AgentLinkError(
          AGY_LINK_ERROR.PROTOCOL_VIOLATION,
          `Размер кадра ACP превысил лимит (>${String(limitBytes)} байт); зафиксировано нарушение протокола, соединение закрыто`,
        ))
        return
      }
      controller.enqueue(chunk)
    },
  }))
}

/** 把由 ctx.subprocess 启动的子进程 stdio 包装成 ACP JSON-RPC 双向流。 */
export function agentStreamFromSubprocess(handle: SubprocessHandle): Stream {
  if (!handle.stdin || !handle.stdout) {
    throw new AgentLinkError(AGY_LINK_ERROR.LAUNCH_FAILED, 'Неполные потоки stdio дочернего процесса (требуются pipe для stdin и stdout); невозможно установить соединение ACP')
  }
  const stdinWeb = Writable.toWeb(handle.stdin) as WritableStream<Uint8Array>
  const stdoutWeb = boundedFrameStream(Readable.toWeb(handle.stdout) as ReadableStream<Uint8Array>)
  return ndJsonStream(stdinWeb, stdoutWeb)
}

/** 委托统一子进程环境构造（供 ACP server 使用）。 */
export function officialAgentEnv(options: {
  binaryDir: string
  tmpDir: string
  proxy?: ProxySettings | undefined
  homeDir?: string
  parent?: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  return buildSubprocessEnv({ ...options, disableBrowser: true })
}

/** 经 ctx.subprocess 启动官方 ACP server（本文件不触碰 child_process）。 */
export function launchAcpAgent(
  subprocess: SubprocessRuntime,
  options: {
    executable: string
    extraArgs?: readonly string[]
    cwd?: string
    tmpDir: string
    proxy?: ProxySettings | undefined
    /** 隔离账号的 HOME；系统账号省略。 */
    homeDir?: string
    nativeCliLogin?: boolean
    signal?: AbortSignal
  },
): SubprocessHandle {
  const executable = options.executable
  const binaryDir = dirname(executable)
  // 官方 zip 带 sibling（如 localharness_external.exe）。cwd 必须是二进制目录，
  // 否则 Windows 上进程立刻退出，stdout EOF，上层只会看到「ACP 链路已关闭」。
  const cwd = options.cwd ?? binaryDir
  return subprocess.spawn({
    argv: [executable, ...(options.extraArgs ?? [])],
    cwd,
    env: { ...officialAgentEnv({ binaryDir, tmpDir: options.tmpDir, proxy: options.proxy, ...(options.homeDir ? { homeDir: options.homeDir } : {}) }), ...(options.nativeCliLogin ? { AGY_UNIFIED_LOGIN: 'false' } : {}) },
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    graceMs: 5_000,
    signal: options.signal,
  })
}
