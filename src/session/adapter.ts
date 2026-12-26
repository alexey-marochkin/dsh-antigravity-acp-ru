/**
 * 方案 A 薄外观 LlmAdapter（替代原 2,273 行 `antigravity-adapter.ts` + `conversation-workers.ts`）。
 *
 * 核心特征：
 * - 单一共享 ACP 进程（按账号由 `AcpRuntimeManager` 管理）+ 单一全局多作用域 `McpToolBridge`；
 * - 同一 DSH 对话串行排队，不同对话真正并发执行、各自隔离 `PromptTurn` / `ContinuationState` / `BridgeScope`；
 * - 取消宽限等待（`#pendingCancels`）：用户取消后立即续聊时，等待上轮 agent 确认 `cancelled` 再复用，
 *   彻底避免撞上 `wait for it to finish` 误报报废；
 * - 账号切换隔离：与 `SessionCoordinator` / `AcpRuntimeManager` 协作，在途回合不中断、空闲后自动排空旧链路、
 *   切账号后老对话平滑 `reset-fresh`（历史保留）；
 * - 所有入站 `session/update` 与 `session/request_permission` 按 `sessionId` 精准路由到对应回合；
 * - 空闲超时后回收进程，后续对话通过 `SessionCoordinator` 自动 `session/resume` 接回。
 */
import { randomUUID } from 'node:crypto'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  RequestMessage,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AnyRequest, McpServer as AcpMcpServer, RequestPermissionRequest, SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk'
import type { QuotaFailoverRequest, QuotaFailoverResult } from '../accounts/failover.js'
import { AgentLinkError, AGY_LINK_ERROR, type AgentLink, type AgentLinkHandlers } from '../protocol/agent-link.js'
import { BRIDGE_MCP_SERVER_NAME, McpToolBridge } from '../bridge/mcp-bridge.js'
import type { BridgeToolResult } from '../bridge/mcp-bridge.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import { throwIfAborted, withAbort } from '../runtime/abort.js'
import { agyError } from '../runtime/llm-error.js'
import type { CatalogStore } from './catalog-store.js'
import { AGY_ROUTING_ERROR, applyAgentMode, applySessionSelection, findModelSelector, selectionNeedsUpdate } from './model-router.js'
import { SessionCoordinator } from './session-coordinator.js'
import type { LiveSession, TurnDeliveryOutcome } from './session-coordinator.js'
import {
  type AcpRequest,
  ContinuationState,
  hasCompactionCheckpoint,
  incrementalMessages,
  isAmbientStepContext,
  messageSourceKind,
  reusableSessionKey,
  rotateContinuation,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
  systemMessagesDigest,
} from './session-reuse.js'
import type { SessionStore } from './session-store.js'
import {
  buildCompactionPrompt,
  buildDeltaPrompt,
  buildFullPrompt,
  buildToolResultContent,
  hasPriorConversation,
  hasPriorProviderConversation,
  lastAssistantFromOtherProvider,
  refreshedContext,
} from './transcript.js'
import type { ImageReader } from './transcript.js'
import { SESSION_DELETE_REASON as DROP } from './session-map-journal.js'
import { ACP_EXECUTOR_JSON_NOTICE, AGY_TURN_ERROR, PromptTurn, contextOverflowFailure, isContextOverflowError, isQuotaReachedTextNotice } from './turn-runner.js'
import type { PromptContent } from './turn-runner.js'

export const AGY_PROVIDER_ID = PROVIDER_ID

export const AGY_ADAPTER_ERROR = {
  SESSION_UNRECOVERABLE: 'AGY_SESSION_UNRECOVERABLE',
} as const

export interface AdapterLog {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

export interface AdapterAccountRef {
  id: string
  revision?: number
}

export interface AntigravityAdapterOptions {
  catalog: CatalogStore
  getLink: (handlers: AgentLinkHandlers, signal?: AbortSignal) => Promise<AgentLink>
  recycleLink: (link: AgentLink) => Promise<void>
  resolveAccount?: () => AdapterAccountRef | undefined
  /** Переключает аккаунт на другой с максимальным остатком квоты при ошибке 429 / RESOURCE_EXHAUSTED. */
  failoverAccountOnQuota?: (request: QuotaFailoverRequest) => Promise<QuotaFailoverResult | undefined>
  /** 查询指定 DSH 会话是否为分叉/种子会话（`session.header.isSeeded === true`），用于首轮允许平滑 `reset-fresh`。 */
  isSeededSession?: (dshSessionId: string) => boolean
  onLinkIdle?: (link: AgentLink) => void
  sessionStore?: SessionStore
  cwd?: string
  readSettings: () => {
    agentMode?: string
    resumeSessions?: boolean
    cancelGraceMs?: number
    idleRecycleMs?: number
    promptTimeoutMs?: number
    bridgeParkSettleMs?: number
    autoSwitchAccountOnQuota?: boolean
  }
  readImage?: ImageReader
  canReadImages?: () => boolean
  log?: AdapterLog
}

interface ActiveConversation {
  turn: PromptTurn
  link: AgentLink
  continuation: ContinuationState
  routeModel: string
  accountId?: string
  unsubBridge: () => void
  replayAfterPrompt?: boolean
  ephemeralParkTimer?: ReturnType<typeof setTimeout>
}

interface PendingCancel {
  readonly turn: PromptTurn
  readonly link: AgentLink
  readonly sessionId: string
  readonly promise: Promise<void>
  readonly timer: ReturnType<typeof setTimeout> | undefined
}

export class AntigravityAcpAdapter extends LlmAdapter {
  readonly #bridge = new McpToolBridge()
  readonly #catalog: CatalogStore
  readonly #coordinator: SessionCoordinator
  readonly #options: AntigravityAdapterOptions
  readonly #cwd: string
  readonly #handlers: AgentLinkHandlers
  /** 按 ACP sessionId 索引当前活跃回合（支持多对话并发路由）。 */
  readonly #turnsBySession = new Map<string, ActiveConversation>()
  /** 按 DSH 对话 key 索引当前活跃回合（供工具续轮查找）。 */
  readonly #turnsByKey = new Map<string, ActiveConversation>()
  /** 按对话 key 串行化同一对话的请求，不同对话完全并发。 */
  readonly #locks = new Map<string, Promise<void>>()
  /** 按 ACP sessionId 跟踪等待取消确认的回合，阻止下一轮抢在 agent 确认前发新 prompt。 */
  readonly #pendingCancels = new Map<string, PendingCancel>()
  /** 按链路统计正在运行的流数量，精确告知 AcpRuntimeManager 某条链路是否繁忙。 */
  readonly #streamsByLink = new Map<AgentLink, number>()
  readonly #catalogGenerations = new WeakMap<AgentLink, number>()
  #discovery = 0
  #currentLink: AgentLink | undefined
  #idleTimer: ReturnType<typeof setTimeout> | undefined
  #activeStreams = 0
  #disposed = false

  constructor(options: AntigravityAdapterOptions) {
    super()
    this.#options = options
    this.#catalog = options.catalog
    this.#cwd = options.cwd ?? process.cwd()
    this.#coordinator = new SessionCoordinator(this.#cwd, options.sessionStore)
    this.#handlers = {
      onSessionUpdate: (notification) => this.#dispatchUpdate(notification),
      onRequestPermission: (request) => this.#dispatchPermission(request),
      onUnexpectedAgentRequest: (_method, request) => this.#dispatchUnexpected(request),
    }
  }

  get bridge(): McpToolBridge { return this.#bridge }
  get busy(): boolean { return this.#activeStreams > 0 || this.#turnsBySession.size > 0 || this.#pendingCancels.size > 0 }

  /** 指定 `AgentLink` 上是否仍有活跃流、挂起工具续轮或未确认取消。 */
  isLinkBusy(link: AgentLink): boolean {
    if ((this.#streamsByLink.get(link) ?? 0) > 0) return true
    for (const active of this.#turnsBySession.values()) {
      if (active.link === link) return true
    }
    for (const pending of this.#pendingCancels.values()) {
      if (pending.link === link) return true
    }
    return false
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Antigravity (ACP)' }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (this.#options.resolveAccount && !this.#options.resolveAccount()) return []
    return this.#catalog.listVisibleModels(provider)
  }

  // Отмена и смена каталога не должны подмешивать лимиты другого аккаунта к текущей операции.
  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    throwIfAborted(signal)
    const generation = this.#catalog.generation
    const info = await withAbort(this.#catalog.resolveModel(provider, model), signal)
    if (generation !== this.#catalog.generation) throw agyError('Аккаунт изменился. Повторите запрос.', 'AGY_ACCOUNT_CHANGED')
    return info
  }

  // Разрешаем модель и привязываем отправку к тому же поколению каталога.
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    throwIfAborted(signal)
    if ((this.#options.canReadImages?.() ?? false) && this.#catalog.imageSupported === undefined) {
      await this.#getScopedLink(signal)
      this.#scheduleIdleTimer()
    }
    const generation = this.#catalog.generation
    const resolved = await this.resolveModel(provider, model, signal)
    return {
      model: resolved,
      stream: options => this.#streamPrepared(options, generation),
    }
  }

  /** 热更新 `idleRecycleMs` 时重排空闲回收计时器。 */
  refreshIdleTimer(): void {
    this.#scheduleIdleTimer()
  }

  /** 显式拉取 ACP 模型目录（不发任何聊天 prompt）。 */
  async discoverModels(signal?: AbortSignal): Promise<readonly LlmModelInfo[]> {
    if (this.#disposed) throw agyError('Адаптер Antigravity ACP выгружен', 'AGY_LINK_CLOSED')
    this.#clearIdleTimer()
    const discovery = ++this.#discovery
    const link = await this.#getScopedLink(signal)
    this.#retainLinkStream(link)
    try {
      throwIfAborted(signal)
      const session = await link.newSession({
        cwd: this.#cwd,
        mcpServers: [],
        _meta: { antigravity: { enabledTools: [], eagerMcpServers: [] } },
      }, { signal })
      try {
        // 探针会话只为读模型清单：它的 currentValue 是 agent 自己的默认档位，
        // 不是用户的思考强度选择，绝不能写进 defaultEffort。
        if (discovery !== this.#discovery || !this.#isCurrentCatalog(link)) return []
        if (!findModelSelector(session.configOptions)) throw agyError('ACP не сообщил список моделей. Последний каталог оставлен без изменений.', 'AGY_NO_MODEL_SELECTOR')
        this.#catalog.observeConfigOptions(session.configOptions, { authoritative: false })
        return await this.#catalog.listVisibleModels(AGY_PROVIDER_ID)
      } finally {
        void link.closeSession(session.sessionId).catch(() => undefined)
      }
    } finally {
      this.#releaseLinkStream(link)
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
    const active = this.#turnsByKey.get(key)
    const live = this.#coordinator.drop(key, options?.deletePersisted === true ? DROP.explicitRelease : false)
    if (active) {
      this.#cleanupActive(key, active)
      if (!active.turn.terminated && !active.turn.promptSettled) {
        active.turn.abort('Сессия диалога выгружена хостом')
      }
      const pendingCancel = this.#pendingCancels.get(active.turn.sessionId)
      if (pendingCancel && pendingCancel.turn === active.turn) {
        if (pendingCancel.timer) clearTimeout(pendingCancel.timer)
        this.#pendingCancels.delete(active.turn.sessionId)
      }
    }
    this.#bridge.releaseScope(key)
    const sessionId = live?.sessionId ?? active?.turn.sessionId
    const link = live?.link ?? active?.link
    if (sessionId && link && !link.closed) {
      void link.closeSession(sessionId).catch(() => undefined)
    }
    if (link) this.#notifyIdleIfUnused(link)
  }

  override async *stream(options: AcpRequest): AsyncIterable<StreamChunk> {
    yield* this.#streamPrepared(options, this.#catalog.generation)
  }

  // Вспомогательные резюме не получают доступ к мосту и ожидающим вызовам основного чата.
  async *#streamPrepared(options: AcpRequest, generation: number): AsyncIterable<StreamChunk> {
    const unsupported: string[] = []
    if (options.temperature !== undefined) unsupported.push('temperature')
    if (options.stop !== undefined) unsupported.push('stop')
    if (unsupported.length > 0) {
      this.#options.log?.warn(`antigravity-acp: игнорируются неподдерживаемые параметры запроса ${unsupported.join(', ')} (в ACP v1 нет соответствующего канала)`)
    }
    // Изолируем фоновые одноразовые вызовы сторонних плагинов (например dsh-saynext), которые передают
    // sessionId живого чата без purpose, но со своим системным промптом и без истории/инструментов.
    let effectiveOptions = this.#isAuxiliarySidecarSync(options)
      ? { ...options, purpose: 'auxiliary' }
      : options
    if (effectiveOptions.signal?.aborted) {
      const chatKey = reusableSessionKey(effectiveOptions)
      if (chatKey !== undefined && !this.#locks.has(chatKey)) {
        const parked = this.#turnsByKey.get(chatKey)
        if (parked && !parked.turn.terminated && !parked.turn.promptSettled) {
          parked.turn.abort('Запрос Antigravity ACP отменён до продолжения цикла инструментов')
        }
      }
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Запрос Antigravity ACP отменён до отправки' } },
      }
      return
    }

    if (effectiveOptions.purpose === undefined && await this.#isAuxiliarySidecarAsync(effectiveOptions)) {
      effectiveOptions = { ...effectiveOptions, purpose: 'auxiliary' }
    }

    const summary = isCompaction(effectiveOptions.purpose)
    if (summary) effectiveOptions = { ...effectiveOptions, tools: [], toolHistory: undefined }
    const lockKey = reusableSessionKey(effectiveOptions)
      ?? (summary ? undefined : this.#resolveEphemeralContinuationKey(effectiveOptions))
      ?? `ephemeral:${randomUUID()}`
    const releaseLock = await this.#acquireConversationLock(lockKey, effectiveOptions.signal)
    this.#activeStreams += 1
    this.#clearIdleTimer()

    let handedOff = false
    try {
      if (generation !== this.#catalog.generation) throw agyError('Аккаунт изменился. Повторите запрос.', 'AGY_ACCOUNT_CHANGED')
      for await (const chunk of this.#streamSerialized(lockKey, effectiveOptions)) {
        if (chunk.type === 'finish') handedOff = true
        yield chunk
      }
    } catch (error) {
      if (!(error instanceof AgentLinkError) || effectiveOptions.signal?.aborted || !isContextOverflowError(error)) throw error
      yield { type: 'finish', reason: { kind: 'error', failure: contextOverflowFailure() } }
    } finally {
      if (!handedOff) {
        const active = this.#turnsByKey.get(lockKey)
        if (active && !active.turn.terminated && !active.turn.promptSettled) {
          active.turn.abort('Потребитель преждевременно закрыл поток, незавершённый ход отменён')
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
    for (const pending of this.#pendingCancels.values()) {
      if (pending.timer) clearTimeout(pending.timer)
    }
    this.#pendingCancels.clear()
    for (const active of [...this.#turnsBySession.values()]) {
      if (active.ephemeralParkTimer) {
        clearTimeout(active.ephemeralParkTimer)
        active.ephemeralParkTimer = undefined
      }
      active.turn.abort('Адаптер выгружен')
      active.unsubBridge()
    }
    this.#turnsBySession.clear()
    this.#turnsByKey.clear()
    this.#streamsByLink.clear()
    this.#coordinator.clearMemory()
    await this.#bridge.close()
  }

  /* ── 核心回合编排 ────────────────────────────────────────────────── */

  async *#streamSerialized(lockKey: string, options: AcpRequest): AsyncGenerator<StreamChunk> {
    if (this.#disposed) throw agyError('Адаптер Antigravity ACP выгружен', 'AGY_LINK_CLOSED')

    const attemptedAccounts = new Set<string>()
    let skipUnmatchedToolGuard = false

    // 1. Проверяем, является ли запрос продолжением текущего хода с возвратом результатов инструментов
    const existing = this.#turnsByKey.get(lockKey)
    if (existing && !existing.turn.terminated && !existing.turn.promptSettled) {
      const parkedIds = parkedCallIdSet(existing.turn, this.#bridge)
      const matched = existing.continuation.matchParkedContinuation(options, parkedIds)
      if (matched.ok) {
        // Уже запущенный инструмент нельзя повторять. Обновим ACP-сессию после завершения prompt.
        if (options.messages.some(m => messageSourceKind(m) === 'compact-checkpoint' && existing.continuation.isHostContext(m))) {
          existing.replayAfterPrompt = true
        }
        rotateContinuation(existing, options)
        const outcome = yield* this.#runContinuation(
          lockKey,
          existing,
          options,
          matched.toolResults,
          matched.followupMessages,
          attemptedAccounts,
        )
        if (outcome !== 'quota-failover') return
        skipUnmatchedToolGuard = true
      } else {
        // Продолжение невозможно: завершаем прежний ход и начинаем новый
        existing.turn.abort('Входные данные отклонились от текущего цикла инструментов; предыдущий ход прерван')
        this.#cleanupActive(lockKey, existing)
      }
    }

    // Результат инструмента принимается только живым ходом с тем же набором ожидающих ID,
    // кроме случая переключения на Antigravity ACP посреди хода другого провайдера (где инструменты вызывал тот провайдер).
    if (!skipUnmatchedToolGuard) {
      const last = options.messages.findLast((message) => !isAmbientStepContext(message))
      if (!options.purpose && last?.role === 'tool' && !lastAssistantFromOtherProvider(options.messages, options.provider)) {
        throw agyError('Не найден ожидающий вызов для результата инструмента. Отправьте новое сообщение в этот чат.', AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE)
      }
    }

    // Повтор остаётся под той же блокировкой чата и получает исходную историю DSH.
    let allowExecutorRetry = true
    for (;;) {
      if (options.signal?.aborted) {
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Повтор запроса Antigravity ACP отменён' } },
        }
        return
      }
      const retryKind = yield* this.#runNewRound(lockKey, options, allowExecutorRetry, attemptedAccounts)
      if (retryKind === 'none') return
      if (retryKind === 'executor-retry') allowExecutorRetry = false
    }
  }

  // Возвращает код причины повтора, если попытка завершилась до публикации чанков и требует новой ACP-сессии.
  async *#runNewRound(
    lockKey: string,
    options: AcpRequest,
    allowExecutorRetry: boolean,
    attemptedAccounts: Set<string>,
  ): AsyncGenerator<StreamChunk, 'none' | 'executor-retry' | 'quota-failover'> {
    const settings = this.#options.readSettings()
    const account = this.#options.resolveAccount?.()
    if (this.#options.resolveAccount && !account) {
      throw agyError('Добавьте аккаунт на вкладке «Аккаунты» в настройках Antigravity ACP.', 'AGY_ACCOUNT_REQUIRED')
    }
    const chatKey = reusableSessionKey(options)
    const bridgeOwner = chatKey ?? lockKey
    const tools = options.tools ?? []
    // Проверяем всю порцию до session/new и до чтения вложений; при переполнении делит вызывающий.
    const summaryPrompt = isCompaction(options.purpose)
      ? await buildCompactionPrompt(options.system, options.messages, this.#imageOptions(options.signal))
      : undefined
    const priorHistory = options.purpose === undefined && hasPriorConversation(options.messages)
    const priorProviderHistory = options.purpose === undefined && hasPriorProviderConversation(options.messages, options.provider)
    const isSeededSession = options.purpose === undefined && options.sessionId !== undefined
      ? this.#options.isSeededSession?.(String(options.sessionId)) === true
      : false

    // 若该对话上一轮刚取消且 agent 尚未确认停止，先等宽限期收尾，
    // 绝不抢在确认前向同一 sessionId 发新 prompt（实测 agent 会直接拒成 wait for it to finish）。
    if (chatKey !== undefined) {
      const existingLive = this.#coordinator.getLive(chatKey)
      const pendingCancel = existingLive ? this.#pendingCancels.get(existingLive.sessionId) : undefined
      if (pendingCancel) {
        await withAbort(pendingCancel.promise, options.signal, 'Запрос Antigravity ACP отменён во время ожидания завершения отмены предыдущего хода')
      }
    }

    let live: LiveSession | undefined
    let reused = false

    if (chatKey !== undefined) {
      const decision = await this.#coordinator.decide({
        key: chatKey,
        options,
        hasPriorHistory: priorProviderHistory,
        isSeededSession,
        lastAssistantForeign: options.purpose === undefined && lastAssistantFromOtherProvider(options.messages, options.provider),
        resumeEnabled: settings.resumeSessions !== false,
        hasValidBridgeScope: (k) => this.#bridge.hasScope(k),
        currentAccountId: account?.id,
        currentAccountRevision: account?.revision,
        log: this.#options.log,
      })
      if (decision.kind === 'unrecoverable') {
        throw agyError(
          `Не удалось продолжить прежнюю сессию ACP: ${decision.reason}. История чата сохранена.`,
          AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
        )
      }
      if (decision.kind === 'reuse') {
        live = decision.live
        reused = true
        if (decision.needsConfigUpdate || selectionNeedsUpdate(live.configOptions, options.model, options.reasoningEffort)) {
          const liveRef = live
          const updated = await applySessionSelection({
            link: liveRef.link,
            sessionId: liveRef.sessionId,
            configOptions: liveRef.configOptions,
            model: options.model,
            effort: options.reasoningEffort,
            signal: options.signal,
            log: this.#options.log,
            onConfigOptions: (opts) => {
              liveRef.configOptions = opts
            },
          })
          if (updated) {
            liveRef.configOptions = updated
            // Переключение модели/уровня в одной сессии обновляет только таблицу опций модели, не глобальный дефолт.
            if (this.#isCurrentCatalog(liveRef.link)) this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
          }
          this.#coordinator.updateLiveRoute(liveRef, options, updated ?? liveRef.configOptions)
          this.#options.log?.info(
            `antigravity-acp: параметры сессии переключены на месте session=${liveRef.sessionId} model=${options.model}`
            + ` effort=${options.reasoningEffort?.toString() ?? 'default'} (повторное использование без реплея)`,
          )
        }
        if (tools.length > 0) this.#bridge.activateRound(tools, bridgeOwner)
        else this.#bridge.resetPending('Выполнен переход к новому ходу ACP', bridgeOwner)
      } else if (decision.kind === 'resume') {
        live = await this.#resumeSession(chatKey, bridgeOwner, decision.entry, options, settings, account, decision.needsConfigUpdate)
        reused = live !== undefined
      } else if (priorHistory) {
        this.#options.log?.info(`antigravity-acp: ${decision.reason} (будет создана новая сессия с повтором текущей истории)`)
      }
    }

    let link: AgentLink
    let sessionId: string
    let systemViaMeta = false

    if (live) {
      link = live.link
      sessionId = live.sessionId
      systemViaMeta = live.systemViaMeta
    } else {
      const prepared = await this.#openNewSession(bridgeOwner, options, settings)
      link = prepared.link
      sessionId = prepared.sessionId
      systemViaMeta = prepared.systemViaMeta
      if (chatKey !== undefined) {
        live = this.#coordinator.registerNew({
          key: chatKey,
          sessionId,
          link,
          options,
          systemViaMeta,
          configOptions: prepared.configOptions,
          accountId: account?.id,
          accountRevision: account?.revision,
        })
      }
    }

    this.#retainLinkStream(link)
    const continuation = new ContinuationState(options)
    const turn = new PromptTurn(sessionId, {
      link,
      bridge: this.#bridge,
      bridgeOwner,
      promptTimeoutMs: purposeTimeoutMs(options.purpose, settings.promptTimeoutMs ?? 1_800_000),
      parkSettleMs: settings.bridgeParkSettleMs ?? 50,
      oneShot: options.purpose !== undefined,
      // 回合中收到的 `config_option_update` 反映的是当前会话所选档位（可能被用户覆写或由后台任务触发），
      // 仅用于同步该会话内存快照与模型选项表，绝不覆盖其它对话共享的全局默认思考档位。
      onConfigOptions: (opts) => {
        if (live) live.configOptions = opts
        if (this.#isCurrentCatalog(link)) this.#catalog.observeConfigOptions(opts, { authoritative: false, modelId: options.model })
      },
      onUsageUpdate: (size) => {
        if (this.#isCurrentCatalog(link) && typeof size === 'number' && size > 0) this.#catalog.noteContextWindow(options.model, size)
      },
      onPromptSettled: (settledTurn, response) => {
        this.#resolvePendingCancel(settledTurn)
        if (response) {
          const own = this.#coordinator.findBySessionId(settledTurn.sessionId)
          if (own?.cancelled) this.#coordinator.persist(own)
        } else if (settledTurn.terminated) {
          if (chatKey && this.#coordinator.getLive(chatKey)?.sessionId === sessionId) this.#coordinator.drop(chatKey, false)
          if (link.closed || !this.isLinkBusy(link)) void this.#options.recycleLink(link).catch(() => undefined)
        }
        this.#notifyIdleIfUnused(link)
      },
      onTerminate: (reason, info) => {
        const active = this.#turnsBySession.get(sessionId)
        const cancelled = info?.aborted === true && turn.promptStarted
        if (cancelled) {
          this.#coordinator.markCancelled(sessionId, turn.promptSettled)
          this.#bridge.resetPending(reason, bridgeOwner)
          if (active) this.#cleanupActive(lockKey, active)
          if (!turn.promptSettled) {
            this.#trackPendingCancel(chatKey, sessionId, link, turn, Math.max(0, settings.cancelGraceMs ?? 30_000))
          }
          return
        }
        if (info?.clean === true) {
          this.#bridge.resetPending(reason, bridgeOwner)
          if (active) this.#cleanupActive(lockKey, active)
          return
        }
        this.#bridge.invalidateScope(bridgeOwner, reason)
        if (chatKey !== undefined) this.#coordinator.drop(chatKey, false)
        if (active) this.#cleanupActive(lockKey, active)
        // 方案 A 故障隔离：若共享链路仍存活且有其它并发对话运行中，只关闭故障会话，不误杀其它会话。
        if (!link.closed && this.#hasOtherActiveTurnsOnLink(link, sessionId)) {
          void link.closeSession(sessionId).catch(() => undefined)
        } else {
          void this.#options.recycleLink(link).catch(() => undefined)
        }
      },
      onBridgePermission: (tool) => {
        this.#options.log?.info(`antigravity-acp: приватный MCP-мост пропустил tool=${tool} (подтверждение и выполнение на стороне DSH)`)
      },
      onArgumentIssues: (info) => {
        this.#options.log?.warn(`antigravity-acp: проверка аргументов инструмента tool=${info.tool} missing=[${info.missing.join(',')}] unknown=${info.unknownCount}`)
      },
      onPermissionDiagnostic: (diag) => {
        this.#options.log?.warn(`antigravity-acp: диагностика запроса разрешения ${JSON.stringify(diag)}`)
      },
      onNativeRefusal: (info) => {
        this.#options.log?.warn(`antigravity-acp: отклонён запрос нативной возможности ${info.detail} (попытка № ${info.count})`)
      },
    })

    const unsubBridge = this.#bridge.onParked(bridgeOwner, (call) => turn.handleParkedCall(call))
    const active: ActiveConversation = {
      turn,
      link,
      continuation,
      routeModel: options.model,
      ...(account?.id ? { accountId: account.id } : {}),
      unsubBridge,
    }
    this.#turnsBySession.set(sessionId, active)
    this.#turnsByKey.set(lockKey, active)

    let promptContent: PromptContent
    try {
      const imageOpts = this.#imageOptions(options.signal)
      if (summaryPrompt) {
        // На серверах с поддержкой systemPrompt.append системные правила уже переданы через метаданные.
        promptContent = systemViaMeta ? summaryPrompt.slice(1) : summaryPrompt
      } else if (reused && live) {
        const delta = incrementalMessages(options.messages, live.sentCount, { skipToolResults: live.cancelled === true })
        const prefix = options.messages.slice(0, live.sentCount)
        if (live.systemDigest !== systemMessagesDigest(prefix)) delta.unshift(...refreshedContext(prefix))
        promptContent = await buildDeltaPrompt(delta, imageOpts)
      } else {
        const systemBlock = systemViaMeta ? undefined : options.system
        promptContent = await buildFullPrompt(systemBlock, options.messages, tools, {
          ...imageOpts,
          onBudget: (report) => {
            const callsInfo = report.elidedToolCalls > 0 ? `, сжато вызовов инструментов: ${report.elidedToolCalls}` : ''
            this.#options.log?.warn(
              `antigravity-acp: холодный реплей превысил бюджет байтов ${report.originalBytes}B → ${report.finalBytes}B, `
              + `пропущено результатов инструментов: ${report.elidedToolResults}${callsInfo}, более ранних сообщений: ${report.droppedMessages}`,
            )
          },
        })
      }
    } catch (error) {
      this.#bridge.releaseScope(bridgeOwner)
      this.#cleanupActive(lockKey, active)
      this.#releaseLinkStream(link)
      if (!link.closed) void link.closeSession(sessionId).catch(() => undefined)
      if (chatKey !== undefined && live) this.#coordinator.drop(chatKey, false)
      throw error
    }

    try {
      if (live) await withAbort(this.#coordinator.markInFlightBeforePrompt(live, options.messages), options.signal)
      if (this.#disposed) {
        turn.abort('Адаптер выгружен')
        throw agyError('Адаптер Antigravity ACP выгружен', 'AGY_LINK_CLOSED')
      }

      this.#options.log?.info(
        `antigravity-acp: начало хода model=${options.model} purpose=${options.purpose ?? 'chat'} session=${sessionId} tools=${tools.length}`
        + `${reused ? ' reused=true' : ''}`,
      )

      turn.startPrompt(promptContent, options.signal)
      const emitted: ContentBlock[] = []
      const allowQuotaFailover = Boolean(this.#options.failoverAccountOnQuota)
        && settings.autoSwitchAccountOnQuota !== false
        && canAutoSwitchForPurpose(options.purpose)
      const allowExecutor = allowExecutorRetry && reused
      // Задерживаем только возможное уведомление Antigravity/429, не буферизуя обычный ответ.
      let pending: StreamChunk[] | undefined = allowExecutor || allowQuotaFailover ? [] : undefined
      let noticePrefix = ''
      for await (const chunk of drainTurn(turn)) {
        if (pending !== undefined) {
          if (chunk.type === 'finish') {
            if (allowExecutor && turn.executorRetrySafe && live && !options.signal?.aborted) {
              this.#coordinator.drop(live.key, DROP.executorRetry, { allowFreshRetry: true })
              this.#bridge.invalidateScope(bridgeOwner, 'Сбой подготовки инструментов ACP')
              if (!link.closed) await link.closeSession(sessionId, { timeoutMs: 2_000 }).catch(() => undefined)
              this.#options.log?.info('antigravity-acp: сбой исполнителя до генерации, повторяем запрос в новой ACP-сессии')
              return 'executor-retry'
            }
            if (allowQuotaFailover && turn.quotaExhausted && !options.signal?.aborted) {
              const switched = await this.#tryQuotaFailover({
                failedAccountId: account?.id,
                model: options.model,
                attemptedAccounts,
                signal: options.signal,
                chatKey,
                liveKey: live?.key,
                bridgeOwner,
                sessionId,
                link,
              })
              if (switched) return 'quota-failover'
            }
            for (const buffered of pending) {
              recordEmittedBlock(continuation, emitted, buffered)
              yield buffered
            }
            pending = undefined
          } else {
            if (chunk.type === 'text-delta') noticePrefix += chunk.text
            if (isTextStreamChunk(chunk) && pending.length < 128 && mayBeInterceptableNotice(noticePrefix, allowExecutor, allowQuotaFailover)) {
              pending.push(chunk)
              continue
            }
            for (const buffered of pending) {
              recordEmittedBlock(continuation, emitted, buffered)
              yield buffered
            }
            pending = undefined
          }
        }
        recordEmittedBlock(continuation, emitted, chunk)
        if (chunk.type === 'finish' && live) {
          const outcome = classifyTurnOutcome(chunk.reason.kind, turn.promptSettled, {
            reused,
            consecutiveErrors: live.consecutiveErrors,
          })
          if (chunk.reason.kind === 'error' && outcome === 'cancelled') {
            live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1
          }
          this.#coordinator.advance(live, options, emitted, turn.promptSettled, outcome, {
            allowFreshRetry: chunk.reason.kind === 'error' && turn.promptSettled,
          })
          if (outcome === 'failed') {
            this.#bridge.invalidateScope(bridgeOwner, 'Сбой хода, очистка нерабочей сессии ACP')
            if (!link.closed) void link.closeSession(sessionId).catch(() => undefined)
          }
        }
        yield chunk
      }
    } finally {
      if (!turn.promptStarted || turn.promptSettled || turn.terminated) {
        if (!turn.promptStarted) turn.dispose()
        this.#cleanupActive(lockKey, active)
        if (chatKey === undefined) {
          this.#bridge.releaseScope(bridgeOwner)
          if (!link.closed) void link.closeSession(sessionId).catch(() => undefined)
        } else if (!turn.promptStarted && !reused && live) {
          this.#bridge.releaseScope(bridgeOwner)
          this.#coordinator.drop(chatKey, false)
          if (!link.closed) void link.closeSession(sessionId).catch(() => undefined)
        }
      } else if (chatKey === undefined) {
        this.#armEphemeralParkTimeout(lockKey, active, settings.promptTimeoutMs ?? 1_800_000)
      }
      this.#releaseLinkStream(link)
    }
    return 'none'
  }

  async *#runContinuation(
    lockKey: string,
    active: ActiveConversation,
    options: AcpRequest,
    tail: readonly Extract<RequestMessage, { role: 'tool' }>[],
    followupMessages: readonly RequestMessage[] = [],
    attemptedAccounts: Set<string> = new Set<string>(),
  ): AsyncGenerator<StreamChunk, 'done' | 'quota-failover'> {
    const { turn, link } = active
    const settings = this.#options.readSettings()
    if (active.ephemeralParkTimer) {
      clearTimeout(active.ephemeralParkTimer)
      active.ephemeralParkTimer = undefined
    }
    this.#retainLinkStream(link)
    let failed = false
    try {
      const chatKey = reusableSessionKey(options)
      const live = chatKey ? this.#coordinator.getLive(chatKey) : undefined
      if (live && live.route !== routeFingerprint(options)) {
        this.#options.log?.info(
          `antigravity-acp: модель или уровень рассуждений изменены во время цикла инструментов `
          + `(model=${options.model}, effort=${options.reasoningEffort?.toString() ?? 'default'}); `
          + 'текущий ход будет завершён с прежними параметрами, новые применятся со следующего хода',
        )
      }
      this.#bridge.publishTools(options.tools ?? [], turn.bridgeOwner)
      const imageOpts = this.#imageOptions(options.signal)
      const results: BridgeToolResult[] = []
      for (const message of tail) {
        const content = await buildToolResultContent(message.content, imageOpts)
        const text = content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('\n')
        results.push({ callId: message.toolCallId, text, content, isError: message.isError === true })
      }
      if (followupMessages.length > 0 && results.length > 0) {
        const notices: string[] = []
        for (const msg of followupMessages) {
          const kind = messageSourceKind(msg) ?? 'user'
          const body = msg.content
            .map((block) => (block.type === 'text' ? block.text : `[содержимое типа ${block.type}]`))
            .join('\n')
            .trim()
          if (body !== '') {
            notices.push(`<dsh-followup-message source="${kind}">\n${body}\n</dsh-followup-message>`)
          }
        }
        if (notices.length > 0) {
          const suffix = `\n\n${notices.join('\n\n')}`
          const lastResult = results[results.length - 1]!
          lastResult.text = `${lastResult.text}${suffix}`
          lastResult.content = [...(lastResult.content ?? []), { type: 'text', text: suffix }]
        }
      }

      turn.resume(options.signal)
      if (!turn.terminated && !turn.promptSettled) {
        await turn.deliverToolResults(results)
      }

      const emitted: ContentBlock[] = []
      const allowQuotaFailover = Boolean(this.#options.failoverAccountOnQuota)
        && settings.autoSwitchAccountOnQuota !== false
        && canAutoSwitchForPurpose(options.purpose)
      let pending: StreamChunk[] | undefined = allowQuotaFailover ? [] : undefined
      let noticePrefix = ''
      for await (const chunk of drainTurn(turn)) {
        if (pending !== undefined) {
          if (chunk.type === 'finish') {
            if (allowQuotaFailover && turn.quotaExhausted && !options.signal?.aborted) {
              const failedId = active.accountId ?? this.#options.resolveAccount?.()?.id
              const switched = await this.#tryQuotaFailover({
                failedAccountId: failedId,
                model: options.model,
                attemptedAccounts,
                signal: options.signal,
                chatKey,
                liveKey: live?.key,
                bridgeOwner: turn.bridgeOwner,
                sessionId: turn.sessionId,
                link,
              })
              if (switched) {
                this.#cleanupActive(lockKey, active)
                return 'quota-failover'
              }
            }
            for (const buffered of pending) {
              recordEmittedBlock(active.continuation, emitted, buffered)
              yield buffered
            }
            pending = undefined
          } else {
            if (chunk.type === 'text-delta') noticePrefix += chunk.text
            if (isTextStreamChunk(chunk) && pending.length < 128 && mayBeInterceptableNotice(noticePrefix, false, allowQuotaFailover)) {
              pending.push(chunk)
              continue
            }
            for (const buffered of pending) {
              recordEmittedBlock(active.continuation, emitted, buffered)
              yield buffered
            }
            pending = undefined
          }
        }
        recordEmittedBlock(active.continuation, emitted, chunk)
        // Не записываем новый отпечаток поверх старой ACP-сессии, если её ждёт холодный повтор.
        if (chunk.type === 'finish' && live && !active.replayAfterPrompt) {
          const outcome = classifyTurnOutcome(chunk.reason.kind, turn.promptSettled, {
            reused: true,
            consecutiveErrors: live.consecutiveErrors,
          })
          if (chunk.reason.kind === 'error' && outcome === 'cancelled') {
            live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1
          }
          this.#coordinator.advance(live, options, emitted, turn.promptSettled, outcome, {
            allowFreshRetry: chunk.reason.kind === 'error' && turn.promptSettled,
          })
          if (outcome === 'failed') {
            this.#bridge.invalidateScope(turn.bridgeOwner, 'Сбой продолжения цикла инструментов, очистка нерабочей сессии ACP')
            if (!link.closed) void link.closeSession(turn.sessionId).catch(() => undefined)
          }
        }
        yield chunk
      }
    } catch (error) {
      failed = true
      if (!turn.terminated && !turn.promptSettled) {
        turn.abort('Сбой продолжения цикла инструментов, текущий ход прерван')
      }
      throw error
    } finally {
      const chatKey = reusableSessionKey(options)
      if (failed || turn.promptSettled || turn.terminated) {
        this.#cleanupActive(lockKey, active)
        const replay = chatKey !== undefined && active.replayAfterPrompt && turn.promptSettled
          && this.#coordinator.getLive(chatKey)?.sessionId === turn.sessionId
        if (replay) this.#coordinator.drop(chatKey, DROP.compacted, { allowFreshRetry: true })
        if (chatKey === undefined || replay) {
          this.#bridge.releaseScope(turn.bridgeOwner)
          if (!link.closed) void link.closeSession(turn.sessionId).catch(() => undefined)
        }
      } else if (chatKey === undefined) {
        this.#armEphemeralParkTimeout(lockKey, active, settings.promptTimeoutMs ?? 1_800_000)
      }
      this.#releaseLinkStream(link)
    }
    return 'done'
  }

  /* ── 取消宽限追踪 ────────────────────────────────────────────────── */

  #trackPendingCancel(
    chatKey: string | undefined,
    sessionId: string,
    link: AgentLink,
    turn: PromptTurn,
    graceMs: number,
  ): void {
    const dropLiveOnTimeout = () => {
      if (chatKey !== undefined) {
        const live = this.#coordinator.getLive(chatKey)
        if (live?.sessionId === sessionId) this.#coordinator.drop(chatKey, false)
      }
    }

    const forceReclaim = async (): Promise<void> => {
      dropLiveOnTimeout()
      if (!link.closed && this.#hasOtherActiveTurnsOnLink(link, sessionId)) {
        await link.closeSession(sessionId).catch(() => undefined)
      } else {
        await this.#options.recycleLink(link).catch(() => undefined)
      }
    }

    if (graceMs === 0) {
      const promise = forceReclaim().finally(() => {
        if (this.#pendingCancels.get(sessionId)?.turn === turn) this.#pendingCancels.delete(sessionId)
        this.#notifyIdleIfUnused(link)
      })
      this.#pendingCancels.set(sessionId, { turn, link, sessionId, promise, timer: undefined })
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const promise = new Promise<void>((resolve) => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        if (timer) { clearTimeout(timer); timer = undefined }
        if (this.#pendingCancels.get(sessionId)?.turn === turn) this.#pendingCancels.delete(sessionId)
        this.#notifyIdleIfUnused(link)
        resolve()
      }
      void turn.settled().then(done)
      timer = setTimeout(() => {
        timer = undefined
        if (turn.promptSettled) {
          done()
          return
        }
        void forceReclaim().finally(done)
      }, graceMs)
      timer.unref?.()
    })
    this.#pendingCancels.set(sessionId, { turn, link, sessionId, promise, timer })
  }

  #resolvePendingCancel(turn: PromptTurn): void {
    const entry = this.#pendingCancels.get(turn.sessionId)
    if (!entry || entry.turn !== turn) return
    if (entry.timer) clearTimeout(entry.timer)
    this.#pendingCancels.delete(turn.sessionId)
  }

  /* ── ACP 会话建立与恢复 ──────────────────────────────────────────── */

  async #openNewSession(
    bridgeOwner: string,
    options: AcpRequest,
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>,
  ): Promise<{ link: AgentLink; sessionId: string; systemViaMeta: boolean; configOptions?: readonly SessionConfigOption[] }> {
    const link = await this.#getScopedLink(options.signal)
    throwIfAborted(options.signal)

    const tools = options.tools ?? []
    let mcpServers: AcpMcpServer[] = []
    let bridgeBegun = false
    let sessionId: string | undefined
    try {
      if (tools.length > 0) {
        this.#bridge.beginRound(tools, bridgeOwner)
        bridgeBegun = true
        if (!this.#bridge.listening) await this.#bridge.start()
        throwIfAborted(options.signal)
        mcpServers = this.#bridge.acpRegistration(bridgeOwner)
      }

      const systemViaMeta = Boolean(options.system) && link.supportsSystemPromptAppend()
      const session = await link.newSession({
        cwd: this.#cwd,
        mcpServers,
        _meta: {
          antigravity: {
            enabledTools: [],
            eagerMcpServers: tools.length > 0 ? [BRIDGE_MCP_SERVER_NAME] : [],
            ...(systemViaMeta ? { systemPrompt: { append: options.system } } : {}),
          },
        },
      }, { signal: options.signal })
      sessionId = session.sessionId
      throwIfAborted(options.signal)

      // 仅从刚建立、尚未施加单会话档位覆写的 `session/new` 返回中学习 agent 自身的默认档位；
      // 后续 `applySessionSelection` 的返回带的是本会话的用户覆写值，只能更新选项表（authoritative: false），
      // 防止任意一个会话手动选 low/high/xhigh 后污染全局 defaultEffort、牵连其它对话。
      if (this.#isCurrentCatalog(link)) this.#catalog.observeConfigOptions(session.configOptions, { authoritative: options.purpose === undefined })
      const updated = await applySessionSelection({
        link,
        sessionId: session.sessionId,
        configOptions: session.configOptions,
        model: options.model,
        effort: options.reasoningEffort,
        signal: options.signal,
        log: this.#options.log,
      })
      if (updated && this.#isCurrentCatalog(link)) this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
      await applyAgentMode({
        link,
        sessionId: session.sessionId,
        mode: settings.agentMode,
        modes: session.modes,
        signal: options.signal,
        log: this.#options.log,
      })

      return {
        link,
        sessionId: session.sessionId,
        systemViaMeta,
        configOptions: updated ?? session.configOptions ?? undefined,
      }
    } catch (error) {
      if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, 'Ошибка инициализации сессии')
      if (sessionId && !link.closed) void link.closeSession(sessionId).catch(() => undefined)
      throw error
    }
  }

  async #resumeSession(
    chatKey: string,
    bridgeOwner: string,
    entry: import('./session-store.js').SessionMapEntry,
    options: AcpRequest,
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>,
    account: AdapterAccountRef | undefined,
    needsConfigUpdate = false,
  ): Promise<LiveSession | undefined> {
    const link = await this.#getScopedLink(options.signal)
    if (!link.supportsResumeSession()) {
      this.#options.log?.info('antigravity-acp: агент не объявил session/resume, продолжаем в новой сессии')
      return undefined
    }

    const tools = options.tools ?? []
    let mcpServers: AcpMcpServer[] = []
    let bridgeBegun = false
    let awaitingResume = false
    try {
      if (tools.length > 0) {
        this.#bridge.beginRound(tools, bridgeOwner)
        bridgeBegun = true
        if (!this.#bridge.listening) await this.#bridge.start()
        throwIfAborted(options.signal)
        mcpServers = this.#bridge.acpRegistration(bridgeOwner)
      }

      const timeoutMs = Math.min(settings.promptTimeoutMs ?? 1_800_000, 120_000)
      awaitingResume = true
      const response = await link.resumeSession({
        sessionId: entry.sessionId,
        cwd: this.#cwd,
        mcpServers,
        _meta: { antigravity: { enabledTools: [], eagerMcpServers: tools.length > 0 ? [BRIDGE_MCP_SERVER_NAME] : [] } },
      }, { signal: options.signal, timeoutMs })
      awaitingResume = false

      // Восстановление старой сессии и переключение уровня обновляют только таблицу опций модели.
      if (this.#isCurrentCatalog(link)) this.#catalog.observeConfigOptions(response.configOptions, { authoritative: false })
      const updated = await applySessionSelection({
        link,
        sessionId: entry.sessionId,
        configOptions: response.configOptions,
        model: options.model,
        effort: options.reasoningEffort,
        signal: options.signal,
        log: this.#options.log,
      })
      if (updated && this.#isCurrentCatalog(link)) this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
      await applyAgentMode({
        link,
        sessionId: entry.sessionId,
        mode: settings.agentMode,
        modes: response.modes,
        signal: options.signal,
        log: this.#options.log,
      })

      this.#options.log?.info(
        `antigravity-acp: восстановлена сессия ACP session=${entry.sessionId} sent=${entry.sentCount}`
        + `${needsConfigUpdate ? ` (переключение параметров на месте model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}, без реплея)` : ''}`,
      )
      // На диске нет прежнего отпечатка системных слотов. Передаём актуальные роли при первом resume.
      return this.#coordinator.registerResumed({
        key: chatKey,
        entry,
        link,
        usesTools: tools.length > 0,
        route: routeFingerprint(options),
        routeBase: routeBaseFingerprint(options),
        routeSystem: routeSystemFingerprint(options),
        configOptions: updated ?? response.configOptions ?? undefined,
        accountId: account?.id,
        accountRevision: account?.revision,
      })
    } catch (error) {
      if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, 'Ошибка восстановления сессии')
      // При отмене пользователем или несовместимой модели/уровне не удаляем валидную запись с диска.
      if (options.signal?.aborted) {
        this.#coordinator.drop(chatKey, false)
        throwIfAborted(options.signal)
      }
      if (error instanceof Error && 'code' in error && typeof error.code === 'string'
        && (error.code.startsWith('AGY_ACCOUNT_') || error.code === AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED || error.code === AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH)) {
        this.#coordinator.drop(chatKey, false)
        throw error
      }
      // Удаляем ID только при явном ответе ACP об отсутствии именно сессии.
      if (!(awaitingResume && error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.AGENT_REFUSED
        && /^session not found(?:\s*:\s*.+)?[.!]?$/i.test(error.jsonRpc?.message.trim() ?? ''))) {
        throw agyError('Временно не удалось восстановить сессию ACP. Повторите запрос: привязка сохранена.', 'AGY_SESSION_RESUME_TEMPORARY')
      }
      this.#coordinator.drop(chatKey, DROP.resumeFailed)
      throw agyError(
        'Агент ACP сообщил, что прежняя сессия не найдена. Откройте новый чат или отправьте новое сообщение.',
        AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
      )
    }
  }

  /* ── 入站事件按 sessionId 路由 ───────────────────────────────────── */

  #dispatchUpdate(notification: SessionNotification): void {
    const active = this.#turnsBySession.get(notification.sessionId)
    if (active) {
      active.turn.handleSessionUpdate(notification)
      return
    }
    // Уведомление без владельца может прийти от уже сменившегося аккаунта.
  }

  #dispatchPermission(request: RequestPermissionRequest) {
    const active = this.#turnsBySession.get(request.sessionId)
    if (active) return active.turn.handleRequestPermission(request)
    return { outcome: { outcome: 'cancelled' as const } }
  }

  #dispatchUnexpected(request: AnyRequest): void {
    const params = request.params as { sessionId?: unknown } | undefined
    const sid = typeof params?.sessionId === 'string' ? params.sessionId : undefined
    if (sid) {
      this.#turnsBySession.get(sid)?.turn.handleUnexpectedNativeRequest(request.method)
      return
    }
    for (const active of this.#turnsBySession.values()) {
      active.turn.handleUnexpectedNativeRequest(request.method)
    }
  }

  /* ── 并发锁、空闲回收与清理 ──────────────────────────────────────── */

  // Запоминает владельца до асинхронного запуска; старый процесс не становится источником нового каталога.
  async #getScopedLink(signal?: AbortSignal): Promise<AgentLink> {
    const generation = this.#catalog.generation
    const link = await this.#options.getLink(this.#handlers, signal)
    if (!this.#catalogGenerations.has(link)) this.#catalogGenerations.set(link, generation)
    if (!this.#isCurrentCatalog(link)) throw agyError('Аккаунт изменился. Повторите запрос.', 'AGY_ACCOUNT_CHANGED')
    this.#observeLink(link)
    return link
  }

  #isCurrentCatalog(link: AgentLink): boolean {
    return this.#catalogGenerations.get(link) === this.#catalog.generation
  }

  #observeLink(link: AgentLink): void {
    this.#currentLink = link
    const imageSupported = link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true
    this.#catalog.setImageSupported(imageSupported)
  }

  #retainLinkStream(link: AgentLink): void {
    this.#streamsByLink.set(link, (this.#streamsByLink.get(link) ?? 0) + 1)
  }

  #releaseLinkStream(link: AgentLink): void {
    const next = (this.#streamsByLink.get(link) ?? 0) - 1
    if (next <= 0) this.#streamsByLink.delete(link)
    else this.#streamsByLink.set(link, next)
    this.#notifyIdleIfUnused(link)
  }

  #hasOtherActiveTurnsOnLink(link: AgentLink, excludeSessionId: string): boolean {
    for (const [sid, active] of this.#turnsBySession) {
      if (sid !== excludeSessionId && active.link === link) return true
    }
    return false
  }

  #notifyIdleIfUnused(link: AgentLink): void {
    if (!this.isLinkBusy(link)) this.#options.onLinkIdle?.(link)
  }

  #imageOptions(signal?: AbortSignal) {
    return {
      readImage: this.#options.readImage,
      supported: this.#catalog.imageSupported === true && (this.#options.canReadImages?.() ?? false),
      signal,
    }
  }

  #cleanupActive(lockKey: string, active: ActiveConversation): void {
    if (active.ephemeralParkTimer) {
      clearTimeout(active.ephemeralParkTimer)
      active.ephemeralParkTimer = undefined
    }
    active.unsubBridge()
    if (this.#turnsBySession.get(active.turn.sessionId) === active) {
      this.#turnsBySession.delete(active.turn.sessionId)
    }
    if (this.#turnsByKey.get(lockKey) === active) {
      this.#turnsByKey.delete(lockKey)
    }
    this.#notifyIdleIfUnused(active.link)
  }

  #isAuxiliarySidecarCandidate(options: AcpRequest): string | undefined {
    if (options.purpose !== undefined || !options.sessionId) return undefined
    if ((options.tools?.length ?? 0) > 0) return undefined
    if (hasPriorConversation(options.messages) || hasCompactionCheckpoint(options.messages)) return undefined
    return `${options.sessionId}::chat`
  }

  #isAuxiliarySidecarSync(options: AcpRequest): boolean {
    const candidateKey = this.#isAuxiliarySidecarCandidate(options)
    if (!candidateKey) return false
    const incomingSystem = routeSystemFingerprint(options)
    const active = this.#turnsByKey.get(candidateKey)
    if (active && !active.turn.terminated && !active.turn.promptSettled && active.continuation.routeSystem !== incomingSystem) {
      return true
    }
    const liveSystem = this.#coordinator.peekLiveRouteSystem(candidateKey)
    if (liveSystem !== undefined && liveSystem !== incomingSystem) {
      return true
    }
    if (
      typeof options.system === 'string'
      && options.system.trim() !== ''
      && options.maxTokens !== undefined
      && options.messages.length === 1
      && options.messages[0]?.role === 'user'
      && !options.messages.some((message) => message.role === 'system')
    ) {
      return true
    }
    return false
  }

  async #isAuxiliarySidecarAsync(options: AcpRequest): Promise<boolean> {
    const candidateKey = this.#isAuxiliarySidecarCandidate(options)
    if (!candidateKey) return false
    const incomingSystem = routeSystemFingerprint(options)
    const storedSystem = await this.#coordinator.peekRouteSystem(candidateKey)
    return storedSystem !== undefined && storedSystem !== incomingSystem
  }

  #resolveEphemeralContinuationKey(options: AcpRequest): string | undefined {
    if (reusableSessionKey(options) !== undefined) return undefined
    for (let index = options.messages.length - 1; index >= 0; index -= 1) {
      const message = options.messages[index]
      if (!message) continue
      if (message.role === 'assistant') break
      if (message.role !== 'tool') continue
      const owner = this.#bridge.ownerOfPending(message.toolCallId)
      if (owner && owner.startsWith('ephemeral:') && this.#turnsByKey.has(owner)) {
        return owner
      }
    }
    return undefined
  }

  #armEphemeralParkTimeout(lockKey: string, active: ActiveConversation, promptTimeoutMs: number): void {
    if (active.ephemeralParkTimer) {
      clearTimeout(active.ephemeralParkTimer)
      active.ephemeralParkTimer = undefined
    }
    const timeoutMs = Math.min(Math.max(promptTimeoutMs, 10_000), 120_000)
    const timer = setTimeout(() => {
      active.ephemeralParkTimer = undefined
      if (this.#turnsByKey.get(lockKey) !== active) return
      if (!active.turn.terminated && !active.turn.promptSettled) {
        active.turn.abort('Истекло время ожидания возврата инструмента для эфемерного запроса без sessionId')
      }
      this.#cleanupActive(lockKey, active)
      this.#bridge.releaseScope(active.turn.bridgeOwner)
      if (!active.link.closed) void active.link.closeSession(active.turn.sessionId).catch(() => undefined)
    }, timeoutMs)
    timer.unref?.()
    active.ephemeralParkTimer = timer
  }

  async #acquireConversationLock(key: string, signal?: AbortSignal): Promise<() => void> {
    const previous = this.#locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => current)
    this.#locks.set(key, tail)
    try {
      await withAbort(previous, signal, 'Запрос Antigravity ACP отменён во время ожидания блокировки чата')
    } catch (error) {
      release()
      if (this.#locks.get(key) === tail) this.#locks.delete(key)
      throw error
    }
    return () => {
      release()
      if (this.#locks.get(key) === tail) this.#locks.delete(key)
    }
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
      void this.#options.recycleLink(link).catch(() => undefined)
    }, idleMs)
    this.#idleTimer.unref?.()
  }

  async #tryQuotaFailover(input: {
    failedAccountId?: string
    model: string
    attemptedAccounts: Set<string>
    signal?: AbortSignal
    chatKey?: string
    liveKey?: string
    bridgeOwner: string
    sessionId: string
    link: AgentLink
  }): Promise<boolean> {
    if (!this.#options.failoverAccountOnQuota) return false
    if (input.failedAccountId) input.attemptedAccounts.add(input.failedAccountId)
    const switched = await this.#options.failoverAccountOnQuota({
      failedAccountId: input.failedAccountId,
      model: input.model,
      excludeAccountIds: input.attemptedAccounts,
      signal: input.signal,
    })
    if (!switched) return false
    const dropKey = input.chatKey ?? input.liveKey
    if (dropKey !== undefined) {
      this.#coordinator.drop(dropKey, DROP.accountChanged, { allowFreshRetry: true })
    }
    this.#bridge.invalidateScope(input.bridgeOwner, 'Переключение аккаунта при исчерпании квоты')
    if (!input.link.closed) {
      await input.link.closeSession(input.sessionId, { timeoutMs: 2_000 }).catch(() => undefined)
    }
    return true
  }
}

const QUOTA_NOTICE_PREFIX_RE = /^[A-Z][A-Z0-9_]*\s*\(?(?:c(?:o(?:d(?:e(?:\s+\d{0,3}(?:\)(?::.*)?)?)?)?)?)?)?$/

/** Проверяет, может ли потоковый текстовый префикс оказаться перехватываемым системным уведомлением (JSON-сбой или 429). */
export function mayBeInterceptableNotice(prefix: string, allowExecutor: boolean, allowQuota: boolean): boolean {
  const trimmedStart = prefix.trimStart()
  if (trimmedStart === '') return prefix.length <= 32
  if (
    allowExecutor
    && ACP_EXECUTOR_JSON_NOTICE.startsWith(trimmedStart)
    && prefix.length <= ACP_EXECUTOR_JSON_NOTICE.length + 64
  ) {
    return true
  }
  if (allowQuota && trimmedStart.startsWith('⚠') && !trimmedStart.trimEnd().includes('\n') && trimmedStart.length <= 2048) {
    const afterIcon = trimmedStart.slice(1)
    if (afterIcon === '' || /^\s*$/.test(afterIcon)) return true
    const body = afterIcon.trimStart()
    if (/^[A-Z][A-Z0-9_]*$/.test(body)) return true
    if (QUOTA_NOTICE_PREFIX_RE.test(body)) return true
    // Полное уведомление вида «⚠ Individual quota reached…» или «⚠ 5-hour third-party usage limit reached…».
    if (isQuotaReachedTextNotice(trimmedStart)) return true
    // Промежуточный потоковый префикс первого предложения (латиница/цифры/пробелы/дефисы до точки или двоеточия).
    if (body.length <= 80 && /^[A-Za-z0-9][A-Za-z0-9 -]*$/.test(body)) return true
    return false
  }
  return false
}

// Штатный движок DSH и команда сжатия billion-context используют один контракт ACP.
function isCompaction(purpose: string | undefined): boolean {
  return purpose === 'compaction' || purpose === 'bili-summary'
}

function canAutoSwitchForPurpose(purpose: AcpRequest['purpose']): boolean {
  return purpose === undefined || isCompaction(purpose)
}

function isTextStreamChunk(chunk: StreamChunk): boolean {
  return chunk.type === 'text-delta'
    || (chunk.type === 'block-start' && chunk.blockType === 'text')
    || (chunk.type === 'block-end' && chunk.block.type === 'text')
}

function recordEmittedBlock(continuation: ContinuationState, emitted: ContentBlock[], chunk: StreamChunk): void {
  if (chunk.type !== 'block-end') return
  continuation.emitted(chunk.block)
  emitted.push(structuredClone(chunk.block))
}

async function* drainTurn(turn: PromptTurn): AsyncGenerator<StreamChunk> {
  for (;;) {
    const chunk = await turn.nextChunk()
    if (chunk === undefined) return
    yield chunk
  }
}

export function classifyTurnOutcome(
  kind: Extract<StreamChunk, { type: 'finish' }>['reason']['kind'],
  promptSettled: boolean,
  context?: { reused?: boolean; consecutiveErrors?: number },
): TurnDeliveryOutcome {
  if (kind === 'aborted') return 'cancelled'
  if (kind === 'error') {
    if (!promptSettled) return 'failed'
    // 新建会话首轮即以 error 结束（例如冷重放超大历史触发 429 UPSTREAM_ERROR_NOTICE）：
    // 该 ACP 会话从未成功建立有效状态，绝不保留复用，避免下一轮「继续」重复踩坑。
    if (context?.reused === false) return 'failed'
    // 复用的老会话连续两次以 error 结束：说明该 ACP 会话自身已无法推进，放弃复用。
    if ((context?.consecutiveErrors ?? 0) >= 1) return 'failed'
    return 'cancelled'
  }
  return 'delivered'
}

function purposeTimeoutMs(purpose: string | undefined, fallback: number): number {
  if (purpose === 'session-title' || purpose === 'auxiliary') return Math.min(fallback, 90_000)
  if (isCompaction(purpose)) return Math.min(fallback, 600_000)
  return fallback
}

function parkedCallIdSet(turn: PromptTurn, bridge: McpToolBridge): Set<string> {
  const ids = new Set<string>()
  for (const call of turn.parkedCalls) {
    if (bridge.hasPending(call.callId)) ids.add(call.callId)
  }
  return ids
}
