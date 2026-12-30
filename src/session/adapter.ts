/**
 * 方案 A 薄外观 LlmAdapter：
 *
 * 职责严格收敛为对外 `LlmAdapter` 契约、入站事件路由、空闲回收与生命周期装配：
 * - 单回合流式编排与工具续轮委派给 `RoundOrchestrator`；
 * - 并发回合索引、对话锁、取消宽限与链路计数委派给 `TurnRegistry`；
 * - 会话打开 / 恢复 / 分叉与模型目录缺失退位冷却委派给 `SessionLifecycleService`；
 * - 会话复用与持久化判断委派给 `SessionCoordinator`；
 * - 单回合流式状态机与 MCP 桥分别委派给 `PromptTurn` 与 `McpToolBridge`。
 */
import { randomUUID } from 'node:crypto'
import type { AnyRequest, RequestPermissionRequest, SessionNotification } from '@agentclientprotocol/sdk'
import type {
  GenerateOptions as LlmGenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { QuotaFailoverRequest, QuotaFailoverResult } from '../accounts/failover.js'
import { McpToolBridge } from '../bridge/mcp-bridge.js'
import { throwIfAborted, withAbort } from '../core/abort.js'
import { toLlmError } from '../core/errors.js'
import type { AgentLink, AgentLinkHandlers } from '../protocol/agent-link.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import type { CatalogStore, SessionModelsContainer } from './catalog-store.js'
import { findModelSelector } from './model-router.js'
import { classifyTurnOutcome, RoundOrchestrator, type RoundOrchestratorDeps } from './round-orchestrator.js'
import { SessionCoordinator } from './session-coordinator.js'
import type { LifecycleAccountRef, LifecycleLog } from './session-lifecycle.js'
import {
  AGY_ADAPTER_ERROR,
  buildSessionMeta,
  extractAntigravityTierName,
  SessionLifecycleService,
} from './session-lifecycle.js'
import { reusableSessionKey } from './session-reuse.js'
import type { SessionStore } from './session-store.js'
import { type ImageReader, isCompactionCheckpointMessage } from './transcript.js'
import { TurnRegistry } from './turn-registry.js'
import { AGY_TURN_ERROR } from './turn-runner.js'

type GenerateOptions = LlmGenerateOptions<string>

export const AGY_PROVIDER_ID = PROVIDER_ID
export { AGY_ADAPTER_ERROR, buildSessionMeta, classifyTurnOutcome, extractAntigravityTierName }
export type AdapterLog = LifecycleLog
export type AdapterAccountRef = LifecycleAccountRef

export interface AntigravityAdapterOptions {
  catalog: CatalogStore
  getLink: (handlers: AgentLinkHandlers, signal?: AbortSignal) => Promise<AgentLink>
  recycleLink: (link: AgentLink) => Promise<void>
  /** 优雅退位指定污染链路（不中断同进程其它在途并发对话），下一次 `getLink` 冷启新进程。 */
  retireLink?: (link: AgentLink) => Promise<boolean | undefined> | Promise<void>
  /** 同一 `(account, model)` 触发进程退位自愈的最小冷却间隔（毫秒，默认 60s，防真下线模型死循环重启）。 */
  modelRecoveryCooldownMs?: number
  /** 上游 `loadCodeAssist` 不可达触发进程退位自愈的最小冷却间隔（毫秒，默认 30s，防断网期间进程重启风暴）。 */
  upstreamUnavailableCooldownMs?: number
  /** 是否在 `session/new` / `resume` / `fork` 后校验 MCP 桥已收到 `tools/list`；默认对真实 `AgentLink` 开启。 */
  verifyMcpPreload?: boolean
  resolveAccount?: () => AdapterAccountRef | undefined
  isNewUserTurn?: (sessionId: string, messageId: string, since: number) => boolean
  isActiveTurnDriver?: (sessionId: string, messageId: string, since: number) => boolean
  failoverAccountOnQuota?: (request: QuotaFailoverRequest) => Promise<QuotaFailoverResult | undefined>
  /** 在新回合、目录发现及冷探测读取账号前同步；不打断同一 prompt 的工具续轮。 */
  beforeResolveAccount?: () => Promise<void>
  resolveSessionHeader?: RoundOrchestratorDeps['resolveSessionHeader']
  /** 动态解析指定 DSH 会话当前权威工作区目录（`workingDirectory.get(session) ?? session.header.cwd`），避免误用宿主 `process.cwd()`（Issue #29）。 */
  resolveSessionCwd?: (dshSessionId: GenerateOptions['sessionId']) => string | undefined
  /** 一次性辅助会话（`purpose !== undefined`）关闭后的磁盘清理回调（异步执行 `agy conversations clean --yes <id>`）。 */
  onEphemeralSessionClosed?: (sessionId: string, account?: AdapterAccountRef) => void
  /** 从 `session/new` 响应的 `_meta.antigravity.tier.name` 观察到当前账号订阅套餐名时的回调。 */
  onTierObserved?: (tierName: string, account?: AdapterAccountRef) => void
  /** Уведомление о завершении шага `session/prompt` для оперативного обновления плашки квот. */
  onPromptActivitySettled?: (account?: AdapterAccountRef) => void
  onLinkIdle?: (link: AgentLink) => void
  sessionStore?: SessionStore
  cwd?: string
  readSettings: () => {
    resumeSessions?: boolean
    autoSwitchAccountOnQuota?: boolean
    cancelGraceMs?: number
    idleRecycleMs?: number
    promptTimeoutMs?: number
    bridgeParkSettleMs?: number
    enableNativeImageGeneration?: boolean
  }
  readImage?: ImageReader
  canReadImages?: () => boolean
  log?: AdapterLog
}

interface InflightDiscovery {
  readonly accountKey: string
  readonly abort: AbortController
  readonly promise: Promise<readonly LlmModelInfo[]>
  waiters: number
}

export class AntigravityAcpAdapter extends LlmAdapter implements AsyncDisposable {
  readonly #bridge: McpToolBridge
  readonly #catalog: CatalogStore
  readonly #coordinator: SessionCoordinator
  readonly #registry: TurnRegistry
  readonly #lifecycle: SessionLifecycleService
  readonly #orchestrator: RoundOrchestrator
  readonly #options: AntigravityAdapterOptions
  readonly #cwd: string
  readonly #handlers: AgentLinkHandlers
  #discoverInflight: InflightDiscovery | undefined
  #currentLink: AgentLink | undefined
  #idleTimer: ReturnType<typeof setTimeout> | undefined
  #activeStreams = 0
  #disposed = false

  constructor(options: AntigravityAdapterOptions) {
    super()
    this.#options = options
    this.#catalog = options.catalog
    this.#cwd = options.cwd ?? process.cwd()
    this.#bridge = new McpToolBridge({
      onToolsListed: (diag) => {
        if (diag.compacted || diag.routedTools > 0) {
          this.#options.log?.info(
            `antigravity-acp: MCP tools/list total=${diag.totalTools} exposed=${diag.exposedTools}` +
              ` routed=${diag.routedTools} bytes=${diag.rawBytes}→${diag.exposedBytes}B` +
              ` estAgy=${diag.estimatedAgyBytes}B (~${diag.estimatedAgyTokens} tok)`,
          )
        }
      },
      onError: (context, error) => {
        this.#options.log?.warn(`antigravity-acp: MCP 桥 ${context}`, error)
      },
    })
    this.#coordinator = new SessionCoordinator(
      this.#cwd,
      options.sessionStore,
      options.isNewUserTurn,
      options.isActiveTurnDriver,
    )
    this.#registry = new TurnRegistry({ onLinkIdle: options.onLinkIdle })
    this.#handlers = {
      onSessionUpdate: (notification) => this.#dispatchUpdate(notification),
      onRequestPermission: (request) => this.#dispatchPermission(request),
      onUnexpectedAgentRequest: (_method, request) => this.#dispatchUnexpected(request),
    }
    this.#lifecycle = new SessionLifecycleService({
      cwd: this.#cwd,
      resolveCwd: (dshSessionId) => this.#resolveCwd(dshSessionId),
      bridge: this.#bridge,
      catalog: this.#catalog,
      coordinator: this.#coordinator,
      handlers: this.#handlers,
      getLink: options.getLink,
      observeLink: (link) => this.#observeLink(link),
      retainLink: (link) => this.#registry.retainLinkStream(link),
      releaseLink: (link) => this.#registry.releaseLinkStream(link),
      retireLink: options.retireLink
        ? async (link) => {
            const res = await options.retireLink!(link)
            return typeof res === 'boolean' ? res : undefined
          }
        : undefined,
      modelRecoveryCooldownMs: options.modelRecoveryCooldownMs,
      upstreamUnavailableCooldownMs: options.upstreamUnavailableCooldownMs,
      verifyMcpPreload: options.verifyMcpPreload,
      resolveAccount: options.resolveAccount,
      onTierObserved: options.onTierObserved,
      onEphemeralSessionClosed: options.onEphemeralSessionClosed,
      log: options.log,
    })
    this.#orchestrator = new RoundOrchestrator({
      cwd: this.#cwd,
      resolveCwd: (dshSessionId) => this.#resolveCwd(dshSessionId),
      bridge: this.#bridge,
      catalog: this.#catalog,
      coordinator: this.#coordinator,
      registry: this.#registry,
      lifecycle: this.#lifecycle,
      readSettings: options.readSettings,
      failoverAccountOnQuota: options.failoverAccountOnQuota,
      beforeResolveAccount: options.beforeResolveAccount ? (signal) => this.#syncAccount(signal) : undefined,
      resolveAccount: options.resolveAccount,
      resolveSessionHeader: options.resolveSessionHeader,
      imageOptions: (signal) => this.#imageOptions(signal),
      isDisposed: () => this.#disposed,
      isLinkBusy: (link) => this.isLinkBusy(link),
      cleanupEphemeralSession: (link, sessionId, bridgeOwner, account) =>
        this.#cleanupEphemeralSession(link, sessionId, bridgeOwner, account),
      recycleLinkQuietly: (link) => this.#recycleLinkQuietly(link),
      onPromptActivitySettled: options.onPromptActivitySettled,
      log: options.log,
    })
  }

  get busy(): boolean {
    return this.#activeStreams > 0 || this.#registry.hasActiveOrCancelling
  }

  /** 指定 `AgentLink` 上是否仍有活跃流、挂起工具续轮或未确认取消。 */
  isLinkBusy(link: AgentLink): boolean {
    return this.#registry.isLinkBusy(link)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Antigravity (ACP)' }
  }

  async #syncAccount(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal)
    if (!this.#disposed && this.#options.beforeResolveAccount) {
      // 单个等待方取消不应中止其他回合共用的同步任务；同步失败则继续使用已验证的隔离配置。
      await withAbort(
        this.#options.beforeResolveAccount().catch(() => undefined),
        signal,
      )
      throwIfAborted(signal)
    }
    if (this.#disposed) {
      throw LlmError.fromFailure({ message: 'Адаптер Antigravity ACP выгружен', code: 'AGY_LINK_CLOSED' })
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    await this.#syncAccount()
    if (this.#options.resolveAccount && !this.#options.resolveAccount()) {
      throw LlmError.fromFailure({
        message:
          'Выберите аккаунт в разделе «Настройки → Antigravity ACP → Аккаунты». Для нового аккаунта войдите или импортируйте настройки.',
        code: AGY_ADAPTER_ERROR.NO_ACCOUNT,
      })
    }
    return this.#catalog.listVisibleModels(provider)
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return this.#catalog.resolveModel(provider, model, signal)
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    if ((this.#options.canReadImages?.() ?? false) && this.#catalog.imageSupported === undefined) {
      if (this.#options.beforeResolveAccount) await this.#syncAccount(signal)
      const link = await this.#options.getLink(this.#handlers, signal)
      this.#observeLink(link)
      this.#registry.notifyIdleIfUnused(link)
      this.#scheduleIdleTimer()
    }
    const resolved = await this.resolveModel(provider, model, signal)
    return {
      model: resolved,
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  /** 热更新 `idleRecycleMs` 时重排空闲回收计时器。 */
  refreshIdleTimer(): void {
    this.#scheduleIdleTimer()
  }

  /** 显式拉取 ACP 模型目录（不发任何聊天 prompt）。 */
  async discoverModels(signal?: AbortSignal): Promise<readonly LlmModelInfo[]> {
    await this.#syncAccount(signal)
    const account = this.#options.resolveAccount?.()
    const accountKey = `${account?.id ?? ''}:${account?.revision ?? 0}`
    let inflight =
      this.#discoverInflight?.accountKey === accountKey && !this.#discoverInflight.abort.signal.aborted
        ? this.#discoverInflight
        : undefined
    if (!inflight) {
      if (this.#discoverInflight) {
        this.#discoverInflight.abort.abort(new Error('账号已切换，中止旧账号模型目录探针'))
      }
      const abort = new AbortController()
      let entry!: InflightDiscovery
      const promise = this.#runDiscoverModels(account, accountKey, abort.signal).finally(() => {
        if (this.#discoverInflight === entry) this.#discoverInflight = undefined
      })
      void promise.catch(() => undefined)
      entry = { accountKey, abort, promise, waiters: 0 }
      this.#discoverInflight = entry
      inflight = entry
    }
    inflight.waiters += 1
    try {
      return await withAbort(inflight.promise, signal, '拉取 ACP 模型目录已取消')
    } finally {
      inflight.waiters -= 1
      if (inflight.waiters === 0 && signal?.aborted) {
        inflight.abort.abort(signal.reason ?? new Error('所有等待方已取消'))
      }
    }
  }

  async #runDiscoverModels(
    account: AdapterAccountRef | undefined,
    accountKey: string,
    signal: AbortSignal,
  ): Promise<readonly LlmModelInfo[]> {
    if (this.#disposed)
      throw LlmError.fromFailure({ message: 'Адаптер Antigravity ACP выгружен', code: 'AGY_LINK_CLOSED' })
    this.#clearIdleTimer()
    const link = await this.#options.getLink(this.#handlers, signal)
    this.#observeLink(link)
    this.#registry.retainLinkStream(link)
    try {
      throwIfAborted(signal)
      if (this.#disposed)
        throw LlmError.fromFailure({ message: 'Адаптер Antigravity ACP выгружен', code: 'AGY_LINK_CLOSED' })
      const session = await link.newSession(
        {
          cwd: this.#resolveCwd(undefined),
          mcpServers: [],
          _meta: { disableBuiltInTools: true },
        },
        { signal },
      )
      const latestAccount = this.#options.resolveAccount?.()
      const latestAccountKey = `${latestAccount?.id ?? ''}:${latestAccount?.revision ?? 0}`
      const sameAccount = latestAccountKey === accountKey && this.#catalog.acceptsAccount(account)
      try {
        if (!sameAccount || signal.aborted || this.#disposed) return []
        const hasSelector = findModelSelector(session.configOptions)?.options.some((option) => option.value.trim())
        // Расширение agy может объявить каталог в любом из двух полей вне базового NewSessionResponse.
        const extra = session as SessionModelsContainer
        const models = extra.availableModels ?? extra.models?.availableModels
        const hasModels =
          Array.isArray(models) && models.some((model) => typeof model?.modelId === 'string' && model.modelId.trim())
        if (!hasSelector && !hasModels) {
          throw new Error('В ответе session/new нет каталога моделей ACP.')
        }
        this.#lifecycle.observeSessionTier(session._meta, account)
        // 探针会话只为读模型清单：它的 currentValue 是 agent 自己的默认档位，
        // 不是用户的思考强度选择，绝不能写进 defaultEffort。
        const beforeShrink = this.#catalog.shrinkDetected
        this.#catalog.observeConfigOptions(session.configOptions, { authoritative: false })
        this.#catalog.observeAvailableModels(session)
        if (!beforeShrink && this.#catalog.shrinkDetected) {
          this.#coordinator.markLinkConfigDirtyIfModelMissing(link, session.configOptions)
          if (this.#options.retireLink) {
            this.#options.log?.warn(
              'antigravity-acp: discoverModels 观测到常驻 ACP 进程模型目录收缩，已主动优雅退位旧进程以便下次冷启恢复完整目录',
            )
            void this.#options.retireLink(link).catch(() => undefined)
          }
        }
        return await this.#catalog.listVisibleModels(AGY_PROVIDER_ID)
      } finally {
        void this.#lifecycle.closeSessionQuietly(link, session.sessionId)
      }
    } finally {
      this.#registry.releaseLinkStream(link)
      this.#scheduleIdleTimer()
    }
  }

  /**
   * 宿主卸载内存活会话（如 `session/disposed`：进程关闭/重启或 live → cold 切换）时调用。
   *
   * 默认仅清理内存句柄、MCP 作用域并关闭 ACP 进程侧活跃会话，保留磁盘持久化映射以便
   * 重新打开或重启后通过 `session/resume` 接回；仅当显式传入 `deletePersisted: true` 时才删磁盘映射。
   */
  releaseConversation(dshSessionId: string, options?: { deletePersisted?: boolean }): void {
    const key = `${dshSessionId}::chat`
    const live = this.#coordinator.drop(key, options?.deletePersisted === true)
    this.#bridge.releaseScope(key)
    if (live) {
      void this.#lifecycle.closeSessionQuietly(live.link, live.sessionId)
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // У подсказки SayNext может быть ID чата без purpose. Ей нельзя сдвигать его курсор.
    if (
      options.purpose === undefined &&
      options.sessionId &&
      !options.tools?.length &&
      options.system?.trim() &&
      options.maxTokens !== undefined &&
      options.messages.length === 1 &&
      options.messages[0]?.role === 'user' &&
      !isCompactionCheckpointMessage(options.messages[0]) &&
      !this.#options.isNewUserTurn?.(options.sessionId, options.messages[0].id ?? '', 0)
    ) {
      options = { ...options, purpose: 'auxiliary' }
    }
    if (options.purpose === 'compaction' || options.purpose === 'bili-summary') {
      options = { ...options, tools: [], toolHistory: undefined }
    }
    const unsupported: string[] = []
    if (options.temperature !== undefined) unsupported.push('temperature')
    if (options.stop !== undefined) unsupported.push('stop')
    if (unsupported.length > 0) {
      this.#options.log?.warn(`antigravity-acp: 忽略不支持的请求项 ${unsupported.join('、')}（ACP v1 无对应通道）`)
    }
    if (options.signal?.aborted) {
      yield {
        type: 'finish',
        reason: {
          kind: 'aborted',
          failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Запрос к Antigravity ACP отменён до отправки.' },
        },
      }
      return
    }

    const lockKey = reusableSessionKey(options) ?? `ephemeral:${randomUUID()}`
    const releaseLock = await this.#registry.acquireConversationLock(lockKey, options.signal)
    this.#activeStreams += 1
    this.#clearIdleTimer()

    let handedOff = false
    try {
      for await (const chunk of this.#orchestrator.streamSerialized(lockKey, options)) {
        if (chunk.type === 'finish') handedOff = true
        yield chunk
      }
    } catch (error) {
      throw toLlmError(error)
    } finally {
      if (!handedOff) {
        const active = this.#registry.getByKey(lockKey)
        if (active && !active.turn.terminated && !active.turn.promptSettled) {
          active.turn.abort('消费者提前关闭流，取消未完成回合')
        }
      }
      this.#activeStreams -= 1
      this.#scheduleIdleTimer()
      releaseLock()
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#clearIdleTimer()
    if (this.#discoverInflight) {
      this.#discoverInflight.abort.abort(new Error('adapter 已卸载'))
      this.#discoverInflight = undefined
    }
    this.#registry.dispose()
    this.#coordinator.clearMemory()
    await this.#bridge.close()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose()
  }

  /* ── 入站事件按 sessionId 路由 ───────────────────────────────────── */

  #dispatchUpdate(notification: SessionNotification): void {
    const active = this.#registry.getBySession(notification.sessionId)
    if (active) {
      // Нельзя накапливать вывод до установки барьера восстановления и отправки prompt.
      if (
        !active.turn.promptStarted &&
        notification.update.sessionUpdate !== 'usage_update' &&
        notification.update.sessionUpdate !== 'config_option_update'
      )
        return
      active.turn.handleSessionUpdate(notification)
      return
    }
    if (notification.update.sessionUpdate === 'config_option_update') {
      const live = this.#coordinator.findBySessionId(notification.sessionId)
      const account = live?.accountId ? { id: live.accountId, revision: live.accountRevision } : undefined
      if (this.#catalog.acceptsAccount(account)) {
        this.#catalog.observeConfigOptions(notification.update.configOptions, { authoritative: false })
      }
    }
  }

  #dispatchPermission(request: RequestPermissionRequest) {
    const active = this.#registry.getBySession(request.sessionId)
    if (active?.turn.promptStarted) return active.turn.handleRequestPermission(request)
    return { outcome: { outcome: 'cancelled' as const } }
  }

  #dispatchUnexpected(request: AnyRequest): void {
    const params = request.params as { sessionId?: unknown } | undefined
    const sid = typeof params?.sessionId === 'string' ? params.sessionId : undefined
    if (sid) {
      this.#registry.getBySession(sid)?.turn.handleUnexpectedNativeRequest(request.method)
      return
    }
    for (const active of this.#registry.activeValues()) {
      active.turn.handleUnexpectedNativeRequest(request.method)
    }
  }

  /* ── 内部工具方法与空闲回收 ──────────────────────────────────────── */

  #observeLink(link: AgentLink): void {
    this.#currentLink = link
    const imageSupported = link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true
    this.#catalog.setImageSupported(imageSupported)
  }

  #resolveCwd(dshSessionId: GenerateOptions['sessionId']): string {
    const resolved = this.#options.resolveSessionCwd?.(dshSessionId)?.trim()
    return resolved && resolved.length > 0 ? resolved : this.#cwd
  }

  #imageOptions(signal?: AbortSignal) {
    return {
      readImage: this.#options.readImage,
      supported: this.#catalog.imageSupported === true && (this.#options.canReadImages?.() ?? false),
      signal,
    }
  }

  #cleanupEphemeralSession(
    link: AgentLink,
    sessionId: string,
    bridgeOwner: string,
    account: AdapterAccountRef | undefined,
  ): void {
    this.#bridge.releaseScope(bridgeOwner)
    void this.#lifecycle.closeSessionQuietly(link, sessionId).finally(() => {
      this.#options.onEphemeralSessionClosed?.(sessionId, account)
    })
  }

  #recycleLinkQuietly(link: AgentLink): Promise<void> {
    return this.#options.recycleLink(link).catch(() => undefined)
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
  }

  #scheduleIdleTimer(): void {
    this.#clearIdleTimer()
    if (this.#disposed || this.busy || !this.#currentLink || this.#currentLink.closed) return
    const idleMs = this.#options.readSettings().idleRecycleMs ?? 0
    if (idleMs <= 0) return
    const link = this.#currentLink
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.#disposed || this.busy || this.#currentLink !== link) return
      this.#coordinator.evictForLink(link)
      void this.#recycleLinkQuietly(link)
    }, idleMs)
    this.#idleTimer.unref?.()
  }
}
