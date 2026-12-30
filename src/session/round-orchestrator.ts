/**
 * 单回合流式编排器（`RoundOrchestrator`）：
 * 承接 `AntigravityAcpAdapter` 的串行化回合执行、工具续轮回喂、步间宿主消息透传、
 * 会话复用/恢复/分叉决策执行、prompt 构造与流式结果归档。
 */
import { join } from 'node:path'
import type {
  ContentBlock,
  GenerateOptions as LlmGenerateOptions,
  RequestMessage,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { QuotaFailoverRequest, QuotaFailoverResult } from '../accounts/failover.js'
import { appDataDirOf, geminiDirOf } from '../accounts/isolation.js'
import type { BridgeToolResult, McpToolBridge } from '../bridge/mcp-bridge.js'
import { withAbort } from '../core/abort.js'
import type { AgentLink } from '../protocol/agent-link.js'
import { HISTORY_AGENT_VERSION, isResourceNotFoundError } from '../protocol/agent-link.js'
import { historyHooksIntact } from '../runtime/custom-agent.js'
import type { CatalogStore } from './catalog-store.js'
import { buildHistoryPayload, resolveHistoryImages } from './history-payload.js'
import { HistoryTransfer } from './history-transfer.js'
import { applySessionSelection, selectionNeedsUpdate } from './model-router.js'
import type {
  CompactionForkSource,
  LiveSession,
  SessionCoordinator,
  TurnDeliveryOutcome,
} from './session-coordinator.js'
import type { LifecycleAccountRef, LifecycleLog, SessionLifecycleService } from './session-lifecycle.js'
import { AGY_ADAPTER_ERROR, assertSameAccount, translateTransientLinkError } from './session-lifecycle.js'
import { ContinuationState, incrementalMessages, reusableSessionKey, rotateContinuation } from './session-reuse.js'
import {
  assertPromptBudget,
  buildCompactionDeltaPrompt,
  buildDeltaPrompt,
  buildFullPrompt,
  buildMidTurnHostContent,
  buildRestoredRequest,
  buildSummaryPrompt,
  buildToolResultContent,
  FULL_PROMPT_BYTE_BUDGET,
  type FullPromptBudgetReport,
  hasPriorConversation,
  hasPriorProviderConversation,
  type ImageContentOptions,
  lastAssistantFromOtherProvider,
  type PromptBudgetPath,
  promptTextBytes,
} from './transcript.js'
import type { ActiveConversation, TurnRegistry } from './turn-registry.js'
import type { PromptContent } from './turn-runner.js'
import { isModelNotFoundErrorText, PromptTurn } from './turn-runner.js'
import { isQuotaExhaustedError } from './upstream-errors.js'

type GenerateOptions = LlmGenerateOptions<string>

export interface RoundOrchestratorDeps {
  readonly cwd: string
  readonly resolveCwd?: (dshSessionId?: SessionId) => string
  readonly bridge: McpToolBridge
  readonly catalog: CatalogStore
  readonly coordinator: SessionCoordinator
  readonly registry: TurnRegistry
  readonly lifecycle: SessionLifecycleService
  readonly readSettings: () => {
    resumeSessions?: boolean
    autoSwitchAccountOnQuota?: boolean
    cancelGraceMs?: number
    idleRecycleMs?: number
    promptTimeoutMs?: number
    bridgeParkSettleMs?: number
    enableNativeImageGeneration?: boolean
  }
  readonly beforeResolveAccount?: (signal?: AbortSignal) => Promise<void>
  readonly resolveAccount?: () => LifecycleAccountRef | undefined
  readonly failoverAccountOnQuota?: (request: QuotaFailoverRequest) => Promise<QuotaFailoverResult | undefined>
  readonly resolveSessionHeader?: (id: SessionId) => Pick<SessionHeader, 'isSeeded' | 'parentSession'> | undefined
  readonly imageOptions: (signal?: AbortSignal) => ImageContentOptions
  readonly isDisposed: () => boolean
  readonly isLinkBusy: (link: AgentLink) => boolean
  readonly cleanupEphemeralSession: (
    link: AgentLink,
    sessionId: string,
    bridgeOwner: string,
    account: LifecycleAccountRef | undefined,
  ) => void
  readonly recycleLinkQuietly: (link: AgentLink) => Promise<void>
  readonly onPromptActivitySettled?: (account: LifecycleAccountRef | undefined) => void
  readonly log?: LifecycleLog
}

export class RoundOrchestrator {
  readonly #deps: RoundOrchestratorDeps

  constructor(deps: RoundOrchestratorDeps) {
    this.#deps = deps
  }

  async *streamSerialized(lockKey: string, options: GenerateOptions): AsyncGenerator<StreamChunk> {
    if (this.#deps.isDisposed()) {
      throw LlmError.fromFailure({ message: 'Адаптер Antigravity ACP выгружен', code: 'AGY_LINK_CLOSED' })
    }

    const existing = this.#deps.registry.getByKey(lockKey)
    if (existing) {
      if (!existing.turn.terminated && !existing.turn.promptSettled) {
        const tail = existing.continuation.extractTrailingToolBatch(options.messages).toolResults
        const acceptsContinuation = tail.length > 0 && existing.continuation.accepts(options, tail.length)
        if (acceptsContinuation && matchesParkedCalls(existing.turn, tail, this.#deps.bridge)) {
          // 必须在 rotateContinuation 刷新 #knownIds 前提取步间新增的宿主消息，避免被静默吞掉（Issue #10）。
          const midTurnHostMessages = existing.continuation.collectMidTurnHostMessages(options, tail.length)
          existing.replayAfterPrompt ||= existing.continuation.hasNewCheckpoint(options.messages)
          rotateContinuation(existing, options)
          yield* this.#runContinuation(lockKey, existing, options, tail, midTurnHostMessages)
          return
        }
        if (acceptsContinuation && matchesCurrentStepParkedCalls(existing.turn, tail)) {
          // После потери хотя бы одного канала результат нельзя передавать вторым prompt.
          // Сначала отвязываем живую сессию, чтобы отмена не сняла маркер неизвестной доставки.
          const droppedCalls = existing.turn.parkedCalls
            .filter((call) => !this.#deps.bridge.hasPending(call.callId))
            .map((call) => call.callId)
          this.#deps.log?.info(
            `antigravity-acp: потеряно каналов MCP: ${droppedCalls.length}, повтор без нового запроса запрещён`,
          )
          const chatKey = reusableSessionKey(options)
          if (chatKey !== undefined) {
            this.#deps.coordinator.drop(chatKey, false)
          }
          existing.turn.abort('Канал MCP закрылся до получения результата')
          this.#deps.bridge.invalidateScope(existing.turn.bridgeOwner, 'Соединение с инструментом потеряно')
        } else {
          const reason =
            tail.length === 0 ? 'no-trailing-tool' : !acceptsContinuation ? 'unmatched-prefix' : 'unmatched-call'
          this.#deps.log?.info(
            `antigravity-acp: 当前输入未命中热工具续轮（reason=${reason} tail=${tail.length} session=${existing.turn.sessionId}），放弃旧回合转入新轮`,
          )
          existing.turn.abort('输入已偏离当前工具续轮，放弃旧回合')
        }
      } else {
        this.#deps.log?.info(
          `antigravity-acp: 上一步活跃回合已结束（terminated=${existing.turn.terminated} settled=${existing.turn.promptSettled} session=${existing.turn.sessionId}），转入新轮`,
        )
      }
      // 工具交付后 prompt 可能在宿主执行工具期间结束，旧 stream 的 finally 已先退出。
      // 新轮开始前移除该残留 turn 的 session 路由与桥监听，避免跨轮接收调用及 busy 泄漏。
      this.#deps.registry.cleanupActive(lockKey, existing)
    }

    let retainedLink: AgentLink | undefined
    const retainTurnLink = (next: AgentLink): void => {
      if (retainedLink === next) return
      if (retainedLink) this.#deps.registry.releaseLinkStream(retainedLink)
      this.#deps.registry.retainLinkStream(next)
      retainedLink = next
    }
    const releaseTurnLink = (): void => {
      if (!retainedLink) return
      const prev = retainedLink
      retainedLink = undefined
      this.#deps.registry.releaseLinkStream(prev)
    }
    const attempted = new Set<string>()
    try {
      // Привязываем повтор к конкретной ревизии выбранного аккаунта, даже если изменился активный профиль.
      let retry: LifecycleAccountRef | undefined
      for (;;) {
        retry = yield* this.#runNewRound(lockKey, options, retainTurnLink, releaseTurnLink, attempted, retry)
        if (!retry) break
        releaseTurnLink()
        options.signal?.throwIfAborted()
      }
    } finally {
      releaseTurnLink()
    }
  }

  async *#runNewRound(
    lockKey: string,
    options: GenerateOptions,
    retainTurnLink: (link: AgentLink) => void,
    releaseTurnLink: () => void,
    attempted: Set<string>,
    retry?: LifecycleAccountRef,
  ): AsyncGenerator<StreamChunk, LifecycleAccountRef | undefined> {
    const settings = this.#deps.readSettings()
    const sessionCwd = this.#resolveSessionCwd(options.sessionId)
    const chatKey = reusableSessionKey(options)
    const bridgeOwner = chatKey ?? lockKey
    const tools = options.tools ?? []
    const priorHistory = options.purpose === undefined && hasPriorConversation(options.messages)
    const priorProviderHistory =
      options.purpose === undefined && hasPriorProviderConversation(options.messages, options.provider)
    const header =
      options.purpose === undefined && options.sessionId !== undefined
        ? this.#deps.resolveSessionHeader?.(options.sessionId)
        : undefined
    // parentSession 只表明来源；仅继承了事件前缀的会话才有资格尝试 ACP 分叉。
    const isSeededSession = header?.isSeeded === true
    const parentKey =
      isSeededSession && header.parentSession
        ? reusableSessionKey({ sessionId: header.parentSession, purpose: undefined })
        : undefined

    // 若该对话上一轮刚取消且 agent 尚未确认停止，先等宽限期收尾，
    // 绝不抢在确认前向同一 sessionId 发新 prompt（实测 agent 会直接拒成 wait for it to finish）。
    if (chatKey !== undefined) {
      const existingLive = this.#deps.coordinator.getLive(chatKey)
      const pendingCancel = existingLive ? this.#deps.registry.getPendingCancel(existingLive.sessionId) : undefined
      if (pendingCancel) {
        await withAbort(pendingCancel.promise, options.signal, 'Antigravity ACP 请求在等待上轮取消确认时被取消')
      }
    }

    // 热会话可直接复用 live.link，不一定会走 getLink。先同步，再为复用决策和新会话注册取同一份账号快照。
    if (this.#deps.beforeResolveAccount) await this.#deps.beforeResolveAccount(options.signal)
    const account = this.#deps.resolveAccount?.()
    if (retry) assertSameAccount(retry, account)
    if (this.#deps.resolveAccount && !account) {
      throw LlmError.fromFailure({
        message: 'Выберите авторизованный аккаунт в настройках Antigravity ACP.',
        code: AGY_ADAPTER_ERROR.NO_ACCOUNT,
      })
    }

    let live: LiveSession | undefined
    let reused = false
    let deltaStartIndex: number | undefined
    let compactionFork: { key: string; source: CompactionForkSource } | undefined
    let resetFreshForPriorHistory = false
    let mayRestore = false

    if (chatKey !== undefined) {
      const previous = this.#deps.coordinator.getLive(chatKey)
      const canRestore = (isResetFresh = false) =>
        (!retry || isResetFresh) &&
        !isSeededSession &&
        !!account?.id &&
        (!previous || isResetFresh || previous.accountId === account.id) &&
        this.#deps.coordinator.canRestoreHistory(chatKey, options, account.id)
      const decision = await this.#deps.coordinator.decide({
        key: chatKey,
        options,
        cwd: sessionCwd,
        hasPriorHistory: priorProviderHistory,
        isSeededSession,
        ...(parentKey ? { parentKey } : {}),
        lastAssistantForeign:
          options.purpose === undefined && lastAssistantFromOtherProvider(options.messages, options.provider),
        resumeEnabled: settings.resumeSessions !== false,
        hasValidBridgeScope: (k) => this.#deps.bridge.hasScope(k),
        isParentBusy: (k) => {
          if (this.#deps.registry.getByKey(k)) return true
          const parentLive = this.#deps.coordinator.getLive(k)
          return Boolean(parentLive && this.#deps.registry.getPendingCancel(parentLive.sessionId))
        },
        currentAccountId: account?.id,
        currentAccountRevision: account?.revision,
        log: this.#deps.log,
      })
      if (decision.kind === 'unrecoverable') {
        this.#deps.log?.warn(`antigravity-acp: отказ продолжения сессии key=${chatKey}: ${decision.reason}`)
        throw LlmError.fromFailure({
          message:
            'Не удалось безопасно продолжить прежний ход ACP. История сохранена. Проверьте результат последнего действия и отправьте новое сообщение.',
          code: AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
        })
      }
      if (decision.kind === 'reset-fresh' || decision.kind === 'resume') {
        mayRestore = canRestore(decision.kind === 'reset-fresh')
      }
      if (decision.kind === 'reuse') {
        live = decision.live
        reused = true
        deltaStartIndex = decision.deltaStartIndex
        retainTurnLink(live.link)
        const forceConfigSync = live.configDirty === true
        if (
          forceConfigSync ||
          decision.needsConfigUpdate ||
          selectionNeedsUpdate(live.configOptions, options.model, options.reasoningEffort)
        ) {
          const liveRef = live
          try {
            const updated = await applySessionSelection({
              link: liveRef.link,
              sessionId: liveRef.sessionId,
              configOptions: liveRef.configOptions,
              model: options.model,
              effort: options.reasoningEffort,
              force: forceConfigSync,
              signal: options.signal,
              log: this.#deps.log,
              onConfigOptions: (opts) => {
                liveRef.configOptions = opts
              },
            })
            if (updated) {
              liveRef.configOptions = updated
              if (this.#deps.catalog.acceptsAccount(account)) {
                this.#deps.catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
              }
            }
            this.#deps.lifecycle.clearModelRecoveryCooldown(options.model, account)
            this.#deps.coordinator.updateLiveRoute(liveRef, options, updated ?? liveRef.configOptions)
            this.#deps.log?.info(
              `antigravity-acp: ${forceConfigSync ? '强制校准' : '原位切换'}会话配置 session=${liveRef.sessionId} model=${options.model}` +
                ` effort=${options.reasoningEffort?.toString() ?? 'default'}（免重放复用）`,
            )
          } catch (error) {
            if (isResourceNotFoundError(error)) {
              this.#deps.log?.warn(
                `antigravity-acp: 复用会话 session=${liveRef.sessionId} 在远端已不存在（-32002），已清理失效映射并重建会话`,
              )
              this.#deps.coordinator.markResetPending(chatKey, { live: liveRef, allowFreshRetry: true })
              await this.#deps.coordinator.flushStore()
              this.#deps.bridge.invalidateScope(bridgeOwner, '远端 ACP 会话已不存在（-32002）')
              resetFreshForPriorHistory = priorProviderHistory
              mayRestore = canRestore()
              live = undefined
              reused = false
              deltaStartIndex = undefined
              releaseTurnLink()
            } else if (isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))) {
              this.#deps.coordinator.markLinkConfigDirty(liveRef.link)
              const entry = this.#deps.coordinator.snapshotEntry(liveRef)
              if (
                entry &&
                settings.resumeSessions !== false &&
                (await this.#deps.lifecycle.tryRetireLinkForMissingModel(liveRef.link, options.model, account))
              ) {
                this.#deps.log?.warn(
                  `antigravity-acp: 复用会话切换模型 ${options.model} 命中 Unknown model ID，已优雅退位旧进程并在新进程通过 session/resume 接续`,
                )
                mayRestore = canRestore()
                this.#deps.coordinator.persist(liveRef)
                this.#deps.coordinator.drop(chatKey, false)
                this.#deps.bridge.invalidateScope(bridgeOwner, '上游模型缺失，退位旧链路并恢复会话')
                releaseTurnLink()
                live = await this.#deps.lifecycle.resume(
                  chatKey,
                  bridgeOwner,
                  entry,
                  options,
                  settings.promptTimeoutMs,
                  account,
                  true,
                  1,
                  liveRef.link,
                  retainTurnLink,
                  mayRestore,
                )
                if (!live) {
                  reused = false
                  resetFreshForPriorHistory = priorProviderHistory
                  this.#deps.bridge.invalidateScope(bridgeOwner, 'Прежняя сессия ACP отсутствует')
                }
              } else {
                throw error
              }
            } else {
              if (!options.signal?.aborted) {
                const transient = translateTransientLinkError(error, 'session/set_config_option')
                if (transient) {
                  if (transient.code === AGY_ADAPTER_ERROR.TRANSPORT) {
                    this.#deps.coordinator.drop(chatKey, false)
                  }
                  throw transient
                }
              }
              throw error
            }
          }
        }
        if (live) {
          // 无论 tools 是否为空都必须刷新当前作用域目录：空工具集回合必须清空上一轮残留工具，
          // 避免禁工具回合仍通过 MCP 桥权限放行并 park 上一轮工具。
          this.#deps.bridge.activateRound(tools, bridgeOwner)
        }
      } else if (decision.kind === 'resume') {
        live = await this.#deps.lifecycle.resume(
          chatKey,
          bridgeOwner,
          decision.entry,
          options,
          settings.promptTimeoutMs,
          account,
          decision.needsConfigUpdate,
          0,
          undefined,
          retainTurnLink,
          mayRestore,
        )
        reused = !!live
        if (live) deltaStartIndex = decision.deltaStartIndex
        else {
          resetFreshForPriorHistory = priorProviderHistory
          this.#deps.bridge.invalidateScope(bridgeOwner, 'Прежняя сессия ACP отсутствует')
        }
      } else if (decision.kind === 'fork') {
        live = await this.#deps.lifecycle.fork(
          chatKey,
          bridgeOwner,
          decision.parentEntry,
          options,
          settings.promptTimeoutMs,
          account,
          decision.needsConfigUpdate,
          0,
          undefined,
          retainTurnLink,
        )
        reused = live !== undefined
        if (reused) deltaStartIndex = decision.deltaStartIndex
        else if (priorHistory) {
          this.#deps.log?.info('antigravity-acp: session/fork 不可用或未命中，将新建会话并重放当前历史')
        }
      } else if (decision.kind === 'reset-fresh') {
        resetFreshForPriorHistory = priorProviderHistory
        // 必须在 decide 之后作废：提前作废会改变内存/磁盘恢复分支。
        // 空工具集不会 beginRound，也必须撤销旧凭证、目录与挂起调用。
        this.#deps.bridge.invalidateScope(bridgeOwner, '重建 ACP 会话，作废旧工具作用域')
        if (priorHistory) this.#deps.log?.info(`antigravity-acp: ${decision.reason}（将新建会话并重放当前历史）`)
      }
    }

    let link: AgentLink
    let sessionId: string
    let systemViaMeta = false

    if (live) {
      link = live.link
      sessionId = live.sessionId
      systemViaMeta = live.systemViaMeta
    } else if (chatKey === undefined && options.purpose === 'compaction' && options.sessionId !== undefined) {
      const sourceKey = reusableSessionKey({ sessionId: options.sessionId, purpose: undefined })!
      const sourceLive = this.#deps.coordinator.getLive(sourceKey)
      const pendingSourceCancel = sourceLive ? this.#deps.registry.getPendingCancel(sourceLive.sessionId) : undefined
      if (pendingSourceCancel) {
        await withAbort(
          pendingSourceCancel.promise,
          options.signal,
          'Antigravity ACP 压缩请求在等待源会话取消确认时被取消',
        )
      }
      const sourceActiveTurn = this.#deps.registry.getByKey(sourceKey)
      // 仅当源回合处于干净挂起等待 MCP 工具回包（checkpointDirty=false、原工具仍在 bridge.pending、
      // 且上游未在等待期间私自推进产生 #deferred 事件）时才允许只读 session/fork；
      // 若源回合仍在流式输出、或已触发 180s MCP 超时断连/跑偏，安全回退冷重放摘要避免分叉脏轨迹。
      const sourceTurnUnforkable = Boolean(
        sourceActiveTurn &&
          !sourceActiveTurn.turn.terminated &&
          !sourceActiveTurn.turn.promptSettled &&
          (sourceActiveTurn.checkpointDirty ||
            !sourceActiveTurn.turn.awaitingToolResults ||
            sourceActiveTurn.turn.hasDeferredEvents),
      )
      let forked: Awaited<ReturnType<SessionLifecycleService['forkEphemeral']>>
      if (!sourceTurnUnforkable) {
        const resolved = await this.#deps.coordinator.resolveCompactionForkSource({
          sourceKey,
          options,
          cwd: sessionCwd,
          resumeEnabled: settings.resumeSessions !== false,
          currentAccountId: account?.id,
          currentAccountRevision: account?.revision,
        })
        if (resolved.ok) {
          forked = await this.#deps.lifecycle.forkEphemeral(
            resolved.source.sessionId,
            options,
            settings.promptTimeoutMs,
            account,
            resolved.source.needsConfigUpdate,
            resolved.source.forkMessageId,
            0,
            undefined,
            retainTurnLink,
          )
          if (forked) {
            compactionFork = { key: sourceKey, source: resolved.source }
          }
        } else {
          this.#deps.log?.info(`antigravity-acp: 压缩请求不满足免重放分叉条件（${resolved.reason}），回退冷重放摘要`)
        }
      } else {
        const reason = sourceActiveTurn?.checkpointDirty
          ? '源会话仍在流式输出中'
          : '源会话挂起工具通道已断连或已产生延迟事件'
        this.#deps.log?.info(`antigravity-acp: ${reason}，压缩请求安全回退冷重放摘要`)
      }

      if (forked) {
        link = forked.link
        sessionId = forked.sessionId
        systemViaMeta = forked.systemViaMeta
      } else {
        const prepared = await this.#deps.lifecycle.openNew(
          bridgeOwner,
          options,
          account,
          settings.promptTimeoutMs,
          0,
          undefined,
          retainTurnLink,
        )
        link = prepared.link
        sessionId = prepared.sessionId
        systemViaMeta = prepared.systemViaMeta
      }
    } else {
      let prepared: Awaited<ReturnType<SessionLifecycleService['openNew']>>
      try {
        prepared = await this.#deps.lifecycle.openNew(
          bridgeOwner,
          options,
          account,
          settings.promptTimeoutMs,
          0,
          undefined,
          retainTurnLink,
        )
      } catch (error) {
        if (chatKey !== undefined && resetFreshForPriorHistory) {
          this.#deps.coordinator.markAllowFreshRetry(chatKey)
        }
        throw error
      }
      link = prepared.link
      sessionId = prepared.sessionId
      systemViaMeta = prepared.systemViaMeta
      if (chatKey !== undefined) {
        live = this.#deps.coordinator.registerNew({
          key: chatKey,
          sessionId,
          link,
          options,
          cwd: sessionCwd,
          systemViaMeta,
          configOptions: prepared.configOptions,
          accountId: account?.id,
          accountRevision: account?.revision,
        })
      }
    }

    retainTurnLink(link)
    const continuation = new ContinuationState(options)
    let active: ActiveConversation | undefined
    const nativeImageGenEnabled = chatKey !== undefined && settings.enableNativeImageGeneration === true
    const turn = new PromptTurn(sessionId, {
      link,
      bridge: this.#deps.bridge,
      bridgeOwner,
      promptTimeoutMs: purposeTimeoutMs(options.purpose, settings.promptTimeoutMs ?? 1_800_000),
      parkSettleMs: settings.bridgeParkSettleMs ?? 50,
      oneShot: chatKey === undefined,
      allowedBrainRoots: allowedBrainRootsForAccount(account),
      enableNativeImageGeneration: nativeImageGenEnabled,
      workspaceCwd: sessionCwd,
      resolveWorkspaceCwd: () => this.#resolveSessionCwd(options.sessionId),
      onConfigOptions: (opts) => {
        if (live) live.configOptions = opts
        if (this.#deps.catalog.acceptsAccount(account)) {
          this.#deps.catalog.observeConfigOptions(opts, { authoritative: false, modelId: options.model })
        }
      },
      onUsageUpdate: (size) => {
        if (typeof size === 'number' && size > 0 && this.#deps.catalog.acceptsAccount(account)) {
          this.#deps.catalog.noteContextWindow(options.model, size)
        }
      },
      onPromptSettled: (settledTurn, response) => {
        this.#deps.registry.resolvePendingCancel(settledTurn)
        if (response) {
          const own = this.#deps.coordinator.findBySessionId(settledTurn.sessionId)
          if (own?.cancelled) {
            // settle 可能早于当前消费步的 advance。只有当前步已落盘才可清除 inFlight；
            // 持有本 turn 的 active 对象而非回查 registry：取消时 onTerminate 可能已注销，
            // 延迟到达的 settle 仍需读取本步 advance 后的状态并落盘。
            if (own === live && active?.checkpointDirty === false) this.#deps.coordinator.persist(own)
          } else if (own === undefined && settledTurn.terminated && chatKey !== undefined) {
            // 消费者提前关流已放弃内存句柄（保留磁盘 inFlight），延迟取消落定后静默关闭旧会话避免远端残留。
            void this.#deps.lifecycle.closeSessionQuietly(link, settledTurn.sessionId)
          } else if (settledTurn.roundEnded && !settledTurn.terminated) {
            // 工具挂起等待 DSH 回喂期间上游 ACP prompt 已提前结束（例如 agy 180s MCP CallTool 超时，Issue #19 / PR #20）：
            // 旧 ACP 会话已与 DSH 历史分叉，绝不 persist(own) 清除 inFlight（否则无 tool 结果时会被误复用），
            // 立即回收注册表与桥挂起项、静默关闭旧会话，仅移除内存句柄（保留磁盘 inFlight 标记并允许同进程 reset-fresh 重建），
            // 避免泄漏 #turnsBySession / isLinkBusy 或误复用分叉会话。
            const parkedActive = this.#deps.registry.getBySession(settledTurn.sessionId)
            if (parkedActive) this.#deps.registry.cleanupActive(lockKey, parkedActive)
            if (parkedActive === active)
              this.#deps.bridge.invalidateScope(bridgeOwner, 'Ход ACP завершился до результата инструмента')
            if (chatKey !== undefined && own && own === live) {
              this.#deps.coordinator.drop(chatKey, false)
            }
            void this.#deps.lifecycle.closeSessionQuietly(link, settledTurn.sessionId)
          }
        } else if (
          settledTurn.terminated &&
          (link.closed || (!this.#deps.isLinkBusy(link) && !this.#hasSiblingSessionOnLink(link, sessionId)))
        ) {
          void this.#deps.recycleLinkQuietly(link)
        }
        this.#deps.onPromptActivitySettled?.(account)
        this.#deps.registry.notifyIdleIfUnused(link)
      },
      onTerminate: (reason, info) => {
        if (info?.historyUnconfirmed) {
          // Неизвестный результат нельзя превращать в отмену с повторным исполнением или сменой профиля.
          if (chatKey && this.#deps.coordinator.getLive(chatKey) === live) this.#deps.coordinator.drop(chatKey, false)
          this.#deps.bridge.invalidateScope(bridgeOwner, 'Не подтверждена передача истории ACP')
          if (active) this.#deps.registry.cleanupActive(lockKey, active)
          return
        }
        if (isModelNotFoundErrorText(reason)) {
          const marked = this.#deps.coordinator.markLinkConfigDirty(link)
          if (marked > 0) {
            this.#deps.log?.warn(
              `antigravity-acp: 检测到上游模型缺失错误，已标记同链路 ${marked} 个会话下次复用前强制校准模型`,
            )
          }
          void this.#deps.lifecycle.tryRetireLinkForMissingModel(link, options.model, account).catch(() => undefined)
        }
        const curActive = this.#deps.registry.getBySession(sessionId)
        if (info?.aborted === true && !turn.promptStarted) {
          // 在 prompt 发出前（例如 markInFlightBeforePrompt 等待落盘期间）中止：
          // 未触达 ACP 回合，绝不发送无效 session/cancel 或误杀共享链路，仅做轻量清理。
          this.#deps.bridge.resetPending(reason, bridgeOwner)
          if (curActive) this.#deps.registry.cleanupActive(lockKey, curActive)
          if (chatKey !== undefined) {
            this.#deps.coordinator.drop(chatKey, false)
            if (!reused) void this.#deps.lifecycle.closeSessionQuietly(link, sessionId)
          }
          return
        }
        const cancelled = info?.aborted === true && turn.promptStarted
        if (cancelled) {
          // 仅当当前消费步已完成 advance（checkpointDirty === false）时允许 markCancelled 直接落盘，
          // 防止 prompt 已 settle 但流尚未消费 finish 时用上一步旧快照清除 inFlight。
          this.#deps.coordinator.markCancelled(sessionId, turn.promptSettled && curActive?.checkpointDirty === false)
          this.#deps.bridge.resetPending(reason, bridgeOwner)
          if (curActive) this.#deps.registry.cleanupActive(lockKey, curActive)
          if (!turn.promptSettled) {
            this.#deps.registry.trackPendingCancel({
              sessionId,
              link,
              turn,
              graceMs: Math.max(0, settings.cancelGraceMs ?? 30_000),
              forceReclaim: async () => {
                if (chatKey !== undefined) {
                  const cur = this.#deps.coordinator.getLive(chatKey)
                  if (cur?.sessionId === sessionId) this.#deps.coordinator.drop(chatKey, false)
                }
                if (!link.closed && this.#hasSiblingSessionOnLink(link, sessionId)) {
                  await this.#deps.lifecycle.closeSessionQuietly(link, sessionId)
                } else {
                  await this.#deps.recycleLinkQuietly(link)
                }
              },
            })
          }
          return
        }
        if (info?.clean === true) {
          this.#deps.bridge.resetPending(reason, bridgeOwner)
          if (curActive) this.#deps.registry.cleanupActive(lockKey, curActive)
          return
        }
        this.#deps.bridge.invalidateScope(bridgeOwner, reason)
        if (chatKey !== undefined) {
          if (info?.resourceNotFound === true) {
            this.#deps.coordinator.markResetPending(chatKey, { allowFreshRetry: true })
          } else {
            this.#deps.coordinator.drop(chatKey, false, { allowFreshRetry: true })
          }
        }
        if (curActive) this.#deps.registry.cleanupActive(lockKey, curActive)
        // 方案 A 故障隔离：若共享链路仍存活且有其它并发对话（含两轮间隙的空闲活会话），只关闭故障会话，不误杀其它会话。
        if (!link.closed && this.#hasSiblingSessionOnLink(link, sessionId)) {
          void this.#deps.lifecycle.closeSessionQuietly(link, sessionId)
        } else {
          void this.#deps.recycleLinkQuietly(link)
        }
      },
      onBridgePermission: (tool) => {
        this.#deps.log?.info(`antigravity-acp: 私有 MCP 桥放行 tool=${tool}（审批与执行由 DSH 负责）`)
      },
      onOffloadedMediaPermission: () => {
        this.#deps.log?.info(`antigravity-acp: 放行原生只读 read_file 查看本会话媒体图片 session=${sessionId}`)
      },
      onNativeImageGenerationPermission: (info) => {
        this.#deps.log?.info(
          `antigravity-acp: 放行原生 Nano Banana 生图 generate_image name=${info.imageName} refs=${info.referenceCount} session=${sessionId}`,
        )
      },
      onArgumentIssues: (info) => {
        this.#deps.log?.warn(
          `antigravity-acp: 工具参数预检 tool=${info.tool} missing=[${info.missing.join(',')}] unknown=${info.unknownCount}`,
        )
      },
      onPermissionDiagnostic: (diag) => {
        this.#deps.log?.warn(`antigravity-acp: 权限请求诊断 ${JSON.stringify(diag)}`)
      },
      onNativeRefusal: (info) => {
        this.#deps.log?.warn(
          `antigravity-acp: 拒绝原生能力请求 ${info.detail}${info.toolName ? `（${info.toolName}）` : ''}（第 ${info.count} 次）`,
        )
      },
      onNativeAutoApproved: (info) => {
        this.#deps.log?.warn(
          `antigravity-acp: 检测到 agy 自动放行了非桥原生工具（autoReview=${JSON.stringify(info.autoReview)}）` +
            ` tool=${info.toolName ?? 'unknown'} id=${info.toolCallId ?? 'unknown'} session=${sessionId}`,
        )
      },
    })

    const unsubBridge = this.#deps.bridge.onParked(bridgeOwner, (call) => {
      if (!turn.promptStarted) {
        this.#deps.bridge.resetPending('Запрос ACP ещё не начат', bridgeOwner)
        return
      }
      turn.handleParkedCall(call)
    })
    active = { turn, link, continuation, routeModel: options.model, checkpointDirty: true, unsubBridge }
    this.#deps.registry.registerActive(lockKey, active)

    let promptContent: PromptContent
    let promptPath: PromptBudgetPath = 'full'
    let promptMessages: readonly RequestMessage[] = options.messages
    let budgetReport: FullPromptBudgetReport | undefined
    let transfer: HistoryTransfer | undefined
    try {
      const imageOpts = this.#deps.imageOptions(options.signal)
      const logBudget = (label: string, report: FullPromptBudgetReport): void => {
        budgetReport = report
        const extraNotes: string[] = []
        if (report.foldedSystemSections) {
          extraNotes.push(`折叠旧系统段 ${report.foldedSystemSections} 项(省 ${report.foldedSystemSavedBytes ?? 0}B)`)
        }
        if (report.omittedCheckpointQuotes) extraNotes.push(`省略检查点引用 ${report.omittedCheckpointQuotes} 条`)
        if (report.elidedAssistantMessages > 0) {
          extraNotes.push(`省略助手旧推理/调用参数 ${report.elidedAssistantMessages} 条`)
        }
        if (report.droppedNotices > 0) {
          extraNotes.push(`宿主通知 ${report.droppedNotices} 条`)
        }
        if ((report.dedupedCurrentRequestSavedBytes ?? 0) > 0) {
          extraNotes.push(`当前请求去重省 ${report.dedupedCurrentRequestSavedBytes}B`)
        }
        if (report.compactedSystemMode !== undefined) {
          extraNotes.push(`压缩工具描述(${report.compactedSystemMode}, 省 ${report.compactedSystemSavedBytes ?? 0}B)`)
        }
        const suffix = extraNotes.length > 0 ? `、${extraNotes.join('、')}` : ''
        this.#deps.log?.warn(
          `antigravity-acp: ${label}超出字节预算 ${report.originalBytes}B → ${report.finalBytes}B，` +
            `省略工具结果 ${report.elidedToolResults} 条、较早消息 ${report.droppedMessages} 条${suffix}`,
        )
      }
      if (reused && live) {
        promptPath = 'delta'
        const delta = incrementalMessages(options.messages, deltaStartIndex ?? live.sentCount, {
          skipToolResults: live.cancelled === true,
        })
        promptMessages = delta
        promptContent = await buildDeltaPrompt(delta, {
          ...imageOpts,
          onBudget: (report) => logBudget('增量请求', report),
        })
      } else if (compactionFork) {
        promptPath = 'compaction-delta'
        promptMessages = [
          ...(compactionFork.source.extraUndeliveredMessages ?? []),
          ...(options.messages.length > 0 ? [options.messages[options.messages.length - 1]!] : []),
        ]
        promptContent = await buildCompactionDeltaPrompt(options.messages, {
          ...imageOpts,
          truncatedPrefix: !compactionFork.source.forkMessageId && compactionFork.source.truncatedPrefix === true,
          extraUndeliveredMessages: compactionFork.source.extraUndeliveredMessages,
        })
      } else if (options.purpose === 'compaction' || options.purpose === 'bili-summary') {
        promptContent = await buildSummaryPrompt(
          systemViaMeta ? undefined : options.system,
          options.messages,
          imageOpts,
        )
      } else {
        promptPath = 'full'
        promptMessages = options.messages
        const systemBlock = systemViaMeta ? undefined : options.system
        const promptOptions = {
          ...imageOpts,
          ...(mayRestore ? { resolvedImages: new WeakMap() } : {}),
          toolPlan: this.#deps.bridge.exposedToolsPlan(bridgeOwner),
          enableNativeImageGeneration: nativeImageGenEnabled,
        }
        let report: FullPromptBudgetReport | undefined
        promptContent = await buildFullPrompt(systemBlock, options.messages, tools, {
          ...promptOptions,
          onBudget: (value) => {
            report = value
          },
        })
        const losesHistory =
          report &&
          (report.elidedToolResults ||
            report.elidedAssistantMessages ||
            report.droppedMessages ||
            report.droppedNotices ||
            report.foldedSystemSections ||
            report.omittedCheckpointQuotes ||
            report.compactedSystemMode !== undefined)
        if (
          mayRestore &&
          live &&
          chatKey &&
          account &&
          (losesHistory || promptTextBytes(promptContent) > FULL_PROMPT_BYTE_BUDGET)
        ) {
          const channel = link.history
          const agentVersion = link.initializeResponse?.agentInfo?.version
          const supportsHistoryVersion =
            agentVersion === HISTORY_AGENT_VERSION ||
            (typeof agentVersion === 'string' && /^1\.6\.\d+$/.test(agentVersion))
          const history =
            channel &&
            supportsHistoryVersion &&
            historyHooksIntact(channel.agentRoot) &&
            buildHistoryPayload(options.messages)
          if (!channel || !history) {
            if (promptTextBytes(promptContent) <= FULL_PROMPT_BYTE_BUDGET) {
              if (report) logBudget('Восстановление', report)
            } else {
              throw LlmError.fromFailure({
                code: AGY_ADAPTER_ERROR.PROMPT_TOO_LARGE,
                message:
                  'История не помещается в один запрос ACP. Проверьте версию agy, настройки и вложения или сожмите контекст в DSH. Частичный запрос не отправлен.',
              })
            }
          } else {
            const images = await resolveHistoryImages(history.images, promptOptions)
            const current = buildRestoredRequest(systemBlock, history.tail, tools, promptOptions, images.notices)
            if (!current)
              throw LlmError.fromFailure({
                code: AGY_ADAPTER_ERROR.PROMPT_TOO_LARGE,
                message: 'Нельзя восстановить этот тип вложения в текущем запросе ACP. Запрос не отправлен.',
              })
            const messageId = options.messages[history.currentIndex]?.id
            const model = await this.#deps.catalog.resolveModel(options.provider, options.model, options.signal)
            transfer = await HistoryTransfer.open({
              sessionId,
              directory: channel.directory,
              home: channel.home,
              parts: history.parts,
              imageCount: images.blocks.length,
              current,
              contextWindow: model.context?.contextWindow ?? 0,
              extraBytes:
                promptOptions.toolPlan.estimatedAgyBytes +
                (systemViaMeta ? Buffer.byteLength(options.system ?? '') : 0),
              signal: options.signal,
              onTimeout: () => {
                if (turn.promptStarted && !turn.terminated) turn.abort('Не подтверждена передача истории ACP')
              },
              isCurrent: () => {
                if (this.#deps.isDisposed() || link.closed || this.#deps.coordinator.getLive(chatKey) !== live)
                  return false
                assertSameAccount(account, this.#deps.resolveAccount?.())
                return this.#deps.coordinator.isCurrentInput(options.sessionId, messageId)
              },
            })
            promptContent = [{ type: 'text', text: transfer.seed }, ...images.blocks]
            this.#deps.log?.info(
              `antigravity-acp: подготовлено частей истории: ${history.parts.length}, текст: ${history.bytes} байт`,
            )
          }
        } else if (report) logBudget('Восстановление', report)
      }
      assertPromptBudget(promptContent, {
        path: promptPath,
        messages: promptMessages,
        ...(budgetReport ? { report: budgetReport } : {}),
        onOversize: (summary) => {
          this.#deps.log?.warn(`antigravity-acp: 请求超预算拒发（不含正文） ${summary}`)
        },
      })
    } catch (error) {
      transfer?.dispose()
      this.#deps.registry.cleanupActive(lockKey, active)
      releaseTurnLink()
      if (chatKey === undefined) {
        this.#deps.cleanupEphemeralSession(link, sessionId, bridgeOwner, account)
      } else if (!reused) {
        this.#deps.bridge.invalidateScope(bridgeOwner, 'prompt 构造失败')
        void this.#deps.lifecycle.closeSessionQuietly(link, sessionId)
        if (live) {
          if (priorProviderHistory) {
            this.#deps.coordinator.markResetPending(chatKey, { allowFreshRetry: true })
            await this.#deps.coordinator.flushStore()
          } else {
            this.#deps.coordinator.drop(chatKey, false)
          }
        }
      }
      throw error
    }

    let sawFinish = false
    try {
      if (account) assertSameAccount(account, this.#deps.resolveAccount?.())
      if (live) await withAbort(this.#deps.coordinator.markInFlightBeforePrompt(live, options.messages), options.signal)
      if (this.#deps.isDisposed()) {
        turn.abort('adapter 已卸载')
        throw LlmError.fromFailure({ message: 'Адаптер Antigravity ACP выгружен', code: 'AGY_LINK_CLOSED' })
      }

      this.#deps.log?.info(
        `antigravity-acp: 回合开始 model=${options.model} purpose=${options.purpose ?? 'chat'} session=${sessionId} tools=${tools.length}` +
          `${reused ? ' reused=true' : ''}${compactionFork ? ' forkedCompaction=true' : ''}`,
      )

      if (account) assertSameAccount(account, this.#deps.resolveAccount?.())
      const restoring = !!transfer
      turn.startPrompt(promptContent, options.signal, transfer)
      // Управление ресурсом перешло к PromptTurn, который освободит его сразу после последнего эха.
      transfer = undefined
      let compactionDelivered = false
      let outputSeen = false
      for await (const chunk of this.#streamTurnOutcome({
        active,
        live,
        options,
        reused,
        onFailed: () => {
          this.#deps.bridge.invalidateScope(bridgeOwner, '回合失败，清理失效 ACP 会话')
          void this.#deps.lifecycle.closeSessionQuietly(link, sessionId)
        },
      })) {
        if (chunk.type === 'finish') {
          sawFinish = true
          if (
            chunk.reason.kind === 'error' &&
            !restoring &&
            !outputSeen &&
            turn.promptSettled &&
            !turn.hasToolActivity &&
            !options.signal?.aborted &&
            options.purpose === undefined &&
            chatKey &&
            live &&
            account?.id &&
            account.authKind !== 'gateway' &&
            settings.autoSwitchAccountOnQuota !== false &&
            this.#deps.failoverAccountOnQuota &&
            !attempted.has(account.id) &&
            isQuotaExhaustedError(chunk.reason.failure)
          ) {
            attempted.add(account.id)
            assertSameAccount(account, this.#deps.resolveAccount?.())
            const switched = await this.#deps.failoverAccountOnQuota({
              failedAccountId: account.id,
              model: options.model,
              excludeAccountIds: attempted,
              signal: options.signal,
            })
            const selected = this.#deps.resolveAccount?.()
            if (
              switched &&
              !attempted.has(switched.toAccountId) &&
              selected?.id === switched.toAccountId &&
              selected.authKind !== 'gateway' &&
              !options.signal?.aborted
            ) {
              const retained = this.#deps.coordinator.getLive(chatKey) === live
              this.#deps.coordinator.markResetPending(chatKey, {
                live,
                confirmedQuotaRefusal: true,
                allowFreshRetry: true,
              })
              await this.#deps.coordinator.flushStore()
              this.#deps.bridge.invalidateScope(bridgeOwner, 'Смена аккаунта по квоте')
              if (retained) await this.#deps.lifecycle.closeSessionQuietly(link, sessionId)
              return selected
            }
          }
          if (compactionFork && (chunk.reason.kind === 'stop' || chunk.reason.kind === 'max-tokens')) {
            compactionDelivered = true
          }
        } else outputSeen = true
        yield chunk
      }
      if (compactionDelivered && compactionFork) {
        this.#deps.coordinator.markCompactionPendingReset(compactionFork.key)
      }
      return undefined
    } finally {
      transfer?.dispose()
      if (!sawFinish) {
        if (!turn.terminated && !turn.promptSettled) {
          turn.abort('消费者提前关闭流，取消未完成回合')
        }
        if (chatKey !== undefined && active.checkpointDirty) {
          // 消费者在 advance 消费 finish 前提前关闭流：内存 live 游标未推进且不会再被 advance，
          // 立即丢弃内存句柄（保留磁盘 inFlight: true），防止下轮复用旧游标重复发送本轮消息。
          this.#deps.coordinator.drop(chatKey, false)
          if (turn.promptSettled || !turn.promptStarted) {
            void this.#deps.lifecycle.closeSessionQuietly(link, sessionId)
          }
        }
      }
      if (turn.promptSettled || turn.terminated) {
        this.#deps.registry.cleanupActive(lockKey, active)
        if (chatKey === undefined) {
          this.#deps.cleanupEphemeralSession(link, sessionId, bridgeOwner, account)
        }
      }
    }
  }

  async *#runContinuation(
    lockKey: string,
    active: ActiveConversation,
    options: GenerateOptions,
    tail: readonly RequestMessage[],
    midTurnHostMessages: readonly RequestMessage[] = [],
  ): AsyncGenerator<StreamChunk> {
    const { turn, link } = active
    this.#deps.registry.retainLinkStream(link)
    let failed = false
    let sawFinish = false
    // 续轮任意 await（读图/宿主消息构造）前立刻置脏，防止异常 abort + promptSettled 用上一步旧快照清除磁盘 inFlight。
    active.checkpointDirty = true
    try {
      this.#deps.bridge.publishTools(options.tools ?? [], turn.bridgeOwner)
      const imageOpts = this.#deps.imageOptions(options.signal)
      const results: BridgeToolResult[] = []
      for (const message of tail) {
        if (message.role !== 'tool') continue
        const content = await buildToolResultContent(message.content, imageOpts)
        const text = content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
        results.push({ callId: message.toolCallId, text, content, isError: message.isError === true })
      }
      if (midTurnHostMessages.length > 0 && results.length > 0) {
        const extraContent = await buildMidTurnHostContent(midTurnHostMessages, imageOpts)
        if (extraContent.length > 0) {
          const extraText = extraContent
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
          // 优先挂载到最后一个非报错工具回包（如 wait_agent 成功返回），全报错时退回最后一个。
          const targetIdx = results.findLastIndex((item) => !item.isError)
          const target = results[targetIdx >= 0 ? targetIdx : results.length - 1]!
          const mergedContent = [...(target.content ?? [{ type: 'text' as const, text: target.text }]), ...extraContent]
          const mergedText = target.text ? `${target.text}\n\n${extraText}` : extraText
          results[targetIdx >= 0 ? targetIdx : results.length - 1] = {
            ...target,
            text: mergedText,
            content: mergedContent,
          }
          const kinds = midTurnHostMessages.map((m) => `${m.role}:${m.source?.kind ?? 'none'}`).join(',')
          this.#deps.log?.info(
            `antigravity-acp: 工具续轮透传步间宿主消息 count=${midTurnHostMessages.length} [${kinds}] → callId=${target.callId}`,
          )
        }
      }

      const chatKey = reusableSessionKey(options)
      const live = chatKey ? this.#deps.coordinator.getLive(chatKey) : undefined
      if (turn.terminated || turn.promptSettled || !matchesParkedCalls(turn, tail, this.#deps.bridge)) {
        throw LlmError.fromFailure({
          message: 'Соединение ACP закрылось до доставки результата. Повтор остановлен.',
          code: AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
        })
      }
      turn.resume(options.signal)
      await turn.deliverToolResults(results)

      for await (const chunk of this.#streamTurnOutcome({
        active,
        live,
        options,
        reused: true,
        onFailed: () => {
          this.#deps.bridge.invalidateScope(turn.bridgeOwner, '工具续轮失败，清理失效 ACP 会话')
          void this.#deps.lifecycle.closeSessionQuietly(link, turn.sessionId)
        },
      })) {
        if (chunk.type === 'finish') sawFinish = true
        yield chunk
      }
    } catch (error) {
      failed = true
      if (!turn.terminated && !turn.promptSettled) {
        turn.abort('工具续轮失败，终止当前回合')
      }
      throw error
    } finally {
      if (!sawFinish && !failed) {
        if (!turn.terminated && !turn.promptSettled) {
          turn.abort('消费者提前关闭流，取消未完成回合')
        }
        const chatKey = reusableSessionKey(options)
        if (chatKey !== undefined && active.checkpointDirty) {
          this.#deps.coordinator.drop(chatKey, false)
          if (turn.promptSettled) {
            void this.#deps.lifecycle.closeSessionQuietly(link, turn.sessionId)
          }
        }
      }
      if (failed || turn.promptSettled || turn.terminated) {
        this.#deps.registry.cleanupActive(lockKey, active)
      }
      this.#deps.registry.releaseLinkStream(link)
    }
  }

  async *#streamTurnOutcome(input: {
    active: ActiveConversation
    live: LiveSession | undefined
    options: GenerateOptions
    reused: boolean
    onFailed: () => void
  }): AsyncGenerator<StreamChunk> {
    const { active, live, options, reused, onFailed } = input
    const { turn, continuation } = active
    const emitted: ContentBlock[] = []
    for await (const chunk of drainTurn(turn)) {
      if (chunk.type === 'block-end') {
        active.checkpointDirty = true
        continuation.emitted(chunk.block)
        emitted.push(structuredClone(chunk.block))
      }
      if (chunk.type === 'finish' && live) {
        const outcome = classifyTurnOutcome(chunk.reason.kind, turn.promptSettled, {
          reused,
          consecutiveErrors: live.consecutiveErrors,
          retryable: chunk.reason.kind === 'error' && chunk.reason.failure.code === 'RATE_LIMIT',
        })
        if (chunk.reason.kind === 'error' && outcome === 'cancelled') {
          live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1
        }
        const replay =
          active.replayAfterPrompt === true &&
          turn.promptSettled &&
          (chunk.reason.kind === 'stop' || chunk.reason.kind === 'max-tokens') &&
          this.#deps.coordinator.getLive(live.key) === live
        this.#deps.coordinator.advance(live, options, emitted, turn.promptSettled, outcome, {
          replayAfterPrompt: replay,
          allowFreshRetry: chunk.reason.kind === 'error' && turn.promptSettled,
          ...(turn.lastMessageId ? { acpMessageId: turn.lastMessageId } : {}),
        })
        active.checkpointDirty = false
        if (outcome === 'failed') onFailed()
        if (replay) {
          // Доставленный результат уже зафиксирован; следующий ход будет основан на сводке DSH.
          this.#deps.bridge.invalidateScope(turn.bridgeOwner, 'История DSH сжата во время выполнения инструмента')
          await this.#deps.coordinator.flushStore()
          await this.#deps.lifecycle.closeSessionQuietly(active.link, turn.sessionId)
        }
      }
      yield chunk
    }
  }

  #hasSiblingSessionOnLink(link: AgentLink, excludeSessionId: string): boolean {
    return (
      this.#deps.registry.hasOtherActiveTurnsOnLink(link, excludeSessionId) ||
      this.#deps.coordinator.hasOtherLiveSessionsOnLink(link, excludeSessionId)
    )
  }

  #resolveSessionCwd(sessionId: GenerateOptions['sessionId'] | undefined): string {
    const resolved = this.#deps.resolveCwd?.(sessionId)?.trim()
    return resolved && resolved.length > 0 ? resolved : this.#deps.cwd
  }
}

function allowedBrainRootsForAccount(account: LifecycleAccountRef | undefined): readonly string[] {
  if (account?.dir) return [join(appDataDirOf(account.dir), 'brain')]
  if (account?.home) {
    const gdir = geminiDirOf(account.home)
    return [join(gdir, 'antigravity-cli', 'brain'), join(gdir, 'antigravity', 'brain')]
  }
  return []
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
  context?: { reused?: boolean; consecutiveErrors?: number; retryable?: boolean },
): TurnDeliveryOutcome {
  if (kind === 'aborted') return 'cancelled'
  if (kind === 'error') {
    if (!promptSettled) return 'failed'
    // DSH 会原样重试同一步（没有新输入）。`cancelled` 会保留旧会话并推进发送游标，重试就被判成
    // 「没有严格追加的新输入」而 unrecoverable；按 `failed` 丢弃映射，重试走冷重放。
    if (context?.retryable === true) return 'failed'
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
  if (purpose === 'session-title') return Math.min(fallback, 90_000)
  if (purpose === 'compaction') return Math.min(fallback, 600_000)
  return fallback
}

function matchesParkedCalls(turn: PromptTurn, tail: readonly RequestMessage[], bridge: McpToolBridge): boolean {
  if (tail.length === 0) return false
  const parked = turn.parkedCalls.filter((call) => bridge.hasPending(call.callId))
  if (parked.length !== tail.length) return false
  const remaining = new Set(parked.map((call) => call.callId))
  return tail.every((message) => message.role === 'tool' && remaining.delete(message.toolCallId))
}

function matchesCurrentStepParkedCalls(turn: PromptTurn, tail: readonly RequestMessage[]): boolean {
  if (tail.length === 0) return false
  const parked = turn.parkedCalls
  if (parked.length !== tail.length) return false
  const remaining = new Set(parked.map((call) => call.callId))
  if (remaining.size !== parked.length) return false
  return tail.every((message) => message.role === 'tool' && remaining.delete(message.toolCallId))
}
