/**
 * 全仓唯一权威错误码注册表与 DSH `LlmError` 边界转换器。
 *
 * - link / bridge / adapter / turn / routing 各层均从此文件导入并重导出，杜绝双轨分裂；
 * - `toLlmError()` 确保越过 `LlmAdapter` 边界的 `AgentLinkError` / 内部错误经 `LlmError.fromFailure`
 *   无损保留 `code` 与 `cause`，不被 DSH `normalizeLlmFailure` 抹平为 `'UNKNOWN'`。
 */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { redactSensitiveText } from '../runtime/redact.js'
import { errorMessage, isRecord } from '../shared/guards.js'

/** 协议层错误码（`AgentLink` 抛出）。 */
export const AGY_LINK_ERROR = {
  /** 子进程启动失败或 stdio 形状不符合预期。 */
  LAUNCH_FAILED: 'AGY_LAUNCH_FAILED',
  /** initialize 握手超时。 */
  HANDSHAKE_TIMEOUT: 'AGY_HANDSHAKE_TIMEOUT',
  /** 普通请求等待响应超时。 */
  REQUEST_TIMEOUT: 'AGY_REQUEST_TIMEOUT',
  /** 链接已关闭后再发起请求，或链接对端断开。 */
  LINK_CLOSED: 'AGY_LINK_CLOSED',
  /** 收到无法路由/结构非法的消息。 */
  PROTOCOL_VIOLATION: 'AGY_PROTOCOL_VIOLATION',
  /** 对端以 JSON-RPC error 显式拒绝。 */
  AGENT_REFUSED: 'AGY_AGENT_REFUSED',
  /** 未完成 initialize 就调用会话方法。 */
  NOT_INITIALIZED: 'AGY_NOT_INITIALIZED',
  INCOMPATIBLE_PROTOCOL: 'AGY_INCOMPATIBLE_PROTOCOL',
  UNSUPPORTED_CAPABILITY: 'AGY_UNSUPPORTED_CAPABILITY',
} as const

export type AgyLinkErrorCode = (typeof AGY_LINK_ERROR)[keyof typeof AGY_LINK_ERROR]

/** 私有 loopback MCP 桥错误码。 */
export const AGY_BRIDGE_ERROR = {
  NOT_LISTENING: 'AGY_BRIDGE_NOT_LISTENING',
  UNAUTHORIZED: 'AGY_BRIDGE_UNAUTHORIZED',
  UNKNOWN_TOOL: 'AGY_BRIDGE_UNKNOWN_TOOL',
  CLOSED: 'AGY_BRIDGE_CLOSED',
  UNKNOWN_SESSION: 'AGY_BRIDGE_UNKNOWN_SESSION',
  INVALID_ARGUMENTS: 'AGY_BRIDGE_INVALID_ARGUMENTS',
} as const

export type AgyBridgeErrorCode = (typeof AGY_BRIDGE_ERROR)[keyof typeof AGY_BRIDGE_ERROR]

/** 会话适配层错误码。 */
export const AGY_ADAPTER_ERROR = {
  SESSION_UNRECOVERABLE: 'AGY_SESSION_UNRECOVERABLE',
  MCP_PRELOAD_FAILED: 'AGY_MCP_PRELOAD_FAILED',
  /** 单次 ACP session/prompt 文本字节超过 agy 安全上限，在发送前主动拒绝。 */
  PROMPT_TOO_LARGE: 'AGY_PROMPT_TOO_LARGE',
  /** 尚未配置或登录任何受管 Antigravity 账号（用于向 DSH 模型目录显式汇报原因而非静默空列表）。 */
  NO_ACCOUNT: 'AGY_NO_ACCOUNT',
  ACCOUNT_CHANGED: 'AGY_ACCOUNT_CHANGED',
  /** 与 DSH `@deepseek-ai/dsh-llm` 标准 `TRANSPORT` 码对齐（在默认重试集合内，供 `dsh-llm-retry` 指数退避重试）。 */
  TRANSPORT: 'TRANSPORT',
  /** 与 DSH `@deepseek-ai/dsh-llm` 标准 `TIMEOUT` 码对齐（在默认重试集合内，供 `dsh-llm-retry` 指数退避重试）。 */
  TIMEOUT: 'TIMEOUT',
} as const

export type AgyAdapterErrorCode = (typeof AGY_ADAPTER_ERROR)[keyof typeof AGY_ADAPTER_ERROR]

/** 单回合执行与上游伪正文通告错误码。 */
export const AGY_TURN_ERROR = {
  HISTORY_UNCONFIRMED: 'AGY_HISTORY_UNCONFIRMED',
  NATIVE_ACTIVITY_REFUSED: 'AGY_NATIVE_ACTIVITY_REFUSED',
  /** 与 DSH `@deepseek-ai/dsh-llm` 内置 `ABORTED` 故障码对齐。 */
  ABORTED: 'ABORTED',
  REFUSED: AGY_LINK_ERROR.AGENT_REFUSED,
  NO_PENDING_TOOL_CALL: 'AGY_NO_PENDING_TOOL_CALL',
  EMPTY_RESPONSE: 'AGY_EMPTY_RESPONSE',
  UPSTREAM_ERROR_NOTICE: 'AGY_UPSTREAM_ERROR_NOTICE',
  /** 与 DSH `@deepseek-ai/dsh-llm` 的 `QUOTA_EXCEEDED_CODE` 对齐（不在默认重试集合中，且立即触发 `agent/error` disarm `/goal`）。 */
  QUOTA: 'QUOTA',
} as const

export type AgyTurnErrorCode = (typeof AGY_TURN_ERROR)[keyof typeof AGY_TURN_ERROR]

export const AGY_TURN_UNEXPECTED = 'AGY_UNEXPECTED'

/** 模型与思考档位路由错误码。 */
export const AGY_ROUTING_ERROR = {
  NO_MODEL_SELECTOR: 'AGY_NO_MODEL_SELECTOR',
  MODEL_SELECTION_MISMATCH: 'AGY_MODEL_SELECTION_MISMATCH',
  EFFORT_UNSUPPORTED: 'AGY_EFFORT_UNSUPPORTED',
} as const

export type AgyRoutingErrorCode = (typeof AGY_ROUTING_ERROR)[keyof typeof AGY_ROUTING_ERROR]

export class AgyError<TCode extends string = string> extends Error {
  readonly code: TCode

  constructor(code: TCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = new.target.name
    this.code = code
  }
}

export class BridgeError extends AgyError<AgyBridgeErrorCode> {
  constructor(code: AgyBridgeErrorCode, message: string, options?: ErrorOptions) {
    super(code, message, options)
  }
}

export function readErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined
  const direct = error.code
  if (typeof direct === 'string' && direct.length > 0) return direct
  const failure = error.failure
  if (isRecord(failure) && typeof failure.code === 'string' && failure.code.length > 0) {
    return failure.code
  }
  return undefined
}

/**
 * 将越过 `LlmAdapter` 边界的任意错误规整为 DSH `LlmError`：
 * - 已是 `LlmError` 时原样返回；
 * - 携带机器码（如 `AgentLinkError.code`、`AgyError.code`）时通过 `LlmError.fromFailure`
 *   保留其 `code` 与 `cause`，防止 DSH `normalizeLlmFailure` 将其降级为 `'UNKNOWN'`。
 */
export function toLlmError(error: unknown, fallbackCode: string = AGY_TURN_UNEXPECTED): LlmError {
  if (error instanceof LlmError) {
    const message = redactSensitiveText(error.failure.message)
    return message === error.failure.message ? error : LlmError.fromFailure({ ...error.failure, message })
  }
  const code = readErrorCode(error) ?? fallbackCode
  const raw = errorMessage(error) || code
  const message = redactSensitiveText(raw)
  return LlmError.fromFailure({ code, message }, raw === message ? { cause: error } : undefined)
}
