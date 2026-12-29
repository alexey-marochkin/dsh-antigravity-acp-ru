/**
 * 并发回合与链路引用注册表（供 `AntigravityAcpAdapter` 委派使用）。
 *
 * 收拢原先散落在 `adapter.ts` 里的五张并发状态表：
 * - `turnsBySession`：按 ACP `sessionId` 路由入站 `session/update` 与 `session/request_permission`；
 * - `turnsByKey`：按 DSH 对话 `lockKey` 查找活跃工具续轮；
 * - `locks`：按对话串行排队（支持带 `AbortSignal` 取消排队），不同对话完全并发；
 * - `pendingCancels`：取消后等待 agent 确认停止的宽限追踪与超时强回收；
 * - `streamsByLink`：按 `AgentLink` 精确计数活跃流，判断链路是否空闲或存在并发兄弟回合。
 */

import { withAbort } from '../core/abort.js'
import type { AgentLink } from '../protocol/agent-link.js'
import type { ContinuationState } from './session-reuse.js'
import type { PromptTurn } from './turn-runner.js'

export interface ActiveConversation {
  turn: PromptTurn
  link: AgentLink
  continuation: ContinuationState
  routeModel: string
  /** 当前消费步尚未通过 advance 落盘；防止 settle 用上一步快照清除 inFlight。 */
  checkpointDirty: boolean
  /** После сжатия дождаться последнего ответа на уже отправленный prompt и сменить контекст. */
  replayAfterPrompt?: boolean
  unsubBridge: () => void
}

export interface PendingCancel {
  readonly turn: PromptTurn
  readonly link: AgentLink
  readonly sessionId: string
  readonly promise: Promise<void>
  readonly timer: ReturnType<typeof setTimeout> | undefined
  readonly resolve?: () => void
}

export interface TurnRegistryOptions {
  onLinkIdle?: (link: AgentLink) => void
}

export class TurnRegistry {
  readonly #turnsBySession = new Map<string, ActiveConversation>()
  readonly #turnsByKey = new Map<string, ActiveConversation>()
  readonly #locks = new Map<string, Promise<void>>()
  readonly #pendingCancels = new Map<string, PendingCancel>()
  readonly #streamsByLink = new Map<AgentLink, number>()
  readonly #onLinkIdle: ((link: AgentLink) => void) | undefined

  constructor(options: TurnRegistryOptions = {}) {
    this.#onLinkIdle = options.onLinkIdle
  }

  get hasActiveOrCancelling(): boolean {
    return this.#turnsBySession.size > 0 || this.#pendingCancels.size > 0
  }

  getBySession(sessionId: string): ActiveConversation | undefined {
    return this.#turnsBySession.get(sessionId)
  }

  getByKey(lockKey: string): ActiveConversation | undefined {
    return this.#turnsByKey.get(lockKey)
  }

  activeValues(): IterableIterator<ActiveConversation> {
    return this.#turnsBySession.values()
  }

  registerActive(lockKey: string, active: ActiveConversation): void {
    this.#turnsBySession.set(active.turn.sessionId, active)
    this.#turnsByKey.set(lockKey, active)
  }

  cleanupActive(lockKey: string, active: ActiveConversation): void {
    active.unsubBridge()
    if (this.#turnsBySession.get(active.turn.sessionId) === active) {
      this.#turnsBySession.delete(active.turn.sessionId)
    }
    if (this.#turnsByKey.get(lockKey) === active) {
      this.#turnsByKey.delete(lockKey)
    }
    this.notifyIdleIfUnused(active.link)
  }

  /* ── 链路活跃流计数与空闲判断 ────────────────────────────────────── */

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

  hasOtherActiveTurnsOnLink(link: AgentLink, excludeSessionId: string): boolean {
    for (const [sid, active] of this.#turnsBySession) {
      if (sid !== excludeSessionId && active.link === link) return true
    }
    return false
  }

  retainLinkStream(link: AgentLink): void {
    this.#streamsByLink.set(link, (this.#streamsByLink.get(link) ?? 0) + 1)
  }

  releaseLinkStream(link: AgentLink): void {
    const next = (this.#streamsByLink.get(link) ?? 0) - 1
    if (next <= 0) this.#streamsByLink.delete(link)
    else this.#streamsByLink.set(link, next)
    this.notifyIdleIfUnused(link)
  }

  notifyIdleIfUnused(link: AgentLink): void {
    if (!this.isLinkBusy(link)) this.#onLinkIdle?.(link)
  }

  /* ── 对话串行锁 ──────────────────────────────────────────────────── */

  async acquireConversationLock(key: string, signal?: AbortSignal): Promise<() => void> {
    const previous = this.#locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.#locks.set(key, tail)
    try {
      await withAbort(previous, signal, 'Antigravity ACP 请求在等待同对话锁时被取消')
    } catch (error) {
      release()
      // Отмена ожидающего B не должна пустить C мимо ещё выполняющегося A.
      void tail.then(() => {
        if (this.#locks.get(key) === tail) this.#locks.delete(key)
      })
      throw error
    }
    return () => {
      release()
      if (this.#locks.get(key) === tail) this.#locks.delete(key)
    }
  }

  /* ── 取消宽限追踪 ────────────────────────────────────────────────── */

  getPendingCancel(sessionId: string): PendingCancel | undefined {
    return this.#pendingCancels.get(sessionId)
  }

  trackPendingCancel(input: {
    sessionId: string
    link: AgentLink
    turn: PromptTurn
    graceMs: number
    forceReclaim: () => Promise<void>
  }): void {
    const { sessionId, link, turn, graceMs, forceReclaim } = input

    if (graceMs === 0) {
      const promise = forceReclaim().finally(() => {
        if (this.#pendingCancels.get(sessionId)?.turn === turn) this.#pendingCancels.delete(sessionId)
        this.notifyIdleIfUnused(link)
      })
      this.#pendingCancels.set(sessionId, { turn, link, sessionId, promise, timer: undefined })
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let resolvePending!: () => void
    const promise = new Promise<void>((resolve) => {
      let finished = false
      let reclaiming = false
      const done = () => {
        if (finished) return
        finished = true
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        if (this.#pendingCancels.get(sessionId)?.turn === turn) this.#pendingCancels.delete(sessionId)
        this.notifyIdleIfUnused(link)
        resolve()
      }
      resolvePending = done
      void turn.settled().then(() => {
        // 若宽限超时已开始异步 forceReclaim，必须等待 forceReclaim 完成再唤醒下一轮，
        // 避免 closeSession/recycle 触发 settled() 提前抢跑唤醒等待方。
        if (!reclaiming) done()
      })
      timer = setTimeout(() => {
        timer = undefined
        if (turn.promptSettled) {
          done()
          return
        }
        reclaiming = true
        void forceReclaim().finally(done)
      }, graceMs)
      timer.unref?.()
    })
    this.#pendingCancels.set(sessionId, { turn, link, sessionId, promise, timer, resolve: resolvePending })
  }

  resolvePendingCancel(turn: PromptTurn): void {
    const entry = this.#pendingCancels.get(turn.sessionId)
    if (!entry || entry.turn !== turn) return
    if (entry.timer) clearTimeout(entry.timer)
    this.#pendingCancels.delete(turn.sessionId)
  }

  /* ── 卸载清理 ────────────────────────────────────────────────────── */

  dispose(): void {
    const pendings = [...this.#pendingCancels.values()]
    this.#pendingCancels.clear()
    for (const pending of pendings) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.resolve?.()
    }
    for (const active of [...this.#turnsBySession.values()]) {
      active.turn.abort('adapter 已卸载')
      active.unsubBridge()
    }
    this.#turnsBySession.clear()
    this.#turnsByKey.clear()
    this.#streamsByLink.clear()
  }
}
