/**
 * 单一权威的 ACP 会话协调器：统一内存句柄与持久化映射的复用/恢复决策。
 *
 * 彻底消除旧版 `#findReusableSession` 与 `#resumeSession` 两份平行且微妙分叉的校验逻辑，
 * 所有决策走同一个纯函数 `evaluateRecordContinuity`，结果显式分为四种：
 * - `reuse`：当前内存连接、账号与桥作用域均有效，直接增量发送（模型或思考档位变化时先原位 `session/set_config_option`，免重放）；
 * - `resume`：历史合法，走 `session/resume` 接回原 ACP 会话并同步当前模型/档位（免重放）；
 * - `reset-fresh`：账号切换 / 无工具切有工具 / 前缀压缩 / 异常中断 / 指纹升级 / 上轮失效会话清理后重试，
 *   丢弃旧映射并明确重开新会话（保留历史）；
 * - `unrecoverable`：系统提示变化、历史不合法或映射缺失，直接报 `AGY_SESSION_UNRECOVERABLE`。
 */
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { AgentLink } from '../protocol/agent-link.js'
import {
  hasCompactionCheckpoint,
  incrementalMessages,
  isTurnTriggerUserMessage,
  looksLikeInterruptedTurn,
  outputHash,
  outputMatches,
  prefixHash,
  prefixMatches,
  ROUTE_FINGERPRINT_VERSION,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
  systemMessagesDigest,
  toolsDigest,
} from './session-reuse.js'
import { SESSION_DELETE_REASON as DROP, type SessionDeleteReason } from './session-map-journal.js'
import type { SessionMapEntry, SessionStore } from './session-store.js'
import { ACP_EXECUTOR_JSON_NOTICE } from './turn-runner.js'

// В ru.4 этот сбой ACP мог сохраниться как единственный текст успешного ответа.
const executorJsonNoticeHash = outputHash([{ type: 'text', text: ACP_EXECUTOR_JSON_NOTICE }])

export interface LiveSession {
  key: string
  sessionId: string
  link: AgentLink
  cwd: string
  sentCount: number
  sentHash: string
  outputHash?: string
  route: string
  routeBase?: string
  routeSystem?: string
  routeVersion: number
  accountId?: string
  accountRevision?: number
  usesTools: boolean
  toolsDigest?: string
  systemDigest?: string
  systemViaMeta: boolean
  cancelled?: boolean
  /** 仅内存态：当前 ACP 会话最近一次观测到的 `configOptions`（供复用轮原位切换模型/思考档位）。 */
  configOptions?: readonly SessionConfigOption[]
  /** 仅内存态：该 ACP 会话连续以 error 结束的次数，达到阈值后放弃复用。 */
  consecutiveErrors?: number
}

export type SessionDecision =
  | { kind: 'reuse'; live: LiveSession; needsConfigUpdate: boolean }
  | { kind: 'resume'; entry: SessionMapEntry; needsConfigUpdate: boolean }
  | { kind: 'reset-fresh'; reason: string }
  | { kind: 'unrecoverable'; reason: string }

export type TurnDeliveryOutcome = 'delivered' | 'cancelled' | 'failed'

export interface EvaluatedRecord {
  sessionId: string
  cwd: string
  sentCount: number
  sentHash: string
  outputHash?: string
  route: string
  routeBase?: string
  routeSystem?: string
  routeVersion: number
  accountId?: string
  cancelled?: boolean
  inFlight?: boolean
}

/**
 * 内存与磁盘共用的纯校验函数。
 */
export function evaluateRecordContinuity(
  record: EvaluatedRecord,
  options: GenerateOptions,
  cwd: string,
  currentAccountId?: string,
): { ok: true; needsConfigUpdate: boolean } | { ok: false; kind: 'reset-fresh' | 'unrecoverable'; deleteReason: SessionDeleteReason; reason: string } {
  if (record.inFlight === true) {
    const last = options.messages.findLastIndex(
      (message) => message.role === 'assistant' || message.role === 'tool' || isTurnTriggerUserMessage(message),
    )
    const newRequest = !options.purpose && last >= record.sentCount && options.messages[last]?.role === 'user'
      && prefixMatches(options.messages, record.sentCount, record.sentHash)
    return { ok: false, kind: newRequest ? 'reset-fresh' : 'unrecoverable', deleteReason: DROP.inFlight,
      reason: newRequest ? 'Предыдущий ход прервался; начинаем новый запрос с историей DSH' : 'Результат предыдущего хода неизвестен. Чтобы не повторить инструмент, отправьте новое сообщение.' }
  }
  if (record.outputHash === executorJsonNoticeHash) {
    return { ok: false, kind: 'reset-fresh', deleteReason: DROP.executorNotice, reason: 'Предыдущий ход завершился ошибкой ACP. Создаём сессию заново с историей DSH.' }
  }
  if (record.cwd !== cwd) {
    return { ok: false, kind: 'reset-fresh', deleteReason: DROP.cwdChanged, reason: 'Рабочий каталог сессии изменился; продолжаем в новой сессии (с сохранением истории)' }
  }
  if (record.routeVersion !== ROUTE_FINGERPRINT_VERSION) {
    return { ok: false, kind: 'reset-fresh', deleteReason: DROP.routeVersionChanged, reason: 'Привязка сессии относится к устаревшей версии маршрутизации; запускаем новую сессию' }
  }
  if (currentAccountId !== undefined && record.accountId !== undefined && record.accountId !== currentAccountId) {
    return { ok: false, kind: 'reset-fresh', deleteReason: DROP.accountChanged, reason: 'Текущий аккаунт изменён; продолжаем в новой сессии (с сохранением истории)' }
  }
  let needsConfigUpdate = false
  if (record.route !== routeFingerprint(options)) {
    const sameBase = record.routeBase !== undefined && record.routeBase === routeBaseFingerprint(options)
    const sameSystem = record.routeSystem !== undefined && record.routeSystem === routeSystemFingerprint(options)
    if (!sameBase && !sameSystem) {
      return { ok: false, kind: 'unrecoverable', deleteReason: DROP.routeMismatch, reason: 'Изменились модель, уровень рассуждений или системный промпт' }
    }
    needsConfigUpdate = true
  }
  if (options.messages.length <= record.sentCount) {
    if (hasCompactionCheckpoint(options.messages)) {
      return { ok: false, kind: 'reset-fresh', deleteReason: DROP.compacted, reason: 'Выполнено сжатие контекста; запускаем новую сессию' }
    }
    return { ok: false, kind: 'unrecoverable', deleteReason: DROP.notAppended, reason: 'Нет строго добавленных новых сообщений' }
  }
  if (!prefixMatches(options.messages, record.sentCount, record.sentHash)) {
    return { ok: false, kind: 'reset-fresh', deleteReason: DROP.prefixChanged, reason: 'Префикс истории изменился (например, после сжатия контекста); запускаем новую сессию' }
  }
  const fresh = options.messages.slice(record.sentCount)
  if (record.cancelled !== true && !outputMatches(fresh, record.outputHash)) {
    if (looksLikeInterruptedTurn(fresh, record.outputHash)) {
      return { ok: false, kind: 'reset-fresh', deleteReason: DROP.interrupted, reason: `Предыдущий ход, вероятно, оборвался (привязка остановилась на sent=${record.sentCount}); запускаем новую сессию` }
    }
    return { ok: false, kind: 'unrecoverable', deleteReason: DROP.outputChanged, reason: 'Ответ предыдущего хода изменился или относится к другой сессии' }
  }
  if (record.cancelled !== true && fresh.some((message) => message.role === 'tool')) {
    return { ok: false, kind: 'unrecoverable', deleteReason: DROP.unmatchedTool, reason: 'Новые сообщения содержат несопоставленный результат инструмента' }
  }
  if (incrementalMessages(options.messages, record.sentCount, { skipToolResults: record.cancelled === true }).length === 0) {
    return { ok: false, kind: 'unrecoverable', deleteReason: DROP.noDelta, reason: 'Нет новых сообщений для отправки' }
  }
  return { ok: true, needsConfigUpdate }
}

export class SessionCoordinator {
  readonly #live = new Map<string, LiveSession>()
  /** 记录刚因首轮上游错误或连续失败主动清理掉失效 ACP 会话的键，允许下一次明确以全新会话重试。 */
  readonly #recoverableFreshResets = new Set<string>()
  readonly #cwd: string
  #store: SessionStore | undefined

  constructor(cwd: string, store?: SessionStore) {
    this.#cwd = cwd
    this.#store = store
  }

  setStore(store: SessionStore | undefined): void {
    this.#store = store
  }

  getLive(key: string): LiveSession | undefined {
    return this.#live.get(key)
  }

  peekLiveRouteSystem(key: string): string | undefined {
    return this.#live.get(key)?.routeSystem
  }

  async peekRouteSystem(key: string): Promise<string | undefined> {
    const live = this.#live.get(key)
    if (live?.routeSystem !== undefined) return live.routeSystem
    const entry = await this.#store?.get(key)
    return entry?.routeSystem
  }

  findBySessionId(sessionId: string): LiveSession | undefined {
    for (const item of this.#live.values()) {
      if (item.sessionId === sessionId) return item
    }
    return undefined
  }

  /**
   * 决定本轮聊天对指定 `key` 应走哪条路径。
   */
  async decide(input: {
    key: string
    options: GenerateOptions
    hasPriorHistory: boolean
    isSeededSession?: boolean
    /** 最近一条 assistant 回复明确来自其它 provider（见 `lastAssistantFromOtherProvider`）。 */
    lastAssistantForeign?: boolean
    resumeEnabled: boolean
    hasValidBridgeScope: (key: string) => boolean
    currentAccountId?: string
    currentAccountRevision?: number
    log?: { info(msg: string): void }
  }): Promise<SessionDecision> {
    const {
      key,
      options,
      hasPriorHistory,
      isSeededSession = false,
      lastAssistantForeign = false,
      resumeEnabled,
      hasValidBridgeScope,
      currentAccountId,
      currentAccountRevision,
      log,
    } = input
    const live = this.#live.get(key)

    // 1. 优先检查内存句柄
    if (live) {
      // 当前账号重新登录（同 accountId 但 revision 递增）：清掉旧句柄并新建会话以启用新凭据。
      if (
        currentAccountId !== undefined
        && live.accountId === currentAccountId
        && currentAccountRevision !== undefined
        && live.accountRevision !== undefined
        && live.accountRevision !== currentAccountRevision
      ) {
        this.drop(key, DROP.accountRelogin)
        return { kind: 'reset-fresh', reason: 'Выполнен повторный вход в текущий аккаунт; продолжаем в новой сессии (с сохранением истории)' }
      }
      const check = evaluateRecordContinuity(live, options, this.#cwd, currentAccountId)
      if (!check.ok) {
        this.drop(key, check.deleteReason)
        return { kind: check.kind, reason: check.reason }
      }
      // Если сессия открыта без MCP-моста, его первое подключение требует новой ACP-сессии.
      const needsTools = (options.tools?.length ?? 0) > 0
      if (!live.usesTools && needsTools) {
        this.drop(key, DROP.toolsEnabled)
        return { kind: 'reset-fresh', reason: 'В текущей сессии впервые включены инструменты; нужна новая сессия ACP для подключения MCP-моста' }
      }
      const linkAlive = !live.link.closed
      const bridgeValid = !live.usesTools || hasValidBridgeScope(key)
      if (linkAlive && bridgeValid) {
        const currentTools = toolsDigest(options.tools)
        if (live.toolsDigest !== undefined && live.toolsDigest !== currentTools) {
          log?.info(
            `antigravity-acp: каталог инструментов изменился (${live.toolsDigest.slice(0, 8)} → ${currentTools.slice(0, 8)}); `
            + 'в этом ходе используется прежняя сессия ACP, новые инструменты станут доступны со следующей новой сессии',
          )
        }
        const currentSystem = systemMessagesDigest(options.messages)
        if (live.systemDigest !== undefined && live.systemDigest !== currentSystem) {
          live.systemDigest = currentSystem
          log?.info(
            'antigravity-acp: системные сообщения обновились; в этом ходе используется прежняя сессия ACP, '
            + 'новые системные инструкции вступят в силу со следующей новой сессии',
          )
        }
        return { kind: 'reuse', live, needsConfigUpdate: check.needsConfigUpdate }
      }
      // Соединение разорвано или область моста устарела: очищаем память, но оставляем запись на диске для resume.
      this.#live.delete(key)
    }

    // Даже у первого запроса без assistant-истории могла оборваться доставка.
    const entry = await this.#store?.get(key)
    if (entry?.inFlight) {
      const check = evaluateRecordContinuity(entry, options, this.#cwd, currentAccountId)
      if (!check.ok) return { kind: check.kind, reason: check.reason }
    }

    // 2. Новый диалог без истории сразу открывает новую сессию
    if (!hasPriorHistory) {
      this.#recoverableFreshResets.delete(key)
      return { kind: 'reset-fresh', reason: 'Первый запрос в новом чате' }
    }

    // 2.5 Предыдущая нерабочая сессия очищена — разрешаем чистый перезапуск.
    if (this.#recoverableFreshResets.delete(key)) {
      return { kind: 'reset-fresh', reason: 'Нерабочая сессия ACP предыдущего хода очищена; повтор в новой сессии' }
    }

    // 3. Есть история: пытаемся восстановить по записи на диске
    if (!resumeEnabled) {
      if (isSeededSession && !entry) {
        return { kind: 'reset-fresh', reason: 'Первое подключение разветвлённой сессии к ACP; запускаем новую сессию (с сохранением истории)' }
      }
      this.#store?.delete(key, DROP.resumeDisabled)
      return { kind: 'unrecoverable', reason: 'Опция resumeSessions отключена' }
    }
    if (!entry) {
      if (isSeededSession) {
        return { kind: 'reset-fresh', reason: 'Первое подключение разветвлённой сессии к ACP; запускаем новую сессию (с сохранением истории)' }
      }
      if (lastAssistantForeign) {
        return { kind: 'reset-fresh', reason: 'Переключение с другого провайдера без привязки сессии; продолжаем в новой сессии (с сохранением истории)' }
      }
      // После потери привязки начинаем новый ACP-диалог только для нового запроса/триггера хода.
      // Голый результат инструмента не должен повторно запускать незавершённый ход.
      const lastTurn = [...options.messages].reverse().find(
        (message) => message.role === 'assistant' || message.role === 'tool' || isTurnTriggerUserMessage(message),
      )
      if (!options.purpose && lastTurn?.role === 'user') {
        return { kind: 'reset-fresh', reason: 'Привязка ACP отсутствует; продолжаем новый запрос с историей DSH' }
      }
      return { kind: 'unrecoverable', reason: 'Нет привязки ACP для служебного продолжения; отправьте новое сообщение в этот чат' }
    }
    const check = evaluateRecordContinuity(entry, options, this.#cwd, currentAccountId)
    if (!check.ok) {
      this.#store?.delete(key, check.deleteReason)
      return { kind: check.kind, reason: check.reason }
    }
    return { kind: 'resume', entry, needsConfigUpdate: check.needsConfigUpdate }
  }

  registerNew(input: {
    key: string
    sessionId: string
    link: AgentLink
    options: GenerateOptions
    systemViaMeta: boolean
    configOptions?: readonly SessionConfigOption[]
    accountId?: string
    accountRevision?: number
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    const live: LiveSession = {
      key: input.key,
      sessionId: input.sessionId,
      link: input.link,
      cwd: this.#cwd,
      sentCount: input.options.messages.length,
      sentHash: prefixHash(input.options.messages),
      route: routeFingerprint(input.options),
      routeBase: routeBaseFingerprint(input.options),
      routeSystem: routeSystemFingerprint(input.options),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      usesTools: (input.options.tools?.length ?? 0) > 0,
      toolsDigest: toolsDigest(input.options.tools),
      systemDigest: systemMessagesDigest(input.options.messages),
      systemViaMeta: input.systemViaMeta,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  registerResumed(input: {
    key: string
    entry: SessionMapEntry
    link: AgentLink
    usesTools: boolean
    /** 恢复时已完成原位模型/档位同步的新路由指纹（优先覆盖旧映射）。 */
    route?: string
    /** 恢复时已完成原位模型同步的新 routeBase（优先覆盖旧映射，旧映射缺省时顺便补齐）。 */
    routeBase?: string
    /** 旧映射没有 `routeSystem` 时用它补上（调用方按当前请求算）。 */
    routeSystem?: string
    configOptions?: readonly SessionConfigOption[]
    systemDigest?: string
    accountId?: string
    accountRevision?: number
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    const resolvedAccountId = input.entry.accountId ?? input.accountId
    const resolvedRoute = input.route ?? input.entry.route
    const resolvedRouteBase = input.routeBase ?? input.entry.routeBase
    const resolvedRouteSystem = input.routeSystem ?? input.entry.routeSystem
    const live: LiveSession = {
      key: input.key,
      sessionId: input.entry.sessionId,
      link: input.link,
      cwd: input.entry.cwd,
      sentCount: input.entry.sentCount,
      sentHash: input.entry.sentHash,
      outputHash: input.entry.outputHash,
      route: resolvedRoute,
      // 旧映射没有 routeBase/routeSystem 时由调用方按当前请求补齐；两处都没有则留空，
      // 判定退回「不可恢复」的保守语义。
      ...(resolvedRouteBase === undefined ? {} : { routeBase: resolvedRouteBase }),
      ...(resolvedRouteSystem === undefined ? {} : { routeSystem: resolvedRouteSystem }),
      routeVersion: input.entry.routeVersion,
      ...(resolvedAccountId === undefined ? {} : { accountId: resolvedAccountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      usesTools: input.usesTools,
      ...(input.systemDigest === undefined ? {} : { systemDigest: input.systemDigest }),
      systemViaMeta: true,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
      ...(input.entry.cancelled === true ? { cancelled: true } : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  /** 原位 `session/set_config_option` 切换模型或思考档位成功后，同步内存句柄的路由指纹与配置快照。 */
  updateLiveRoute(
    live: LiveSession,
    options: GenerateOptions,
    configOptions?: readonly SessionConfigOption[],
  ): void {
    live.route = routeFingerprint(options)
    live.routeBase = routeBaseFingerprint(options)
    live.routeSystem = routeSystemFingerprint(options)
    if (configOptions !== undefined) live.configOptions = configOptions
  }

  /**
   * 在 prompt 发出前将磁盘映射标记为 `inFlight: true` 并刷盘。
   *
   * 相比直接删条目：既保证进程崩溃/重启或取消宽限超时后绝不复用在途脏会话，
   * 又保留「该会话确实存在过且是在途中断」的证据，下一轮可安全 `reset-fresh` 而不是误报无映射。
   */
  async markInFlightBeforePrompt(live: LiveSession, messages?: GenerateOptions['messages']): Promise<void> {
    if (!this.#store) return
    await this.#store.setCritical(live.key, {
      sessionId: live.sessionId,
      cwd: live.cwd,
      sentCount: messages?.length ?? live.sentCount,
      sentHash: messages ? prefixHash(messages) : live.sentHash,
      outputHash: live.outputHash ?? outputHash([]),
      route: live.route,
      ...(live.routeBase === undefined ? {} : { routeBase: live.routeBase }),
      ...(live.routeSystem === undefined ? {} : { routeSystem: live.routeSystem }),
      routeVersion: live.routeVersion,
      ...(live.accountId === undefined ? {} : { accountId: live.accountId }),
      updatedAt: Date.now(),
      ...(live.cancelled === true ? { cancelled: true } : {}),
      inFlight: true,
    })
  }

  /** 回合完成、取消或干净失败后推进已发送游标并落盘；异常/不可复用失败时丢弃映射。 */
  advance(
    live: LiveSession,
    options: GenerateOptions,
    emitted: readonly ContentBlock[],
    promptSettled: boolean,
    outcome: TurnDeliveryOutcome,
    advanceOptions?: { allowFreshRetry?: boolean },
  ): void {
    if (this.#live.get(live.key) !== live) return
    if (outcome === 'failed') {
      const reason = !promptSettled ? DROP.unsettledError : (live.consecutiveErrors ?? 0) > 0 ? DROP.repeatedError : DROP.firstError
      this.drop(live.key, reason, { allowFreshRetry: advanceOptions?.allowFreshRetry })
      return
    }
    live.sentCount = options.messages.length
    live.sentHash = prefixHash(options.messages)
    live.outputHash = outputHash(emitted)
    live.systemDigest = systemMessagesDigest(options.messages)
    if (outcome === 'cancelled') {
      live.cancelled = true
    } else if (promptSettled) {
      delete live.cancelled
      delete live.consecutiveErrors
      this.#recoverableFreshResets.delete(live.key)
    }
    if (promptSettled) this.persist(live)
  }

  markCancelled(sessionId: string, promptSettled: boolean): void {
    const live = this.findBySessionId(sessionId)
    if (!live) return
    live.cancelled = true
    if (promptSettled) this.persist(live)
  }

  persist(live: LiveSession): void {
    if (!this.#store) return
    const hash = live.outputHash ?? (live.cancelled === true ? outputHash([]) : undefined)
    if (hash === undefined) return
    this.#store.set(live.key, {
      sessionId: live.sessionId,
      cwd: live.cwd,
      sentCount: live.sentCount,
      sentHash: live.sentHash,
      outputHash: hash,
      route: live.route,
      ...(live.routeBase === undefined ? {} : { routeBase: live.routeBase }),
      ...(live.routeSystem === undefined ? {} : { routeSystem: live.routeSystem }),
      routeVersion: live.routeVersion,
      ...(live.accountId === undefined ? {} : { accountId: live.accountId }),
      updatedAt: Date.now(),
      ...(live.cancelled === true ? { cancelled: true } : {}),
    })
  }

  /** Убирает сессию из памяти; запись на диске удаляет только при указанной причине. */
  drop(key: string, reason: SessionDeleteReason | false, options?: { allowFreshRetry?: boolean }): LiveSession | undefined {
    const live = this.#live.get(key)
    this.#live.delete(key)
    if (reason) this.#store?.delete(key, reason)
    if (options?.allowFreshRetry === true) this.#recoverableFreshResets.add(key)
    else this.#recoverableFreshResets.delete(key)
    return live
  }

  /** 链路异常断连：清掉该链接上的所有内存句柄，但保留磁盘映射以便后续 resume。 */
  evictForLink(link: AgentLink): LiveSession[] {
    const evicted: LiveSession[] = []
    for (const [key, live] of this.#live) {
      if (live.link === link) {
        this.#live.delete(key)
        evicted.push(live)
      }
    }
    return evicted
  }

  clearMemory(): LiveSession[] {
    const all = [...this.#live.values()]
    this.#live.clear()
    this.#recoverableFreshResets.clear()
    return all
  }
}
