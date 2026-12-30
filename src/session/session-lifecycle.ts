/**
 * ACP 会话打开 / 恢复 / 分叉生命周期服务与统一模型缺失退位守卫（`#withModelRecovery`）。
 *
 * 将 `openNew` / `resume` / `fork` / `forkEphemeral` 四条路径的模型目录残缺前置拦截、
 * 优雅退位冷启重试、配置校准与错误分级收拢为唯一实现。
 */
import type { McpServer as AcpMcpServer, SessionConfigOption } from '@agentclientprotocol/sdk'
import { LlmError, type GenerateOptions as LlmGenerateOptions } from '@deepseek-ai/dsh-llm'
import type { McpToolBridge } from '../bridge/mcp-bridge.js'
import { BRIDGE_MCP_SERVER_NAME } from '../bridge/mcp-bridge.js'
import { throwIfAborted } from '../core/abort.js'
import { AGY_ADAPTER_ERROR } from '../core/errors.js'
import { isRecord } from '../core/guards.js'
import type { AgentLinkHandlers } from '../protocol/agent-link.js'
import { AGY_LINK_ERROR, AgentLink, AgentLinkError, isResourceNotFoundError } from '../protocol/agent-link.js'
import type { CatalogStore } from './catalog-store.js'
import { AGY_ROUTING_ERROR, applySessionSelection, enforceDefaultAgentMode, findModelSelector } from './model-router.js'
import type { EvaluatedRecord, LiveSession, SessionCoordinator } from './session-coordinator.js'
import {
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
  systemMessagesDigest,
} from './session-reuse.js'
import type { SessionMapEntry } from './session-store.js'
import { isModelNotFoundErrorText } from './turn-runner.js'

type GenerateOptions = LlmGenerateOptions<string>

const DEFAULT_MODEL_RECOVERY_COOLDOWN_MS = 60_000
const DEFAULT_UPSTREAM_UNAVAILABLE_COOLDOWN_MS = 30_000
/**
 * `session/new` 建连超时上限（毫秒）：
 * `agy 1.6.1` 冷启动时 `auth.(*Manager).EnsureAuthenticated` 在互斥锁内串行执行
 * `trySilentOAuthStatus`（`oauthSessionAdmittedByPolicy`）、`refreshExperiments` 与 `fetchTier`
 * 三阶段网络请求；当上游 TLS 握手超时时各阶段按 Go 默认 `TLSHandshakeTimeout`（10s）串行耗尽，
 * 冷启动总耗时约 30.3s。默认 `30_000ms` 会抢在冷启动解阻塞前 ~300ms 取消并遗留孤儿会话，
 * 因此放宽至 `60_000ms` 以便完整接住空模型目录并进入 `TRANSPORT` 退避恢复路径。
 */
export const DEFAULT_SESSION_OPEN_TIMEOUT_MS = 60_000

export { AGY_ADAPTER_ERROR }

/**
 * 将建连 / 恢复 / 分叉 / 复用选型阶段的瞬态 `AgentLinkError` 映射为 DSH 标准可重试 `LlmError`：
 * - `AGY_REQUEST_TIMEOUT` / `AGY_HANDSHAKE_TIMEOUT` → `TIMEOUT`（在 `dsh-llm-retry` 默认重试集合内）；
 * - `AGY_LINK_CLOSED`（受管子进程异常退出或链路中断）→ `TRANSPORT`（在 `dsh-llm-retry` 默认重试集合内）；
 * - 已被外层 `LlmError` 包装的插件卸载错误（`Antigravity ACP 插件已卸载`）不是 `AgentLinkError`，原样保留不误重试。
 */
export function translateTransientLinkError(error: unknown, opLabel: string): LlmError | undefined {
  if (!(error instanceof AgentLinkError)) return undefined
  if (error.code === AGY_LINK_ERROR.REQUEST_TIMEOUT || error.code === AGY_LINK_ERROR.HANDSHAKE_TIMEOUT) {
    return LlmError.fromFailure(
      {
        code: AGY_ADAPTER_ERROR.TIMEOUT,
        message: `${opLabel}: истекло время ожидания. ${error.message}`,
      },
      { cause: error },
    )
  }
  if (error.code === AGY_LINK_ERROR.LINK_CLOSED) {
    return LlmError.fromFailure(
      {
        code: AGY_ADAPTER_ERROR.TRANSPORT,
        message: `${opLabel}: связь с ACP прервана. ${error.message}`,
      },
      { cause: error },
    )
  }
  return undefined
}

export interface LifecycleLog {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

export interface LifecycleAccountRef {
  id: string
  revision?: number
  authKind?: 'oauth' | 'gateway'
  home?: string
  dir?: string
}

// Не передаём историю случайному аккаунту при смене, удалении или повторном входе между await.
export function assertSameAccount(expected: LifecycleAccountRef, current?: LifecycleAccountRef): void {
  if (
    current?.id !== expected.id ||
    current.revision !== expected.revision ||
    current.authKind !== expected.authKind ||
    current.dir !== expected.dir
  ) {
    throw LlmError.fromFailure({
      message: 'Аккаунт Antigravity изменился во время подготовки запроса. Запрос не отправлен.',
      code: AGY_ADAPTER_ERROR.ACCOUNT_CHANGED,
    })
  }
}

export interface OpenedSessionPayload {
  configOptions?: readonly SessionConfigOption[] | null
  modes?: { currentModeId?: string; availableModes?: readonly { id: string }[] } | null
  models?: { availableModels?: readonly { modelId: string; name?: string; description?: string }[] | null } | null
}

export interface SessionLifecycleOptions {
  cwd: string
  resolveCwd?: (dshSessionId: GenerateOptions['sessionId']) => string
  bridge: McpToolBridge
  catalog: CatalogStore
  coordinator: SessionCoordinator
  handlers: AgentLinkHandlers
  getLink: (handlers: AgentLinkHandlers, signal?: AbortSignal) => Promise<AgentLink>
  observeLink: (link: AgentLink) => void
  /**
   * 在建连 / 恢复 / 分叉期间登记当前 `AgentLink` 的在途引用计数（与 `TurnRegistry.isLinkBusy` 对齐），
   * 防止同进程并发的后台请求触发 `retireLink` → `drainRetired` 时误判链路空闲并 SIGTERM 误杀在途主对话。
   */
  retainLink?: (link: AgentLink) => void
  /** 释放由 `retainLink` 登记的在途引用计数，并在链路归零空闲时触发 `onLinkIdle` 排空已退位进程。 */
  releaseLink?: (link: AgentLink) => void
  retireLink?: (link: AgentLink) => Promise<boolean | undefined>
  modelRecoveryCooldownMs?: number
  /** 上游 `loadCodeAssist` 不可达触发进程退位自愈的最小冷却间隔（毫秒，默认 30s，防断网期间进程重启风暴）。 */
  upstreamUnavailableCooldownMs?: number
  /** 是否在 `session/new` / `resume` / `fork` 后校验上游已完成 `tools/list` 预载；默认对真实 `AgentLink` 自动开启。 */
  verifyMcpPreload?: boolean
  resolveAccount?: () => LifecycleAccountRef | undefined
  onTierObserved?: (tierName: string, account?: LifecycleAccountRef) => void
  onEphemeralSessionClosed?: (sessionId: string, account?: LifecycleAccountRef) => void
  log?: LifecycleLog
}

export interface NewSessionResult {
  link: AgentLink
  sessionId: string
  systemViaMeta: boolean
  configOptions?: readonly SessionConfigOption[]
}

interface RecoveryAttemptContext {
  readonly link: AgentLink
  readonly attempt: number
  readonly avoidLink: AgentLink | undefined
  /** 注册在当前尝试抛出异常时必须先执行的清理逻辑（位于退位/终端错误处理之前）。 */
  onFail(cleanup: () => void): void
}

type RecoveryStepResult<T> =
  | { readonly retry: true; readonly avoidCurrentLink?: boolean; readonly countModelAttempt?: boolean }
  | { readonly retry: false; readonly value: T }

export class SessionLifecycleService {
  readonly #options: SessionLifecycleOptions
  /** 按 `(account, model)` 记录最近一次触发进程退位自愈的污染链路与时间，防风暴且允许同污染链并发请求共享重试。 */
  readonly #recoveredBadLinkByKey = new Map<string, { readonly link: AgentLink; readonly at: number }>()
  /** 已被触发退位的污染链路集合，确保同链路并发兄弟请求可直接切到新进程重试而不误触冷却。 */
  readonly #retiredModelLinks = new WeakSet<AgentLink>()
  /** 按账号记录最近一次因上游不可达（空模型目录/策略闭锁）触发进程退位的时间，防持续断网时重启风暴。 */
  readonly #recoveredUpstreamByKey = new Map<string, { readonly link: AgentLink; readonly at: number }>()
  /** 已被上游不可达守卫触发退位的链路集合，避免同链路并发请求重复退位。 */
  readonly #retiredUpstreamLinks = new WeakSet<AgentLink>()
  /** 跟踪在途的异步 `session/close`，防止 `releaseConversation` 后立刻同进程 `session/resume` 与关闭交错误杀。 */
  readonly #pendingCloses = new Map<string, Promise<void>>()

  constructor(options: SessionLifecycleOptions) {
    this.#options = options
  }

  #resolveCwd(sessionId: GenerateOptions['sessionId'] | undefined): string {
    const resolved = this.#options.resolveCwd?.(sessionId)?.trim()
    return resolved && resolved.length > 0 ? resolved : this.#options.cwd
  }

  /**
   * 针对上游模型目录残缺触发的进程级优雅退位守卫（Issue #15）：
   * - 若同一污染 `link` 已被并发兄弟请求退位，直接返回 `true` 允许本次请求切到新冷启进程重试；
   * - 若短冷却窗内已退位过旧进程且新进程仍缺同一模型，则拒绝循环重启防止进程风暴；
   * - 未注入 `retireLink` 时返回 `false` 保持原行为。
   */
  async tryRetireLinkForMissingModel(
    link: AgentLink,
    model: string,
    account: LifecycleAccountRef | undefined,
  ): Promise<boolean> {
    const retire = this.#options.retireLink
    if (!retire) return false
    if (this.#retiredModelLinks.has(link)) return true
    const cooldownMs = Math.max(0, this.#options.modelRecoveryCooldownMs ?? DEFAULT_MODEL_RECOVERY_COOLDOWN_MS)
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}:${model}`
    const now = Date.now()
    const prev = this.#recoveredBadLinkByKey.get(key)
    if (prev?.link === link) return true
    if (prev && cooldownMs > 0 && now - prev.at < cooldownMs) {
      this.#options.log?.warn(
        `antigravity-acp: 模型 ${model} 在 ${Math.round((now - prev.at) / 1000)}s 前已触发过进程退位重建仍缺失，跳过重复重启以防进程风暴`,
      )
      return false
    }
    this.#retiredModelLinks.add(link)
    this.#recoveredBadLinkByKey.set(key, { link, at: now })
    if (this.#recoveredBadLinkByKey.size > 64) {
      const oldest = this.#recoveredBadLinkByKey.keys().next().value
      if (oldest !== undefined) this.#recoveredBadLinkByKey.delete(oldest)
    }
    await retire(link).catch(() => undefined)
    return true
  }

  clearModelRecoveryCooldown(model: string, account: LifecycleAccountRef | undefined): void {
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}:${model}`
    this.#recoveredBadLinkByKey.delete(key)
  }

  /**
   * 针对上游 `loadCodeAssist` 不可达（空模型目录 / BAIC 管理策略 fail-closed）的冷却保护退位守卫：
   * - `agy` 的 `Cache(loadCodeAssistResponse)` 具备 10s→20s→40s 指数负缓存，退位卡在旧负缓存窗内的空闲进程
   *   可让 DSH `dsh-llm-retry` 退避后的下一次冷启立即恢复；
   * - 冷却窗内（默认 30s）不再重复退位，避免持续断网期间陷入反复冷启风暴。
   */
  async tryRetireLinkForUpstreamUnavailable(
    link: AgentLink,
    account: LifecycleAccountRef | undefined,
  ): Promise<boolean> {
    const retire = this.#options.retireLink
    if (!retire) return false
    if (this.#retiredUpstreamLinks.has(link)) return false
    const cooldownMs = Math.max(
      0,
      this.#options.upstreamUnavailableCooldownMs ?? DEFAULT_UPSTREAM_UNAVAILABLE_COOLDOWN_MS,
    )
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}`
    const now = Date.now()
    const prev = this.#recoveredUpstreamByKey.get(key)
    if (prev?.link === link) return false
    if (prev && cooldownMs > 0 && now - prev.at < cooldownMs) return false
    this.#retiredUpstreamLinks.add(link)
    this.#recoveredUpstreamByKey.set(key, { link, at: now })
    if (this.#recoveredUpstreamByKey.size > 32) {
      const oldest = this.#recoveredUpstreamByKey.keys().next().value
      if (oldest !== undefined) this.#recoveredUpstreamByKey.delete(oldest)
    }
    await retire(link).catch(() => undefined)
    return true
  }

  clearUpstreamUnavailableCooldown(account: LifecycleAccountRef | undefined): void {
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}`
    this.#recoveredUpstreamByKey.delete(key)
  }

  observeSessionTier(meta: unknown, account: LifecycleAccountRef | undefined): void {
    const tierName = extractAntigravityTierName(meta)
    if (tierName) this.#options.onTierObserved?.(tierName, account)
  }

  closeSessionQuietly(link: AgentLink, sessionId: string | undefined): Promise<void> {
    if (!sessionId || link.closed) return Promise.resolve()
    const op = link
      .closeSession(sessionId)
      .catch(() => undefined)
      .finally(() => {
        if (this.#pendingCloses.get(sessionId) === op) this.#pendingCloses.delete(sessionId)
      })
    this.#pendingCloses.set(sessionId, op)
    return op
  }

  #closeSessionAndNotifyIfEphemeral(
    link: AgentLink,
    sessionId: string | undefined,
    ephemeral: boolean,
    account: LifecycleAccountRef | undefined,
  ): Promise<void> {
    if (!sessionId) return Promise.resolve()
    const op = this.closeSessionQuietly(link, sessionId)
    if (ephemeral) {
      return op.finally(() => {
        this.#options.onEphemeralSessionClosed?.(sessionId, account)
      })
    }
    return op
  }

  #shouldVerifyMcpPreload(link: AgentLink, mcpServers: readonly AcpMcpServer[]): boolean {
    if (mcpServers.length === 0) return false
    if (this.#options.verifyMcpPreload !== undefined) return this.#options.verifyMcpPreload
    return link instanceof AgentLink
  }

  #formatScopeDiag(bridgeOwner: string): string {
    const diag = this.#options.bridge.scopeDiagnostics(bridgeOwner)
    if (!diag) return 'scope=missing'
    return (
      `valid=${diag.valid} gen=${diag.generation} toolsVer=${diag.toolsVersion} ` +
      `listedVer=${diag.lastListedVersion ?? 'none'} sessions=${diag.sessionCount} ` +
      `httpReq=${diag.httpRequests} lastHttp=${diag.lastHttpMethod ?? '-'}:${diag.lastHttpStatus ?? '-'}`
    )
  }

  /**
   * 校验 `agy` 在 `session/new` / `resume` / `fork` 期间是否拿到了上游模型目录：
   * - `agy 1.6.1` 的 `completeSessionSetup` 与 `McpManager.getAdminControls` 共享 `loadCodeAssist` 上游请求；
   * - 当上游 Google 不可达或 TLS 握手超时时，`effectiveModelConfig` 返回空（`configOptions` 缺 `model` 选择器且
   *   `models.availableModels` 为空），同时 `getAdminControls` 走 fail-closed 跳过 `dsh-tools` 连接（`httpReq=0`）；
   * - 此时 0ms 同链路重试必命中负缓存、立即冷启亦徒耗超时，故直接清理残缺会话、按冷却保护优雅退位并抛出
   *   DSH 标准可重试码 `TRANSPORT`，交由 `dsh-llm-retry` 指数退避自愈。
   */
  async #assertUpstreamCatalogReady(input: {
    readonly opName: 'session/new' | 'session/resume' | 'session/fork'
    readonly link: AgentLink
    readonly account: LifecycleAccountRef | undefined
    readonly response: OpenedSessionPayload
    readonly sessionId: string
    readonly bridgeOwner?: string
    readonly mcpServers?: readonly AcpMcpServer[]
    /** 本次调用内已退位旧链路并刚冷启当前进程时，不再重复退位新进程。 */
    readonly skipRetire?: boolean
    readonly cleanupBeforeThrow: () => Promise<void> | void
  }): Promise<void> {
    if (hasAvailableModelCatalog(input.response)) return

    const hasBridge = Boolean(input.bridgeOwner && input.mcpServers && input.mcpServers.length > 0)
    const expectingMcp = Boolean(
      input.bridgeOwner && input.mcpServers && this.#shouldVerifyMcpPreload(input.link, input.mcpServers),
    )
    const diag =
      expectingMcp && input.bridgeOwner ? this.#options.bridge.scopeDiagnostics(input.bridgeOwner) : undefined
    const mcpFailClosed = Boolean(
      expectingMcp &&
        input.bridgeOwner &&
        !this.#options.bridge.hasListedCurrentTools(input.bridgeOwner) &&
        diag?.httpRequests === 0,
    )
    const diagText = expectingMcp && input.bridgeOwner ? this.#formatScopeDiag(input.bridgeOwner) : undefined

    if (hasBridge && input.bridgeOwner) {
      this.#options.bridge.invalidateScope(input.bridgeOwner, `${input.opName} 上游模型目录缺失（疑似上游不可达）`)
    }
    await input.cleanupBeforeThrow()
    const retired = input.skipRetire ? false : await this.tryRetireLinkForUpstreamUnavailable(input.link, input.account)

    this.#options.log?.warn(
      `antigravity-acp: ${input.opName} 返回空模型目录（session=${input.sessionId}` +
        `${diagText ? `，${diagText}` : ''}，mcpFailClosed=${mcpFailClosed}，retired=${retired}），按 TRANSPORT 交由重试策略退避恢复`,
    )
    throw LlmError.fromFailure({
      message: mcpFailClosed
        ? `上游服务暂时不可达：agy acp 在 ${input.opName} 后未返回可用模型目录，且未向 dsh-tools MCP 桥发起任何连接（${diagText}，通常由上游 loadCodeAssist 超时触发管理策略故障闭锁所致）。请检查网络或代理连通性后重试。`
        : `上游服务暂时不可达：agy acp 在 ${input.opName} 后未返回可用模型目录（通常由上游 loadCodeAssist 握手超时或网络波动所致），已中止本轮。请检查网络或代理连通性后重试。`,
      code: AGY_ADAPTER_ERROR.TRANSPORT,
    })
  }

  /**
   * 校验 `agy` 在 `session/new` / `resume` / `fork` 期间是否确实完成了私有 MCP 桥的 `tools/list` 预载：
   * - 上游 `preloadMCPServers` 遇错会静默吞进 `serverState.Error` 并照常返回会话成功，导致首轮以 0 MCP 工具发送给模型；
   * - 第 1 次未就绪：同链路轮换 token 重试一次（快速自愈偶发并发握手抖动）；
   * - 第 2 次仍未就绪：若可优雅退位旧进程，则退位冷启新进程再试一次；
   * - 仍未就绪：明确抛 `AGY_MCP_PRELOAD_FAILED`，绝不放行 0 工具残缺回合。
   */
  async #verifyMcpPreloadOrRecover(input: {
    readonly opName: 'session/new' | 'session/resume' | 'session/fork'
    readonly link: AgentLink
    readonly avoidLink: AgentLink | undefined
    readonly bridgeOwner: string
    readonly mcpServers: readonly AcpMcpServer[]
    readonly sessionId: string
    readonly failureCount: number
    readonly cleanupBeforeRetry: () => Promise<void> | void
  }): Promise<'ok' | 'retry-same-link' | 'retry-fresh-link'> {
    if (!this.#shouldVerifyMcpPreload(input.link, input.mcpServers)) return 'ok'
    if (this.#options.bridge.hasListedCurrentTools(input.bridgeOwner)) return 'ok'

    const diagText = this.#formatScopeDiag(input.bridgeOwner)
    this.#options.bridge.invalidateScope(input.bridgeOwner, `${input.opName} MCP 工具预载未就绪`)
    await input.cleanupBeforeRetry()

    if (input.failureCount === 0) {
      this.#options.log?.warn(
        `antigravity-acp: ${input.opName} 返回但 MCP 桥未收到 tools/list（session=${input.sessionId}，${diagText}），轮换凭证同链路重试`,
      )
      return 'retry-same-link'
    }

    if (input.failureCount === 1 && this.#options.retireLink && input.link !== input.avoidLink) {
      await this.#options.retireLink(input.link).catch(() => undefined)
      this.#options.log?.warn(
        `antigravity-acp: ${input.opName} 同链路重试后 MCP 桥仍未收到 tools/list（session=${input.sessionId}，${diagText}），已优雅退位旧进程并冷启新进程重试`,
      )
      return 'retry-fresh-link'
    }

    this.#options.log?.warn(
      `antigravity-acp: ${input.opName} 连续未能完成 MCP tools/list 预载（session=${input.sessionId}，${diagText}），中止本轮以防无工具空跑`,
    )
    throw LlmError.fromFailure({
      message: `После ${input.opName} agy acp не получил список инструментов MCP dsh-tools (${diagText}). Запрос не отправлен.`,
      code: AGY_ADAPTER_ERROR.MCP_PRELOAD_FAILED,
    })
  }

  /* ── 统一模型缺失退位重试编排器 ─────────────────────────────────── */

  async #withModelRecovery<T>(input: {
    readonly opLabel: 'session/new' | 'session/resume' | 'session/fork' | '压缩临时 session/fork'
    readonly model: string
    readonly account: LifecycleAccountRef | undefined
    readonly signal?: AbortSignal
    readonly initialAttempt?: number
    readonly initialAvoidLink?: AgentLink
    /** 成功产出非空会话结果后、释放本次建连引用前调用，用于无间隙交接给调用方的流生命周期引用。 */
    readonly onLinkAcquired?: (link: AgentLink) => void
    readonly run: (ctx: RecoveryAttemptContext) => Promise<RecoveryStepResult<T>>
    readonly onAbort?: () => void
    readonly onTerminalError?: (error: unknown, link: AgentLink) => Promise<T> | T
  }): Promise<T> {
    let avoidLink = input.initialAvoidLink
    let modelAttempt = input.initialAttempt ?? 0

    // 最多 5 轮迭代：兼容模型目录退位（1 次）与 MCP 预载自愈（同链路 1 次 + 退位冷启 1 次）。
    for (let iter = 0; iter < 5; iter += 1) {
      if (modelAttempt > 1) break
      let link: AgentLink
      try {
        link = await this.#options.getLink(this.#options.handlers, input.signal)
      } catch (error) {
        if (input.signal?.aborted) {
          input.onAbort?.()
          throwIfAborted(input.signal)
        }
        const transient = translateTransientLinkError(error, input.opLabel)
        if (transient) throw transient
        throw error
      }
      if (input.account && this.#options.resolveAccount)
        assertSameAccount(input.account, this.#options.resolveAccount())
      this.#options.observeLink(link)
      this.#options.retainLink?.(link)
      const cleanups: Array<() => void> = []
      const ctx: RecoveryAttemptContext = {
        link,
        attempt: modelAttempt,
        avoidLink,
        onFail(fn) {
          cleanups.push(fn)
        },
      }
      try {
        const result = await input.run(ctx)
        if (result.retry) {
          if (result.avoidCurrentLink !== false) avoidLink = link
          if (result.countModelAttempt !== false) modelAttempt += 1
          continue
        }
        if (result.value !== undefined) {
          input.onLinkAcquired?.(link)
        }
        return result.value
      } catch (error) {
        const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
        if (missingModel) this.#options.coordinator.markLinkConfigDirty(link)
        for (const fn of cleanups) fn()

        if (input.signal?.aborted) {
          input.onAbort?.()
          throwIfAborted(input.signal)
        }
        if (
          missingModel &&
          modelAttempt === 0 &&
          link !== avoidLink &&
          (await this.tryRetireLinkForMissingModel(link, input.model, input.account))
        ) {
          this.#options.log?.warn(
            `antigravity-acp: ${input.opLabel} 选型命中 Unknown model ID（${input.model}），已优雅退位旧进程并冷启新进程重试`,
          )
          avoidLink = link
          modelAttempt += 1
          continue
        }
        if (input.onTerminalError) {
          return await input.onTerminalError(error, link)
        }
        throw error
      } finally {
        this.#options.releaseLink?.(link)
      }
    }
    throw new Error(`unreachable: ${input.opLabel} model recovery loop exhausted`)
  }

  /* ── 新建 / 恢复 / 分叉 ──────────────────────────────────────────── */

  async openNew(
    bridgeOwner: string,
    options: GenerateOptions,
    account: LifecycleAccountRef | undefined,
    promptTimeoutMs?: number,
    attempt = 0,
    avoidLink?: AgentLink,
    onLinkAcquired?: (link: AgentLink) => void,
  ): Promise<NewSessionResult> {
    const tools = options.tools ?? []
    const ephemeral = options.purpose !== undefined
    let mcpPreloadFailures = 0
    return await this.#withModelRecovery<NewSessionResult>({
      opLabel: 'session/new',
      model: options.model,
      account,
      signal: options.signal,
      initialAttempt: attempt,
      initialAvoidLink: avoidLink,
      onLinkAcquired,
      run: async ({ link, attempt: curAttempt, avoidLink: curAvoid, onFail }) => {
        throwIfAborted(options.signal)
        let bridgeBegun = false
        let sessionId: string | undefined
        onFail(() => {
          if (bridgeBegun) this.#options.bridge.invalidateScope(bridgeOwner, '会话初始化失败')
          void this.#closeSessionAndNotifyIfEphemeral(link, sessionId, ephemeral, account)
        })

        const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
        bridgeBegun = tools.length > 0

        // 仅显式 one-shot `options.system` 走 `_meta.antigravity.systemPrompt.append`。
        // 严禁将 DSH 主循环的前导 `role === 'system'` 提升进 `systemPrompt.append`（见 claims.md #39）。
        const systemViaMeta = Boolean(options.system) && link.supportsSystemPromptAppend()
        const timeoutMs = Math.min(promptTimeoutMs ?? 1_800_000, DEFAULT_SESSION_OPEN_TIMEOUT_MS)
        const session = await link.newSession(
          {
            cwd: this.#resolveCwd(options.sessionId),
            mcpServers,
            _meta: buildSessionMeta({
              hasBridgeTools: mcpServers.length > 0,
              ...(systemViaMeta && options.system ? { systemAppend: options.system } : {}),
            }),
          },
          { signal: options.signal, timeoutMs },
        )
        sessionId = session.sessionId
        this.observeSessionTier(session._meta, account)
        throwIfAborted(options.signal)

        await this.#assertUpstreamCatalogReady({
          opName: 'session/new',
          link,
          account,
          response: session,
          sessionId,
          bridgeOwner,
          mcpServers,
          skipRetire: curAvoid !== undefined,
          cleanupBeforeThrow: () => {
            const brokenId = sessionId
            sessionId = undefined
            bridgeBegun = false
            return this.#closeSessionAndNotifyIfEphemeral(link, brokenId, true, account)
          },
        })

        if (
          await this.#shouldRetryMissingModel(
            'session/new',
            curAttempt,
            link,
            curAvoid,
            session.configOptions,
            options.model,
            account,
          )
        ) {
          if (bridgeBegun) this.#options.bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试')
          void this.#closeSessionAndNotifyIfEphemeral(link, sessionId, ephemeral, account)
          return { retry: true }
        }

        const mcpCheck = await this.#verifyMcpPreloadOrRecover({
          opName: 'session/new',
          link,
          avoidLink: curAvoid,
          bridgeOwner,
          mcpServers,
          sessionId,
          failureCount: mcpPreloadFailures,
          cleanupBeforeRetry: () => {
            const brokenId = sessionId
            sessionId = undefined
            bridgeBegun = false
            return this.#closeSessionAndNotifyIfEphemeral(link, brokenId, true, account)
          },
        })
        if (mcpCheck !== 'ok') {
          mcpPreloadFailures += 1
          return { retry: true, avoidCurrentLink: mcpCheck === 'retry-fresh-link', countModelAttempt: false }
        }

        const configOptions = await this.#syncOpenedSession({
          account,
          link,
          sessionId,
          response: session,
          options,
          authoritative: !ephemeral,
        })
        return { retry: false, value: { link, sessionId, systemViaMeta, configOptions } }
      },
      onTerminalError: (error) => {
        const transient = translateTransientLinkError(error, 'session/new')
        if (transient) throw transient
        throw error
      },
    })
  }

  async resume(
    chatKey: string,
    bridgeOwner: string,
    entry: SessionMapEntry,
    options: GenerateOptions,
    promptTimeoutMs: number | undefined,
    account: LifecycleAccountRef | undefined,
    needsConfigUpdate = false,
    attempt = 0,
    avoidLink?: AgentLink,
    onLinkAcquired?: (link: AgentLink) => void,
    recoverMissing = false,
  ): Promise<LiveSession | undefined> {
    const closing = this.#pendingCloses.get(entry.sessionId)
    if (closing) await closing
    const tools = options.tools ?? []
    let mcpPreloadFailures = 0

    return await this.#withModelRecovery<LiveSession | undefined>({
      opLabel: 'session/resume',
      model: options.model,
      account,
      signal: options.signal,
      initialAttempt: attempt,
      initialAvoidLink: avoidLink,
      onLinkAcquired,
      run: async ({ link, attempt: curAttempt, avoidLink: curAvoid, onFail }) => {
        let bridgeBegun = false
        onFail(() => {
          if (bridgeBegun) this.#options.bridge.invalidateScope(bridgeOwner, '恢复失败')
        })
        const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
        bridgeBegun = tools.length > 0
        const timeoutMs = Math.min(promptTimeoutMs ?? 1_800_000, 120_000)
        const response = await link.resumeSession(
          {
            sessionId: entry.sessionId,
            cwd: entry.cwd || this.#resolveCwd(options.sessionId),
            mcpServers,
            _meta: buildSessionMeta({ hasBridgeTools: mcpServers.length > 0 }),
          },
          { signal: options.signal, timeoutMs },
          recoverMissing,
        )
        throwIfAborted(options.signal)

        await this.#assertUpstreamCatalogReady({
          opName: 'session/resume',
          link,
          account,
          response,
          sessionId: entry.sessionId,
          bridgeOwner,
          mcpServers,
          skipRetire: curAvoid !== undefined,
          cleanupBeforeThrow: async () => {
            bridgeBegun = false
            await this.closeSessionQuietly(link, entry.sessionId)
          },
        })

        if (
          await this.#shouldRetryMissingModel(
            'session/resume',
            curAttempt,
            link,
            curAvoid,
            response.configOptions,
            options.model,
            account,
          )
        ) {
          this.#options.bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试恢复')
          return { retry: true }
        }

        const mcpCheck = await this.#verifyMcpPreloadOrRecover({
          opName: 'session/resume',
          link,
          avoidLink: curAvoid,
          bridgeOwner,
          mcpServers,
          sessionId: entry.sessionId,
          failureCount: mcpPreloadFailures,
          cleanupBeforeRetry: async () => {
            await this.closeSessionQuietly(link, entry.sessionId)
          },
        })
        if (mcpCheck !== 'ok') {
          mcpPreloadFailures += 1
          return { retry: true, avoidCurrentLink: mcpCheck === 'retry-fresh-link', countModelAttempt: false }
        }

        const configOptions = await this.#syncOpenedSession({
          account,
          link,
          sessionId: entry.sessionId,
          response,
          options,
          authoritative: false,
        })
        this.#options.log?.info(
          `antigravity-acp: 已恢复 ACP 会话 session=${entry.sessionId} sent=${entry.sentCount}` +
            `${needsConfigUpdate ? `（原位切换配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}，免重放）` : ''}`,
        )
        return {
          retry: false,
          value: this.#options.coordinator.registerResumed({
            key: chatKey,
            entry,
            link,
            usesTools: tools.length > 0,
            route: routeFingerprint(options),
            routeBase: routeBaseFingerprint(options),
            routeSystem: routeSystemFingerprint(options),
            configOptions,
            systemDigest: systemMessagesDigest(options.messages),
            accountId: account?.id,
            accountRevision: account?.revision,
          }),
        }
      },
      onAbort: () => {
        this.#options.coordinator.drop(chatKey, false)
      },
      onTerminalError: async (error) => {
        if (
          error instanceof LlmError &&
          (error.code === AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED ||
            error.code === AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH ||
            error.code === AGY_ADAPTER_ERROR.MCP_PRELOAD_FAILED ||
            error.code === AGY_ADAPTER_ERROR.TRANSPORT ||
            error.code === AGY_ADAPTER_ERROR.TIMEOUT)
        ) {
          this.#options.coordinator.drop(chatKey, false)
          throw error
        }
        // 瞬态链路中断（AGY_LINK_CLOSED）或请求超时（AGY_REQUEST_TIMEOUT / AGY_HANDSHAKE_TIMEOUT）
        // 并不意味着远端 ACP 会话已损坏；保留持久化映射并按 DSH 标准可重试码交由 dsh-llm-retry 退避恢复。
        const transient = translateTransientLinkError(error, 'session/resume')
        if (transient) {
          this.#options.coordinator.drop(chatKey, false)
          throw transient
        }
        // 远端明确返回 `-32002`（会话不存在）时将磁盘映射标记为 `resetPending: true`（不删除条目），
        // 确保同进程重试及进程重启后均可安全走 `reset-fresh` 自愈而非永久锁死（Issue #23）；
        // 其余失败（Unknown model ID、超时、断链等）保留原有效磁盘映射以便后续 resume（Issue #15）。
        const errText = error instanceof Error ? error.message : String(error)
        const unreadableSession =
          error instanceof AgentLinkError &&
          error.code === AGY_LINK_ERROR.AGENT_REFUSED &&
          error.jsonRpc?.code === -32603 &&
          /Failed to read session |Session not found/i.test(error.jsonRpc.message ?? errText)
        const notFound = isResourceNotFoundError(error) || unreadableSession
        if (notFound) {
          this.#options.coordinator.markResetPending(chatKey, { entry, allowFreshRetry: true })
          await this.#options.coordinator.flushStore()
          // -32002 / нечитаемая сессия при resume — запрос ещё не отправлялся. После session/prompt такого повтора нет.
          if (recoverMissing) return undefined
        } else {
          this.#options.coordinator.drop(chatKey, false)
        }
        const detail = notFound
          ? `远端 ACP 会话不存在或已失效（-32002）：${error instanceof Error ? error.message : String(error)}`
          : `session/resume 失败：${error instanceof Error ? error.message : String(error)}`
        throw LlmError.fromFailure({
          message: `Не удалось возобновить сессию ACP (${detail}). Откройте новый чат.`,
          code: AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
        })
      },
    })
  }

  async fork(
    chatKey: string,
    bridgeOwner: string,
    parentEntry: EvaluatedRecord,
    options: GenerateOptions,
    promptTimeoutMs: number | undefined,
    account: LifecycleAccountRef | undefined,
    needsConfigUpdate = false,
    attempt = 0,
    avoidLink?: AgentLink,
    onLinkAcquired?: (link: AgentLink) => void,
  ): Promise<LiveSession | undefined> {
    const parentClosing = this.#pendingCloses.get(parentEntry.sessionId)
    if (parentClosing) {
      await parentClosing
      throwIfAborted(options.signal)
    }
    const tools = options.tools ?? []
    let mcpPreloadFailures = 0

    return await this.#withModelRecovery<LiveSession | undefined>({
      opLabel: 'session/fork',
      model: options.model,
      account,
      signal: options.signal,
      initialAttempt: attempt,
      initialAvoidLink: avoidLink,
      onLinkAcquired,
      run: async ({ link, attempt: curAttempt, avoidLink: curAvoid, onFail }) => {
        let bridgeBegun = false
        let forkedSessionId: string | undefined
        onFail(() => {
          if (bridgeBegun) this.#options.bridge.invalidateScope(bridgeOwner, '分叉失败')
          void this.closeSessionQuietly(link, forkedSessionId)
        })

        const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
        bridgeBegun = tools.length > 0

        const timeoutMs = Math.min(promptTimeoutMs ?? 1_800_000, 120_000)
        const response = await link.forkSession(
          {
            sessionId: parentEntry.sessionId,
            cwd: this.#resolveCwd(options.sessionId),
            mcpServers,
            _meta: buildSessionMeta({ hasBridgeTools: mcpServers.length > 0 }),
          },
          { signal: options.signal, timeoutMs },
        )
        forkedSessionId = response.sessionId
        throwIfAborted(options.signal)

        await this.#assertUpstreamCatalogReady({
          opName: 'session/fork',
          link,
          account,
          response,
          sessionId: forkedSessionId,
          bridgeOwner,
          mcpServers,
          skipRetire: curAvoid !== undefined,
          cleanupBeforeThrow: () => {
            const brokenId = forkedSessionId
            forkedSessionId = undefined
            bridgeBegun = false
            return this.#closeSessionAndNotifyIfEphemeral(link, brokenId, true, account)
          },
        })

        if (
          await this.#shouldRetryMissingModel(
            'session/fork',
            curAttempt,
            link,
            curAvoid,
            response.configOptions,
            options.model,
            account,
          )
        ) {
          if (bridgeBegun) this.#options.bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试分叉')
          void this.closeSessionQuietly(link, forkedSessionId)
          return { retry: true }
        }

        const mcpCheck = await this.#verifyMcpPreloadOrRecover({
          opName: 'session/fork',
          link,
          avoidLink: curAvoid,
          bridgeOwner,
          mcpServers,
          sessionId: forkedSessionId,
          failureCount: mcpPreloadFailures,
          cleanupBeforeRetry: () => {
            const brokenId = forkedSessionId
            forkedSessionId = undefined
            bridgeBegun = false
            return this.#closeSessionAndNotifyIfEphemeral(link, brokenId, true, account)
          },
        })
        if (mcpCheck !== 'ok') {
          mcpPreloadFailures += 1
          return { retry: true, avoidCurrentLink: mcpCheck === 'retry-fresh-link', countModelAttempt: false }
        }

        const configOptions = await this.#syncOpenedSession({
          account,
          link,
          sessionId: forkedSessionId,
          response,
          options,
          authoritative: false,
        })
        this.#options.log?.info(
          `antigravity-acp: 已免重放分叉 ACP 会话 parent=${parentEntry.sessionId} -> session=${forkedSessionId} sent=${parentEntry.sentCount}` +
            `${needsConfigUpdate ? `（同步配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}）` : ''}`,
        )
        return {
          retry: false,
          value: this.#options.coordinator.registerForked({
            key: chatKey,
            sessionId: forkedSessionId,
            parentEntry,
            link,
            usesTools: tools.length > 0,
            route: routeFingerprint(options),
            routeBase: routeBaseFingerprint(options),
            routeSystem: routeSystemFingerprint(options),
            configOptions,
            systemDigest: systemMessagesDigest(options.messages),
            accountId: account?.id,
            accountRevision: account?.revision,
          }),
        }
      },
      onTerminalError: (error) => {
        if (isResourceNotFoundError(error)) {
          this.#options.log?.warn('antigravity-acp: session/fork 父 ACP 会话已不存在（-32002），将回退到新会话冷重放')
          return undefined
        }
        if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY) {
          throw LlmError.fromFailure({ message: error.message, code: AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY })
        }
        const transient = translateTransientLinkError(error, 'session/fork')
        if (transient) throw transient
        throw error
      },
    })
  }

  /**
   * 为一次性上下文压缩（`purpose === 'compaction'`）分叉只读临时 ACP 会话：
   * - 不挂载 MCP 桥工具（`mcpServers: []`），不写入 `SessionCoordinator` 内存表与 `sessions.json`；
   * - 重新注入 `_meta.antigravity.systemPrompt.append`（`session/fork` 不自动继承父会话 systemPrompt，见 claims #51）；
   * - 上游不支持 `session/fork` 或源会话已不存在（`-32002`）时返回 `undefined` 平滑回退冷重放，不触碰源会话映射。
   */
  async forkEphemeral(
    sourceSessionId: string,
    options: GenerateOptions,
    promptTimeoutMs: number | undefined,
    account: LifecycleAccountRef | undefined,
    needsConfigUpdate = false,
    forkMessageId?: string,
    attempt = 0,
    avoidLink?: AgentLink,
    onLinkAcquired?: (link: AgentLink) => void,
  ): Promise<NewSessionResult | undefined> {
    return await this.#withModelRecovery<NewSessionResult | undefined>({
      opLabel: '压缩临时 session/fork',
      model: options.model,
      account,
      signal: options.signal,
      initialAttempt: attempt,
      initialAvoidLink: avoidLink,
      onLinkAcquired,
      run: async ({ link, attempt: curAttempt, avoidLink: curAvoid, onFail }) => {
        if (!link.supportsForkSession()) {
          return { retry: false, value: undefined }
        }
        throwIfAborted(options.signal)

        const pendingClose = this.#pendingCloses.get(sourceSessionId)
        if (pendingClose) {
          await pendingClose
          throwIfAborted(options.signal)
        }

        let forkedSessionId: string | undefined
        onFail(() => {
          void this.#closeSessionAndNotifyIfEphemeral(link, forkedSessionId, true, account)
        })

        const timeoutMs = Math.min(promptTimeoutMs ?? 1_800_000, 120_000)
        const systemViaMeta = Boolean(options.system && link.supportsSystemPromptAppend())
        const response = await link.forkSession(
          {
            sessionId: sourceSessionId,
            cwd: this.#resolveCwd(options.sessionId),
            mcpServers: [],
            _meta: buildSessionMeta({
              hasBridgeTools: false,
              ...(systemViaMeta ? { systemAppend: options.system } : {}),
              ...(forkMessageId ? { forkMessageId } : {}),
            }),
          },
          { signal: options.signal, timeoutMs },
        )
        forkedSessionId = response.sessionId
        throwIfAborted(options.signal)

        await this.#assertUpstreamCatalogReady({
          opName: 'session/fork',
          link,
          account,
          response,
          sessionId: forkedSessionId,
          skipRetire: curAvoid !== undefined,
          cleanupBeforeThrow: () => {
            const brokenId = forkedSessionId
            forkedSessionId = undefined
            return this.#closeSessionAndNotifyIfEphemeral(link, brokenId, true, account)
          },
        })

        if (
          await this.#shouldRetryMissingModel(
            'session/fork',
            curAttempt,
            link,
            curAvoid,
            response.configOptions,
            options.model,
            account,
          )
        ) {
          void this.#closeSessionAndNotifyIfEphemeral(link, forkedSessionId, true, account)
          return { retry: true }
        }

        const configOptions = await this.#syncOpenedSession({
          account,
          link,
          sessionId: forkedSessionId,
          response,
          options,
          authoritative: false,
        })
        this.#options.log?.info(
          `antigravity-acp: 已为上下文压缩免重放分叉临时 ACP 会话 source=${sourceSessionId} -> session=${forkedSessionId}` +
            `${forkMessageId ? ` messageId=${forkMessageId}` : ''}` +
            `${needsConfigUpdate ? `（同步配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}）` : ''}`,
        )
        return {
          retry: false,
          value: {
            link,
            sessionId: forkedSessionId,
            systemViaMeta,
            configOptions,
          },
        }
      },
      onTerminalError: (error) => {
        const invalidForkPoint =
          forkMessageId !== undefined &&
          error instanceof AgentLinkError &&
          error.code === AGY_LINK_ERROR.AGENT_REFUSED &&
          error.jsonRpc?.code === -32602
        if (
          isResourceNotFoundError(error) ||
          invalidForkPoint ||
          (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY)
        ) {
          this.#options.log?.warn(
            `antigravity-acp: 压缩临时 session/fork 不可用（${error instanceof Error ? error.message : String(error)}），将回退到冷重放摘要`,
          )
          return undefined
        }
        const transient = translateTransientLinkError(error, '压缩临时 session/fork')
        if (transient) throw transient
        throw error
      },
    })
  }

  /* ── 内部共享步骤 ────────────────────────────────────────────────── */

  async #prepareBridgeRegistration(
    tools: NonNullable<GenerateOptions['tools']>,
    bridgeOwner: string,
    signal?: AbortSignal,
  ): Promise<AcpMcpServer[]> {
    if (tools.length === 0) {
      this.#options.bridge.invalidateScope(bridgeOwner, '本轮未启用工具，作废旧工具作用域')
      return []
    }
    this.#options.bridge.beginRound(tools, bridgeOwner)
    if (!this.#options.bridge.listening) await this.#options.bridge.start()
    throwIfAborted(signal)
    return this.#options.bridge.acpRegistration(bridgeOwner)
  }

  async #shouldRetryMissingModel(
    opName: 'session/new' | 'session/resume' | 'session/fork',
    attempt: number,
    link: AgentLink,
    avoidLink: AgentLink | undefined,
    configOptions: readonly SessionConfigOption[] | null | undefined,
    model: string,
    account: LifecycleAccountRef | undefined,
  ): Promise<boolean> {
    if (attempt !== 0 || link === avoidLink || !isModelMissingFromConfigOptions(configOptions, model)) {
      return false
    }
    this.#options.coordinator.markLinkConfigDirtyIfModelMissing(link, configOptions)
    if (!(await this.tryRetireLinkForMissingModel(link, model, account))) return false
    this.#options.log?.warn(
      `antigravity-acp: ${opName} 返回的模型列表缺失 ${model}（疑似常驻 ACP 进程目录残缺），已优雅退位旧进程并冷启新进程重试`,
    )
    return true
  }

  async #syncOpenedSession(input: {
    account: LifecycleAccountRef | undefined
    link: AgentLink
    sessionId: string
    response: OpenedSessionPayload
    options: GenerateOptions
    authoritative: boolean
  }): Promise<readonly SessionConfigOption[] | undefined> {
    const { link, sessionId, response, options, authoritative } = input
    if (this.#options.catalog.acceptsAccount(input.account)) {
      this.#options.catalog.observeConfigOptions(response.configOptions, { authoritative })
      this.#options.catalog.observeAvailableModels(response)
    }
    const drifted = this.#options.coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions)
    if (authoritative && drifted > 0) {
      this.#options.log?.warn(
        `antigravity-acp: 观测到上游模型列表收缩，已标记同链路 ${drifted} 个会话下次复用前强制校准模型`,
      )
    }
    const updated = await applySessionSelection({
      link,
      sessionId,
      configOptions: response.configOptions,
      model: options.model,
      effort: options.reasoningEffort,
      signal: options.signal,
      log: this.#options.log,
    })
    this.clearModelRecoveryCooldown(options.model, this.#options.resolveAccount?.())
    this.clearUpstreamUnavailableCooldown(this.#options.resolveAccount?.())
    if (updated && this.#options.catalog.acceptsAccount(input.account)) {
      this.#options.catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
    }
    await enforceDefaultAgentMode({
      link,
      sessionId,
      modes: response.modes,
      signal: options.signal,
      log: this.#options.log,
    })
    return updated ?? response.configOptions ?? undefined
  }
}

export function isModelMissingFromConfigOptions(
  configOptions: readonly SessionConfigOption[] | null | undefined,
  model: string,
): boolean {
  const selector = findModelSelector(configOptions)
  if (!selector || selector.options.length === 0) return false
  return !selector.options.some((opt) => opt.value === model)
}

/** 判断 `session/new` / `resume` / `fork` 响应是否携带了上游可用模型目录（`configOptions.model` 或 `models.availableModels`）。 */
export function hasAvailableModelCatalog(response: OpenedSessionPayload): boolean {
  const selector = findModelSelector(response.configOptions)
  if (selector && selector.options.length > 0) return true
  const available = response.models?.availableModels
  return Array.isArray(available) && available.length > 0
}

/**
 * 构造 ACP `session/new` / `session/resume` / `session/fork` 的 `_meta`：
 * - 始终携带 `disableBuiltInTools: true`；
 * - 当挂载私有 DSH MCP 桥工具时，同时声明 `_meta.antigravity.eagerMcpServers: ['dsh-tools']`
 *   （适配 `agy 1.5.26+` 默认通过内置 `call_mcp_tool` 懒加载 MCP 工具的变化，
 *   与 `tools/list` 上的 `antigravity/alwaysLoad` 构成双保险；`agy 1.5.25` 实测兼容忽略该字段）；
 * - 仅显式 one-shot `options.system` 追加 `systemPrompt.append`。
 */
export function buildSessionMeta(
  options: { hasBridgeTools?: boolean; systemAppend?: string; forkMessageId?: string } = {},
): Record<string, unknown> {
  const antigravity: Record<string, unknown> = {}
  if (options.hasBridgeTools) {
    antigravity.eagerMcpServers = [BRIDGE_MCP_SERVER_NAME]
  }
  if (options.systemAppend) {
    antigravity.systemPrompt = { append: options.systemAppend }
  }
  return {
    disableBuiltInTools: true,
    ...(Object.keys(antigravity).length > 0 ? { antigravity } : {}),
    ...(options.forkMessageId ? { jetbrains: { air: { fork: { messageId: options.forkMessageId } } } } : {}),
  }
}

/** 提取 `agy 1.5.25+` `session/new` 响应中 `_meta.antigravity.tier.name` 套餐名。 */
export function extractAntigravityTierName(meta: unknown): string | undefined {
  if (!isRecord(meta) || !isRecord(meta.antigravity) || !isRecord(meta.antigravity.tier)) return undefined
  const name = meta.antigravity.tier.name
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined
}
