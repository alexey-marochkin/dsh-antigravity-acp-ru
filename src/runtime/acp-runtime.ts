/**
 * 方案 A：按 `(accountId, revision)` 维度的共享 ACP 进程管理器。
 *
 * 核心保障：
 * - 同一账号下所有并发对话共享一条长生命周期官方 ACP 进程；
 * - 并发首轮启动通过按 `(accountId, revision)` 键控的 `#inflight` 去重，绝不双 spawn / 双弹授权；
 * - 并发等待者各自独立取消（引用计数）：单个调用方 abort 不会误杀其他正在等待同一启动的对话；
 * - 切换账号或重新登录后：若旧链路上仍有在途对话，将其转入 `#retired` 优雅排空（不中断在途回合），
 *   旧链路空闲后自动回收；同时为新账号立即冷启动独立进程；
 * - 负责 Windows Low 完整性诊断、凭据自动导入、进程异常回收与卸载清理闭环。
 */
import { lstatSync } from 'node:fs'
import { dirname } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import {
  hasVerifiedIsolatedSignIn,
  isolationArgsForAccount,
  resolveEffectiveAccountDir,
} from '../accounts/isolation.js'
import { isContainedDir } from '../accounts/store.js'
import type { ResolvedAccount } from '../accounts/types.js'
import { AGY_ABORTED_CODE, withAbort } from '../core/abort.js'
import type { AgentLinkHandlers } from '../protocol/agent-link.js'
import {
  AGY_CLIENT_CAPABILITIES,
  AGY_CLIENT_INFO,
  AGY_LINK_ERROR,
  AgentLink,
  agentStreamFromSubprocess,
  launchAcpAgent,
} from '../protocol/agent-link.js'
import type { AntigravityHostConfig } from '../settings.js'
import type { RuntimeDirectory } from './binary.js'
import {
  AGY_BINARY_ERROR,
  createRuntimeDirectory,
  ensureAgentBinary,
  releaseRuntimeDirectory,
  resolveAgentArgs,
} from './binary.js'
import { ensureManagedCustomAgent } from './custom-agent.js'
import { describeLowIntegrity, isLowIntegrityTarget, runIcacls } from './integrity.js'
import {
  ensureIsolatedCliSettings,
  readCliDirOverrides,
  resolveManagedCliSettingsPaths,
} from './isolated-cli-settings.js'
import { ProxyConfigError, resolveProxy } from './proxy.js'
import { redactSensitiveText } from './redact.js'

export { AGY_CLIENT_CAPABILITIES }

export interface AcpRuntimeLog {
  info(message: string): void
  warn?(message: string, error?: unknown): void
}

export interface AcpRuntimeManagerOptions {
  subprocess: SubprocessRuntime
  readConfig: () => AntigravityHostConfig
  resolveAccount: () => ResolvedAccount | undefined
  /** 插件缓存根目录（用于存放托管最小 CustomAgent 配置，绝不写入用户工作区）。 */
  cacheDir?: string
  /** 仅测试或显式关闭托管 CustomAgent 时设为 true。 */
  disableManagedAgent?: boolean
  /** 仅测试或显式关闭 CLI 设置隔离（`--cli_dir_name`）时设为 true。 */
  disableIsolatedCliSettings?: boolean
  /** 判断指定链路是否仍有在途对话；切换账号时用于保护旧链路优雅排空。 */
  isLinkBusy?: (link: AgentLink) => boolean
  log?: AcpRuntimeLog
  /** 仅测试覆写：检查 Windows Low 完整性。 */
  checkLowIntegrity?: (executable: string) => Promise<boolean>
}

interface ManagedRuntime {
  readonly link: AgentLink
  readonly handle: SubprocessHandle
  readonly directory: RuntimeDirectory
  readonly accountId: string
  readonly accountRevision: number
  readonly proxyKey: string
  readonly nativeImageGen: boolean
}

interface InflightLaunch {
  readonly accountId: string
  readonly accountRevision: number
  readonly proxyKey: string
  readonly nativeImageGen: boolean
  readonly abort: AbortController
  readonly promise: Promise<ManagedRuntime>
  waiters: number
  settled: boolean
  handedOff: boolean
}

/**
 * 一次性冷启动资源事务守卫：按确定性逆序管理 `abortListener` / `link` / `handle` / `directory`。
 *
 * - `commit()` 提交并解除启动取消监听，交出常驻进程所有权；
 * - 任何未提交的失败/取消/卸载路径都通过 `rollback()` 幂等清理已分配资源。
 */
class LaunchTransaction {
  directory: RuntimeDirectory | undefined
  handle: SubprocessHandle | undefined
  link: AgentLink | undefined
  #abortSignal: AbortSignal | undefined
  #abortListener: (() => void) | undefined
  #committed = false
  #rolledBack = false

  bindAbort(signal: AbortSignal, listener: () => void): void {
    this.unbindAbort()
    this.#abortSignal = signal
    this.#abortListener = listener
    signal.addEventListener('abort', listener, { once: true })
  }

  unbindAbort(): void {
    if (this.#abortSignal && this.#abortListener) {
      this.#abortSignal.removeEventListener('abort', this.#abortListener)
    }
    this.#abortSignal = undefined
    this.#abortListener = undefined
  }

  commit(): { readonly directory: RuntimeDirectory; readonly handle: SubprocessHandle; readonly link: AgentLink } {
    if (!this.directory || !this.handle || !this.link) {
      throw new Error('LaunchTransaction committed before all resources were acquired')
    }
    this.unbindAbort()
    this.#committed = true
    return { directory: this.directory, handle: this.handle, link: this.link }
  }

  async rollback(log?: AcpRuntimeLog): Promise<void> {
    if (this.#committed || this.#rolledBack) return
    this.#rolledBack = true
    this.unbindAbort()
    const handle = this.handle
    const link = this.link
    const directory = this.directory
    handle?.terminate()
    await link?.close().catch(() => undefined)
    if (directory) {
      const exited = !handle || (await handle.waitForExit(AbortSignal.timeout(5_000)).catch(() => false))
      if (exited) {
        await releaseRuntimeDirectory(directory).catch(() => undefined)
      } else {
        log?.warn?.('antigravity-acp: 冷启动回滚时子进程未在 5s 内退出，保留临时运行目录以避免句柄冲突')
      }
    }
  }
}

export class AcpRuntimeManager implements AsyncDisposable {
  #current: ManagedRuntime | undefined
  readonly #retired = new Map<AgentLink, ManagedRuntime>()
  readonly #recycling = new Map<AgentLink, { readonly accountId: string; readonly promise: Promise<void> }>()
  readonly #inflights = new Set<InflightLaunch>()
  #disposed = false
  #disposePromise: Promise<void> | undefined
  readonly #options: AcpRuntimeManagerOptions

  constructor(options: AcpRuntimeManagerOptions) {
    this.#options = options
  }

  get retiredCount(): number {
    return this.#retired.size
  }

  /** 获取当前账号对应的可用 `AgentLink`（按需冷启动，同账号并发调用汇聚到同一次启动）。 */
  async getLink(handlers: AgentLinkHandlers, signal?: AbortSignal): Promise<AgentLink> {
    if (this.#disposed)
      throw LlmError.fromFailure({ message: 'Плагин Antigravity ACP выгружен', code: AGY_LINK_ERROR.LINK_CLOSED })
    signal?.throwIfAborted()

    // 账号同步由 adapter 在会话决策前完成。此处再次同步会让已捕获的 revision 与新链路错位。
    const account = this.#options.resolveAccount()
    if (!account?.dir) {
      throw LlmError.fromFailure({
        message: 'Войдите в аккаунт в разделе «Настройки → Antigravity ACP → Аккаунты».',
        code: AGY_LINK_ERROR.LAUNCH_FAILED,
      })
    }
    const proxyKey = this.#currentProxyKey()
    const nativeImageGen = this.#currentNativeImageGen()

    // 1. 当前链路与账号、代理及托管工具配置均一致且存活：直接复用并补齐调用方回调。
    if (
      this.#current &&
      !this.#current.link.closed &&
      this.#current.accountId === account.id &&
      this.#current.accountRevision === account.revision &&
      this.#current.proxyKey === proxyKey &&
      this.#current.nativeImageGen === nativeImageGen
    ) {
      this.#current.link.setHandlers(handlers)
      return this.#current.link
    }

    // 2. 已有同一 `(accountId, revision, proxyKey, nativeImageGen)` 的在途启动：共享等待，单方取消不误伤他人。
    const existingInflight = this.#findInflight(account.id, account.revision, proxyKey, nativeImageGen)
    if (existingInflight) {
      const managed = await this.#awaitInflight(existingInflight, signal)
      if (this.#disposed) {
        await this.#recycleManaged(managed).catch(() => undefined)
        throw LlmError.fromFailure({ message: 'Плагин Antigravity ACP выгружен', code: AGY_LINK_ERROR.LINK_CLOSED })
      }
      managed.link.setHandlers(handlers)
      return managed.link
    }

    // 3. 若已有旧链路（已断连、属于旧账号或运行配置已变更）：先移入 retired（空闲立即回收，在途则等排空）。
    if (this.#current) {
      this.#retireCurrent()
    }

    // 4. 同步登记新的 `#inflights` 条目（在任何 await 之前完成，杜绝并发双 spawn 与切账号脱离管控）。
    const abort = new AbortController()
    const inflight: InflightLaunch = {
      accountId: account.id,
      accountRevision: account.revision,
      proxyKey,
      nativeImageGen,
      abort,
      waiters: 0,
      settled: false,
      handedOff: false,
      promise: Promise.resolve(undefined as unknown as ManagedRuntime),
    }
    const promise = this.#launch(handlers, account, proxyKey, nativeImageGen, abort.signal).then(
      async (managed) => {
        inflight.settled = true
        if (this.#disposed || abort.signal.aborted) {
          await this.#recycleManaged(managed).catch(() => undefined)
          if (this.#disposed) {
            throw LlmError.fromFailure({ message: 'Плагин Antigravity ACP выгружен', code: AGY_LINK_ERROR.LINK_CLOSED })
          }
          throw new LlmError('启动共享 Antigravity ACP 进程时被取消', AGY_ABORTED_CODE)
        }
        const latest = this.#options.resolveAccount()
        const latestProxyKey = this.#currentProxyKey()
        const latestNativeImageGen = this.#currentNativeImageGen()
        if (this.#disposed) {
          await this.#recycleManaged(managed).catch(() => undefined)
          throw LlmError.fromFailure({ message: 'Плагин Antigravity ACP выгружен', code: AGY_LINK_ERROR.LINK_CLOSED })
        }
        if (
          latest &&
          latest.id === managed.accountId &&
          latest.revision === managed.accountRevision &&
          latestProxyKey === managed.proxyKey &&
          latestNativeImageGen === managed.nativeImageGen
        ) {
          if (this.#current && this.#current !== managed) this.#retireCurrent()
          this.#current = managed
        } else {
          // 启动期间账号或运行配置又切换了：先登记为 retired，让本次调用方用完后自然排空回收。
          this.#retired.set(managed.link, managed)
          if (inflight.waiters === 0) void this.drainRetired()
        }
        return managed
      },
      (error) => {
        inflight.settled = true
        throw error
      },
    )
    ;(inflight as { promise: Promise<ManagedRuntime> }).promise = promise
    this.#inflights.add(inflight)
    // 避免所有等待者提前取消后底层 promise 变成 unhandledRejection，并在结算后从集合移除。
    promise
      .finally(() => {
        inflight.settled = true
        this.#inflights.delete(inflight)
      })
      .catch(() => undefined)

    const managed = await this.#awaitInflight(inflight, signal)
    if (this.#disposed) {
      await this.#recycleManaged(managed).catch(() => undefined)
      throw LlmError.fromFailure({ message: 'Плагин Antigravity ACP выгружен', code: AGY_LINK_ERROR.LINK_CLOSED })
    }
    return managed.link
  }

  /** 账号变更或重新登录后调用：立即将旧账号链路转入排空队列，空闲即回收。 */
  async retireIfAccountChanged(): Promise<void> {
    if (!this.#current) return
    const account = this.#options.resolveAccount()
    if (!account || this.#current.accountId !== account.id || this.#current.accountRevision !== account.revision) {
      this.#retireCurrent(false)
      await this.drainRetired()
    }
  }

  /**
   * 替换或删除隔离账号目录前调用（Windows 句柄释放，P1 #12）：
   * 退位属于 `accountId` 的当前/在途启动进程，并真正等待全部空闲及正在回收中的该账号进程退出。
   */
  async retireForAccount(accountId: string): Promise<void> {
    for (;;) {
      const inflights = [...this.#inflights].filter((entry) => entry.accountId === accountId)
      for (const entry of inflights) {
        if (!entry.settled) {
          entry.abort.abort(new Error('目标账号正在重登或删除，中止旧账号启动'))
        }
      }
      if (this.#current?.accountId === accountId) {
        this.#retireCurrent(false)
      }
      if (inflights.length > 0) {
        await Promise.allSettled(inflights.map((entry) => entry.promise))
        if (this.#current?.accountId === accountId) {
          this.#retireCurrent(false)
        }
      }
      await this.drainRetired()
      const inFlightRecycles = [...this.#recycling.values()]
        .filter((item) => item.accountId === accountId)
        .map((item) => item.promise)
      if (inFlightRecycles.length > 0) {
        await Promise.allSettled(inFlightRecycles)
      }

      const hasMoreInflights = [...this.#inflights].some((entry) => entry.accountId === accountId)
      const hasCurrent = this.#current?.accountId === accountId
      const hasMoreRecycles = [...this.#recycling.values()].some((item) => item.accountId === accountId)
      const hasDrainableRetired = [...this.#retired.values()].some(
        (managed) =>
          managed.accountId === accountId && (managed.link.closed || !this.#options.isLinkBusy?.(managed.link)),
      )
      if (!hasMoreInflights && !hasCurrent && !hasMoreRecycles && !hasDrainableRetired) {
        return
      }
    }
  }

  /** 热修改 `proxyUrl` 或托管工具开关后调用：将旧配置的共享进程优雅排空，新回合按新配置冷启动。 */
  async retireIfRuntimeConfigChanged(): Promise<void> {
    if (!this.#current) return
    const proxyKey = this.#currentProxyKey()
    const nativeImageGen = this.#currentNativeImageGen()
    if (this.#current.proxyKey !== proxyKey || this.#current.nativeImageGen !== nativeImageGen) {
      this.#retireCurrent(false)
      await this.drainRetired()
    }
  }

  /**
   * 优雅退位指定链路（如检测到常驻 ACP 进程模型目录残缺时）：
   * - 仅当 `link` 仍是当前活跃链路时将其移入 `#retired`，不中断同一进程上其它在途并发对话；
   * - 对同一污染链路的并发调用天然幂等，后续 `getLink()` 共享单飞冷启新进程；
   * - 空闲时立即经 `drainRetired()` 回收，繁忙时待其它回合结束由 `onLinkIdle` 回收。
   */
  async retireLink(link: AgentLink): Promise<boolean> {
    if (this.#current?.link !== link) return false
    this.#retireCurrent(false)
    await this.drainRetired()
    return true
  }

  /** 排空已退位且不再繁忙的旧账号链路（在回合结束或切账号时触发）。 */
  async drainRetired(): Promise<void> {
    const targets: ManagedRuntime[] = []
    for (const [link, managed] of this.#retired) {
      if (link.closed || !this.#options.isLinkBusy?.(link)) {
        this.#retired.delete(link)
        targets.push(managed)
      }
    }
    if (targets.length === 0) return
    await Promise.allSettled(targets.map((managed) => this.#recycleManaged(managed)))
  }

  /** 回收指定链路及其受管进程；旧链接调用不能误伤后来者。 */
  async recycle(link: AgentLink): Promise<void> {
    let managed: ManagedRuntime | undefined
    if (this.#current?.link === link) {
      managed = this.#current
      this.#current = undefined
    } else if (this.#retired.has(link)) {
      managed = this.#retired.get(link)
      this.#retired.delete(link)
    }
    if (managed) {
      await this.#recycleManaged(managed)
    } else {
      await link.close().catch(() => undefined)
    }
  }

  /** 插件卸载清理闭环：先切断链路/进程，再等待全部在途启动收尾，最后释放全部临时目录。 */
  async dispose(): Promise<void> {
    this.#disposed = true
    if (this.#disposePromise) {
      await this.#disposePromise
      if (this.#inflights.size === 0 && !this.#current && this.#retired.size === 0 && this.#recycling.size === 0) {
        return
      }
    }
    const run = this.#drainAllForDispose().finally(() => {
      if (this.#disposePromise === run) this.#disposePromise = undefined
    })
    this.#disposePromise = run
    await run
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose()
  }

  async #drainAllForDispose(): Promise<void> {
    for (;;) {
      const inflights = [...this.#inflights]
      this.#inflights.clear()
      for (const inflight of inflights) {
        inflight.abort.abort(new Error('插件已卸载'))
      }

      const toRecycle: ManagedRuntime[] = []
      if (this.#current) {
        toRecycle.push(this.#current)
        this.#current = undefined
      }
      for (const managed of this.#retired.values()) toRecycle.push(managed)
      this.#retired.clear()

      const pending: Array<Promise<unknown>> = [
        ...toRecycle.map((managed) => this.#recycleManaged(managed)),
        ...[...this.#recycling.values()].map((item) => item.promise),
        ...inflights.map((inflight) =>
          inflight.promise.then(
            (managed) => this.#recycleManaged(managed),
            () => undefined,
          ),
        ),
      ]

      if (pending.length > 0) {
        await Promise.allSettled(pending)
      }
      if (this.#inflights.size === 0 && !this.#current && this.#retired.size === 0 && this.#recycling.size === 0) {
        return
      }
    }
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  #findInflight(
    accountId: string,
    accountRevision: number,
    proxyKey: string,
    nativeImageGen: boolean,
  ): InflightLaunch | undefined {
    for (const entry of this.#inflights) {
      if (
        !entry.settled &&
        !entry.abort.signal.aborted &&
        entry.accountId === accountId &&
        entry.accountRevision === accountRevision &&
        entry.proxyKey === proxyKey &&
        entry.nativeImageGen === nativeImageGen
      ) {
        return entry
      }
    }
    return undefined
  }

  #retireCurrent(autoDrain = true): void {
    const prev = this.#current
    if (!prev) return
    this.#current = undefined
    this.#retired.set(prev.link, prev)
    if (autoDrain && (prev.link.closed || !this.#options.isLinkBusy?.(prev.link))) {
      void this.drainRetired()
    }
  }

  async #awaitInflight(inflight: InflightLaunch, signal?: AbortSignal): Promise<ManagedRuntime> {
    signal?.throwIfAborted()
    inflight.waiters += 1
    try {
      const managed = await withAbort(inflight.promise, signal, '等待共享 Antigravity ACP 进程启动时被取消')
      inflight.handedOff = true
      return managed
    } finally {
      inflight.waiters -= 1
      // 仅当尚未结算且所有等待者都取消时才中止底层启动，绝不因单方取消或已上线后的晚到取消误杀共享进程。
      if (!inflight.settled && inflight.waiters === 0 && signal?.aborted) {
        inflight.abort.abort(signal.reason ?? new Error('所有等待方已取消'))
      } else if (inflight.settled && inflight.waiters === 0 && !inflight.handedOff && this.#retired.size > 0) {
        // 启动完成时账号/代理已切换并将新链路登记进 #retired；若等待方在交接瞬间取消导致无人接管，
        // 立即触发排空回收，避免该 retired 链路永久滞留。
        void this.drainRetired()
      }
    }
  }

  #recycleManaged(managed: ManagedRuntime): Promise<void> {
    const existing = this.#recycling.get(managed.link)
    if (existing) return existing.promise
    const promise = (async () => {
      managed.handle.terminate()
      await managed.link.close().catch(() => undefined)
      const exited = await managed.handle.waitForExit(AbortSignal.timeout(10_000)).catch(() => false)
      if (!exited) {
        const error = LlmError.fromFailure({
          message: 'Antigravity ACP 受管进程未能在回收期限内退出',
          code: AGY_LINK_ERROR.LINK_CLOSED,
        })
        this.#options.log?.warn?.(
          `antigravity-acp: 受管进程未能在回收期限内退出，跳过临时目录清理以避免句柄冲突（账号=${managed.accountId}）`,
          error,
        )
        throw error
      }
      await releaseRuntimeDirectory(managed.directory).catch(() => undefined)
    })().finally(() => {
      if (this.#recycling.get(managed.link)?.promise === promise) {
        this.#recycling.delete(managed.link)
      }
    })
    this.#recycling.set(managed.link, { accountId: managed.accountId, promise })
    return promise
  }

  async #launch(
    handlers: AgentLinkHandlers,
    account: ResolvedAccount,
    proxyKey: string,
    nativeImageGen: boolean,
    launchSignal: AbortSignal,
  ): Promise<ManagedRuntime> {
    const config = this.#options.readConfig()
    const tx = new LaunchTransaction()
    const onLaunchAbort = (): void => {
      tx.handle?.terminate()
      void tx.link?.close().catch(() => undefined)
    }

    try {
      const proxy = this.#resolveProxyOrThrow(config)
      const binary = await ensureAgentBinary({
        cliPath: config.agyCliPath,
      })
      launchSignal.throwIfAborted()

      const lowIntegrity = this.#options.checkLowIntegrity
        ? await this.#options.checkLowIntegrity(binary.executablePath)
        : await isLowIntegrityTarget(binary.executablePath, (target) =>
            runIcacls(this.#options.subprocess, process.cwd(), [target]),
          )
      if (lowIntegrity) {
        throw LlmError.fromFailure({
          message: describeLowIntegrity(binary.executablePath),
          code: AGY_BINARY_ERROR.LOW_INTEGRITY,
        })
      }
      launchSignal.throwIfAborted()

      if (!hasVerifiedIsolatedSignIn(account.dir)) {
        throw LlmError.fromFailure({
          message: `Вход или изоляция аккаунта «${account.alias}» не подтверждены. Войдите заново в настройках.`,
          code: AGY_LINK_ERROR.LAUNCH_FAILED,
        })
      }

      launchSignal.throwIfAborted()
      let managedAgent: { readonly rootDir: string; readonly agentName: string } | undefined
      // Пользовательские аргументы могут выбрать чужой агент или каталог. Им не выдаём канал восстановления.
      const historyEnabled =
        !this.#options.disableManagedAgent &&
        !this.#options.disableIsolatedCliSettings &&
        (!config.extraArgs?.length || (config.extraArgs.length === 1 && config.extraArgs[0] === 'acp'))
      if (!this.#options.disableManagedAgent) {
        try {
          managedAgent = await ensureManagedCustomAgent(this.#options.cacheDir, undefined, undefined, {
            enableNativeImageGeneration: nativeImageGen,
            enableHistoryInjection: historyEnabled,
          })
        } catch (error) {
          const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
          throw LlmError.fromFailure({
            message: `Не удалось подготовить управляемый агент ACP. Запуск без ограничений инструментов запрещён: ${detail}`,
            code: AGY_LINK_ERROR.LAUNCH_FAILED,
          })
        }
      }
      launchSignal.throwIfAborted()
      tx.directory = await createRuntimeDirectory()
      launchSignal.throwIfAborted()

      // 屏蔽用户 settings.json 的 permissions / toolPermission 权限旁路（docs/claims.md #64）。
      // 写失败即阻断启动：否则 agy 可能读到缺失的隔离设置并静默回落到用户原设置。
      const homeDir = resolveEffectiveAccountDir(account.dir)
      const isolationArgs = isolationArgsForAccount(homeDir)
      if (config.extraArgs?.includes('--')) {
        throw LlmError.fromFailure({
          message: 'Разделитель -- в параметрах ACP отключает изоляцию аккаунта. Удалите его из настроек.',
          code: AGY_LINK_ERROR.LAUNCH_FAILED,
        })
      }
      let isolatedCliDir: { readonly dirName: string } | undefined
      if (!this.#options.disableIsolatedCliSettings) {
        try {
          // 隔离账号的 `--gemini-dir` / `--app-data-dir` 追加在用户 extraArgs 之后，
          // Go flag 包后者胜出，故优先采用它来定位隔离副本的落盘目录。
          const overrides = readCliDirOverrides([...(config.extraArgs ?? []), ...isolationArgs])
          const settingsInput = {
            accountHome: homeDir,
            ...(overrides.geminiDir ? { geminiDir: overrides.geminiDir } : {}),
            ...(overrides.appDataDir ? { appDataDir: overrides.appDataDir } : {}),
            ...(overrides.cliDirName ? { cliDirName: overrides.cliDirName } : {}),
          }
          const { targetPath } = resolveManagedCliSettingsPaths(settingsInput)
          if (!isContainedDir(homeDir, dirname(targetPath))) throw new Error('Недопустимый каталог настроек CLI.')
          const target = lstatSync(targetPath, { throwIfNoEntry: false })
          if (target && (!target.isFile() || target.nlink !== 1)) throw new Error('Недопустимый файл настроек CLI.')
          const isolated = await ensureIsolatedCliSettings(settingsInput)
          isolatedCliDir = { dirName: isolated.cliDirName }
          if (isolated.strippedKeys.length > 0) {
            this.#options.log?.info(
              `antigravity-acp: 已隔离 CLI 设置并剔除权限字段 ${isolated.strippedKeys.join('/')}（账号=${account.id}）`,
            )
          }
        } catch (error) {
          const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
          throw LlmError.fromFailure({
            message: `Не удалось записать изолированные настройки CLI. Запуск остановлен: ${detail}`,
            code: AGY_LINK_ERROR.LAUNCH_FAILED,
          })
        }
      }
      launchSignal.throwIfAborted()

      const extraArgs = [
        ...resolveAgentArgs(config.extraArgs, {
          ...(managedAgent ? { managedAgent } : {}),
          ...(isolatedCliDir ? { isolatedCliDir } : {}),
        }),
        ...isolationArgs,
      ]
      // 不将一次性启动 launchSignal 直接传给常驻 launchAcpAgent，避免启动结算后的晚到 abort 反向击杀共享进程。
      tx.handle = launchAcpAgent(this.#options.subprocess, {
        executable: binary.executablePath,
        historyDirectory: historyEnabled ? tx.directory.root : undefined,
        extraArgs,
        tmpDir: tx.directory.tmpDir,
        proxy,
        homeDir,
      })

      tx.link = new AgentLink({
        history:
          historyEnabled && managedAgent
            ? { directory: tx.directory.root, home: homeDir, agentRoot: managedAgent.rootDir }
            : undefined,
        stream: agentStreamFromSubprocess(tx.handle),
        clientInfo: AGY_CLIENT_INFO,
        requestTimeoutMs: config.requestTimeoutMs ?? 30_000,
        handshakeTimeoutMs: config.handshakeTimeoutMs ?? 120_000,
        handlers,
      })
      tx.bindAbort(launchSignal, onLaunchAbort)
      if (launchSignal.aborted) {
        onLaunchAbort()
        throw new LlmError('等待共享 Antigravity ACP 进程启动时被取消', AGY_ABORTED_CODE)
      }
      tx.link.start()

      await tx.link.initialize({ clientCapabilities: AGY_CLIENT_CAPABILITIES })
      tx.unbindAbort()

      if (launchSignal.aborted) {
        throw new LlmError('等待共享 Antigravity ACP 进程启动时被取消', AGY_ABORTED_CODE)
      }
      if (this.#disposed) {
        throw LlmError.fromFailure({ message: 'Плагин Antigravity ACP выгружен', code: AGY_LINK_ERROR.LINK_CLOSED })
      }

      const committed = tx.commit()
      this.#options.log?.info(`antigravity-acp: 共享 ACP 进程就绪（账号=${account.id}，来源=${binary.source}）`)
      return {
        ...committed,
        accountId: account.id,
        accountRevision: account.revision,
        proxyKey,
        nativeImageGen,
      }
    } catch (error) {
      await tx.rollback(this.#options.log)
      if (error instanceof LlmError) throw error
      if (launchSignal.aborted) {
        throw new LlmError('等待共享 Antigravity ACP 进程启动时被取消', AGY_ABORTED_CODE)
      }
      const stderr = tx.handle?.collected.stderr?.readFrom(0).text ?? ''
      const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
      const tail = stderr.trim() ? `（stderr: ${redactSensitiveText(stderr.trim()).slice(-240)}）` : ''
      throw LlmError.fromFailure({
        message: `Не удалось запустить Antigravity ACP: ${detail}${tail}`,
        code: AGY_LINK_ERROR.LAUNCH_FAILED,
      })
    }
  }

  #currentProxyKey(): string {
    return (this.#options.readConfig().proxyUrl ?? '').trim()
  }

  #currentNativeImageGen(): boolean {
    return this.#options.readConfig().enableNativeImageGeneration === true
  }

  #resolveProxyOrThrow(config: AntigravityHostConfig) {
    try {
      return resolveProxy(config.proxyUrl ? { url: config.proxyUrl } : undefined)
    } catch (error) {
      if (error instanceof ProxyConfigError)
        throw LlmError.fromFailure({ message: error.message, code: 'AGY_PROXY_INVALID' })
      throw error
    }
  }
}
