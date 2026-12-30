/**
 * 多账号管理器（门面层）：
 * - 所有账号均为插件托管隔离账号（官方 `--gemini-dir` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`）；
 * - 登录/RT 导入共享单一 `ActiveAuthOp` 事务与 `.dsh-isolation-unverified` fail-closed 隔离自证；
 * - 默认账号标题以登录/探测到的邮箱为准（未手动填写备注且无邮箱时回退 `账号 N`）。
 */
import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildAuthorizeUrl,
  type CallbackListener,
  exchangeCode,
  fetchVerifiedUserEmail,
  generatePkce,
  OAUTH_CALLBACK_PATH,
  OAUTH_REDIRECT_URI,
  type OAuthClientMeta,
  parseManualCallback,
  resolveOAuthClient,
  startCallbackListener,
  writeBrowserQuotaCredentials,
} from '../auth/oauth-client.js'
import { hasUsableBrowserQuotaAuth } from '../auth/quota-access.js'
import { redactSensitiveText } from '../runtime/redact.js'
import type { ImportGatewayConfigRequest } from '../shared/rpc-contract.js'
import { writeAtomicJsonSync } from '../storage/atomic-fs.js'
import type { AgyAccountStatusProbe, AgyAuthDriver, AgyInteractiveLoginSession } from './agy-auth-driver.js'
import {
  type AccountsLogger,
  type ActiveAuthOp,
  abortAuthOp,
  assertReloginOwner,
  cleanupStagingDirs,
  type LoginTarget,
  prepareLoginTarget,
  publishNewAccount,
  publishRelogin,
  removePathQuietly,
  settleAuthOpBounded,
} from './auth-tx.js'
import {
  buildManualGatewayConfig,
  type ParsedGatewayConfig,
  parseGatewayConfigJsonText,
  readHostGatewayConfig,
  readHostGatewayConfigStatSig,
  readVerifiedGatewayConfig,
  writeIsolatedGatewayConfig,
} from './gateway-config.js'
import {
  clearIsolationUnverified,
  ensureAccountSubdirs,
  hasUpdatedIsolatedStoreFile,
  hasVerifiedIsolatedSignIn,
  markIsolationUnverified,
  resolveEffectiveAccountDir,
  type StoreFileStat,
  snapshotIsolatedStoreFiles,
  userConfigPathOf,
  writeRefreshTokenSeed,
} from './isolation.js'
import { accountsFilePath } from './paths.js'
import { extractRefreshTokenInput } from './rt-parser.js'
import { type AccountsFile, isContainedDir, loadAccountsFile, saveAccountsFile } from './store.js'
import type {
  AccountAuthKind,
  AccountAuthView,
  AccountLoginMethod,
  AccountRecord,
  AccountView,
  HostGatewayView,
  ResolvedAccount,
} from './types.js'

export { extractRefreshTokenInput }

export interface AccountsSnapshot {
  accounts: AccountView[]
  activeAccountId: string | null
  auth: AccountAuthView
  hostGateway?: HostGatewayView
}

export interface AccountActionResult {
  snapshot: AccountsSnapshot
  message: string
  messageKey?: string
  messageParams?: Record<string, string | number>
}

export interface AccountsManagerOptions {
  baseDir: string
  /** 宿主机 HOME 目录覆写（用于测试；默认 `os.homedir()`），仅用于只读探测/导入 `~/.gemini/config/config.json`。 */
  hostHomeDir?: string
  now?: () => number
  randomId?: () => string
  /** 官方 `agy` 登录与登录态探测驱动；未注入时仅能管理已有目录与切换账号。 */
  authDriver?: AgyAuthDriver
  fetchImpl?: typeof fetch
  resolveOAuthClient?: () => OAuthClientMeta
  loginPort?: number
  openBrowser?: (url: string) => Promise<boolean>
  loginTimeoutMs?: number
  /**
   * 替换（relogin）或删除隔离账号目录前的退位钩子：
   * 由宿主负责将持有该账号目录句柄的常驻 ACP 进程优雅退位并等待进程退出，
   * 避免 Windows 下 `EPERM/EBUSY` 导致替换失败或静默残留凭据目录。
   */
  beforeReplaceOrRemoveAccountDir?: (accountId: string) => Promise<void>
  onChange?: () => void
  log?: AccountsLogger
}

export interface AccountChangeEvent {
  readonly kind: 'activate' | 'remove' | 'login' | 'update'
  readonly accountId: string
}

interface AccountCommitMetadata {
  readonly authKind: AccountAuthKind
  readonly gatewayUrl?: string
  readonly gatewayHost?: string
  readonly autoSyncHostConfig?: boolean
}

const AUTH_TERMINAL_RESET_MS = 15_000
const CANCEL_SETTLE_WAIT_MS = 150

/** 仅验证 CLI 识别到的路由，不代表远端凭据可用。比较完整地址，错误消息不得回显凭据。 */
function assertGatewayProbe(probe: AgyAccountStatusProbe, parsed: ParsedGatewayConfig, staging: string): void {
  const expected = parsed.config.gateway.url as string
  if (
    !probe.signedIn ||
    probe.authKind !== 'gateway' ||
    !probe.gatewayUrl ||
    URL.parse(probe.gatewayUrl)?.href !== new URL(expected).href
  ) {
    throw new Error('官方 agy 未识别指定的网关地址，请检查网关配置、环境变量和管理策略')
  }
  if (readVerifiedGatewayConfig(staging)?.digest !== parsed.summary.digest) {
    throw new Error('隔离目录网关配置与待导入配置不一致，已中止导入')
  }
}

export class AccountsManager {
  private file: AccountsFile
  private auth: AccountAuthView = { phase: 'idle' }
  private activeOp: ActiveAuthOp | undefined
  private authReset?: ReturnType<typeof setTimeout>
  private disposed = false
  private lastDiskSig: string | undefined
  private readonly revisions = new Map<string, number>()
  private readonly knownIds = new Set<string>()
  private readonly lastSyncedHostStat = new Map<string, string>()
  private readonly autoSyncInflight = new Map<
    string,
    {
      abort: AbortController
      promise: Promise<{ synced: boolean; accountId?: string }>
    }
  >()
  private readonly changeListeners = new Set<(event: AccountChangeEvent) => void>()
  private readonly authListeners = new Set<(accountId?: string) => void>()
  private readonly baseDir: string
  private readonly hostHomeDir: string | undefined
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly authDriver: AgyAuthDriver | undefined
  private readonly fetchImpl: typeof fetch
  private readonly resolveOAuthClientFn: () => OAuthClientMeta
  private readonly loginPort: number | undefined
  private readonly openBrowser: AccountsManagerOptions['openBrowser']
  private readonly loginTimeoutMs: number
  private readonly beforeReplaceOrRemoveAccountDir: AccountsManagerOptions['beforeReplaceOrRemoveAccountDir']
  private readonly onChange: (() => void) | undefined
  private readonly log: AccountsLogger | undefined

  constructor(options: AccountsManagerOptions) {
    this.baseDir = options.baseDir
    this.hostHomeDir = options.hostHomeDir
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? (() => `acc_${this.now()}_${randomBytes(4).toString('hex')}`)
    this.authDriver = options.authDriver
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.resolveOAuthClientFn = options.resolveOAuthClient ?? (() => resolveOAuthClient())
    this.loginPort = options.loginPort
    this.openBrowser = options.openBrowser
    this.loginTimeoutMs = options.loginTimeoutMs ?? 300_000
    this.beforeReplaceOrRemoveAccountDir = options.beforeReplaceOrRemoveAccountDir
    this.onChange = options.onChange
    this.log = options.log
    this.file = loadAccountsFile(this.baseDir)
    this.lastDiskSig = this.readDiskSig()
    for (const row of this.file.accounts) this.knownIds.add(row.id)
    cleanupStagingDirs(this.baseDir, this.log)
  }

  /** 订阅账号激活、删除或重登事件（返回退订函数），供额度缓存等联动失效。 */
  subscribe(listener: (event: AccountChangeEvent) => void): () => void {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  /** Подписка на смену фазы активного входа (для мгновенного обновления UI после loopback callback). */
  subscribeAuth(listener: (accountId?: string) => void): () => void {
    this.authListeners.add(listener)
    return () => {
      this.authListeners.delete(listener)
    }
  }

  snapshot(): AccountsSnapshot {
    this.syncFromDisk()
    const activeId = this.activeRecordId()
    // Список аккаунтов не даёт разрешения читать системный профиль. Импорт и автосинхронизация — явные действия.
    const hostGatewaySnap = this.file.accounts.some(
      (row) => row.authKind === 'gateway' && row.autoSyncHostConfig === true,
    )
      ? readHostGatewayConfig(this.hostHomeDir)
      : undefined
    const hostGateway: HostGatewayView | undefined = hostGatewaySnap
      ? {
          url: hostGatewaySnap.summary.url,
          host: hostGatewaySnap.summary.host,
          ...(hostGatewaySnap.summary.wireProtocol ? { wireProtocol: hostGatewaySnap.summary.wireProtocol } : {}),
          ...(hostGatewaySnap.summary.defaultModelId ? { defaultModelId: hostGatewaySnap.summary.defaultModelId } : {}),
        }
      : undefined
    const accounts: AccountView[] = this.file.accounts.map((row) => {
      const contained = isContainedDir(this.baseDir, row.dir)
      const gwSummary = contained ? readVerifiedGatewayConfig(resolveEffectiveAccountDir(row.dir)) : undefined
      const authKind: AccountAuthKind = row.authKind ?? (gwSummary ? 'gateway' : 'oauth')
      const gatewayHost = gwSummary?.host ?? row.gatewayHost
      const gatewayUrl = gwSummary?.url ?? row.gatewayUrl
      const hostSyncOutOfDate =
        authKind === 'gateway' &&
        row.autoSyncHostConfig === true &&
        hostGatewaySnap !== undefined &&
        gwSummary !== undefined &&
        hostGatewaySnap.summary.digest !== gwSummary.digest
      const acpQuotaReady =
        authKind !== 'gateway' ? contained && hasUsableBrowserQuotaAuth(this.baseDir, row.dir) : undefined
      return {
        id: row.id,
        alias: row.alias,
        ...(row.email ? { email: row.email } : {}),
        authKind,
        ...(gatewayHost ? { gatewayHost } : {}),
        ...(gatewayUrl ? { gatewayUrl } : {}),
        ...(row.autoSyncHostConfig !== undefined ? { autoSyncHostConfig: row.autoSyncHostConfig } : {}),
        ...(hostSyncOutOfDate ? { hostSyncOutOfDate: true } : {}),
        ...(acpQuotaReady === undefined ? {} : { acpQuotaReady }),
        active: activeId === row.id,
        ready: contained && hasVerifiedIsolatedSignIn(row.dir),
        createdAt: row.createdAt,
      }
    })
    return {
      accounts,
      activeAccountId: activeId,
      auth: { ...this.auth },
      ...(hostGateway ? { hostGateway } : {}),
    }
  }

  active(): ResolvedAccount | undefined {
    this.syncFromDisk()
    const id = this.activeRecordId()
    return id ? this.resolve(id) : undefined
  }

  resolve(id: string): ResolvedAccount | undefined {
    this.syncFromDisk()
    const found = this.file.accounts.find((row) => row.id === id)
    if (!found || !isContainedDir(this.baseDir, found.dir) || !hasVerifiedIsolatedSignIn(found.dir)) return undefined
    const home = resolveEffectiveAccountDir(found.dir)
    const gwSummary = readVerifiedGatewayConfig(home)
    const authKind: AccountAuthKind = found.authKind ?? (gwSummary ? 'gateway' : 'oauth')
    const gatewayHost = gwSummary?.host ?? found.gatewayHost
    return {
      id: found.id,
      alias: found.alias,
      authKind,
      ...(gatewayHost ? { gatewayHost } : {}),
      ...(gwSummary ? { gatewayDigest: gwSummary.digest } : {}),
      ...(found.autoSyncHostConfig !== undefined ? { autoSyncHostConfig: found.autoSyncHostConfig } : {}),
      home,
      dir: home,
      quotaProfile: { root: found.dir, email: found.email },
      revision: this.revisions.get(found.id) ?? 0,
    }
  }

  async startLogin(input: {
    mode: 'add' | 'relogin'
    method?: AccountLoginMethod
    id?: string
    alias?: string
  }): Promise<AccountActionResult> {
    if (input.method === 'browser') {
      return this.startBrowserLogin(input)
    }
    this.assertReadyForAuth()
    const driver = this.requireAuthDriver()
    const target = prepareLoginTarget({
      mode: input.mode,
      id: input.id,
      alias: input.alias,
      stagingKind: 'login',
      baseDir: this.baseDir,
      accounts: this.file.accounts,
      now: this.now,
      randomId: this.randomId,
    })

    if (target.kind === 'relogin') this.requireReloginOwner(target.id)
    const startingOp: Extract<ActiveAuthOp, { kind: 'starting' }> = {
      kind: 'starting',
      target,
      abort: new AbortController(),
      cancelled: false,
    }
    this.activeOp = startingOp
    this.setAuth({
      phase: 'preparing',
      ...(input.method ? { method: input.method } : {}),
      message: '正在启动官方 agy 登录流程…',
      messageKey: 'rpc.auth.preparing',
      accountId: target.id,
      startedAt: this.now(),
    })

    let session: AgyInteractiveLoginSession
    let beforeStore: ReadonlyMap<string, StoreFileStat>
    try {
      ensureAccountSubdirs(target.staging)
      beforeStore = snapshotIsolatedStoreFiles(target.staging)
      markIsolationUnverified(target.staging)
      session = await driver.startInteractiveLogin({
        accountDir: target.staging,
        timeoutMs: this.loginTimeoutMs,
        signal: startingOp.abort.signal,
      })
    } catch (error) {
      if (this.activeOp === startingOp) this.activeOp = undefined
      void removePathQuietly(target.staging, this.log)
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!startingOp.cancelled && !this.disposed) {
        this.setAuth({ phase: 'failed', message, accountId: target.id })
      }
      throw new Error(message)
    }

    if (startingOp.cancelled || this.disposed || this.activeOp !== startingOp) {
      if (this.activeOp === startingOp) this.activeOp = undefined
      session.cancel()
      void removePathQuietly(target.staging, this.log)
      throw new Error(this.disposed ? '账号服务已卸载' : '登录已取消')
    }

    const active: Extract<ActiveAuthOp, { kind: 'interactive' }> = {
      kind: 'interactive',
      target,
      abort: new AbortController(),
      session,
      cancelled: false,
    }
    this.activeOp = active

    const opened = await this.openBrowser?.(session.authUrl).catch(() => false)
    if (active.cancelled || this.disposed || this.activeOp !== active) {
      return {
        snapshot: this.snapshot(),
        message: this.auth.message ?? '已取消登录',
        messageKey: this.auth.messageKey ?? 'rpc.auth.cancelled',
        ...(this.auth.messageParams ? { messageParams: this.auth.messageParams } : {}),
      }
    }
    const waitingKey = opened ? 'rpc.auth.waitingBrowser' : 'rpc.auth.waitingManual'
    this.setAuth({
      phase: 'waiting',
      ...(input.method ? { method: input.method } : {}),
      message: opened
        ? '已打开浏览器，请在页面完成 Google 授权并粘贴回调地址或授权码…'
        : '请点击授权链接在浏览器完成登录，再将回调页面 URL 或授权码粘贴到下方提交',
      messageKey: waitingKey,
      authUrl: session.authUrl,
      accountId: target.id,
      startedAt: this.auth.startedAt,
    })

    active.done = this.finishLogin(active, beforeStore)
    void active.done
    return {
      snapshot: this.snapshot(),
      message: this.auth.message ?? '等待 Google 授权…',
      messageKey: this.auth.messageKey ?? waitingKey,
    }
  }

  private async startBrowserLogin(input: {
    mode: 'add' | 'relogin'
    id?: string
    alias?: string
  }): Promise<AccountActionResult> {
    this.assertReadyForAuth()
    if (input.mode === 'add') this.requireAuthDriver()
    const target = prepareLoginTarget({
      mode: input.mode,
      id: input.id,
      alias: input.alias,
      stagingKind: 'login',
      baseDir: this.baseDir,
      accounts: this.file.accounts,
      now: this.now,
      randomId: this.randomId,
    })
    if (target.kind === 'relogin') this.requireReloginOwner(target.id)

    const startingOp: Extract<ActiveAuthOp, { kind: 'starting' }> = {
      kind: 'starting',
      target,
      abort: new AbortController(),
      cancelled: false,
    }
    this.activeOp = startingOp
    const startedAt = this.now()
    this.setAuth({
      phase: 'preparing',
      method: 'browser',
      message: 'Запуск локального приёмника OAuth и открытие браузера…',
      messageKey: 'rpc.auth.preparingBrowser',
      accountId: target.id,
      startedAt,
    })

    const client = this.resolveOAuthClientFn()
    const pkce = generatePkce()
    const expectedState = randomBytes(16).toString('hex')
    let listener: CallbackListener
    try {
      listener = await startCallbackListener({
        expectedState,
        port: this.loginPort,
        timeoutMs: this.loginTimeoutMs,
      })
    } catch (error) {
      if (this.activeOp === startingOp) this.activeOp = undefined
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!startingOp.cancelled && !this.disposed) {
        this.setAuth({ phase: 'failed', method: 'browser', message, accountId: target.id })
      }
      throw new Error(message)
    }

    if (startingOp.cancelled || this.disposed || this.activeOp !== startingOp) {
      if (this.activeOp === startingOp) this.activeOp = undefined
      listener.cancel()
      throw new Error(this.disposed ? '账号服务已卸载' : '登录已取消')
    }

    const redirectUri =
      this.loginPort !== undefined ? `http://localhost:${listener.port}${OAUTH_CALLBACK_PATH}` : OAUTH_REDIRECT_URI
    const authUrl = buildAuthorizeUrl({
      clientId: client.clientId,
      challenge: pkce.challenge,
      state: expectedState,
      redirectUri,
    })

    let resolveManual!: (value: { code: string; state: string }) => void
    const manualPromise = new Promise<{ code: string; state: string }>((resolve) => {
      resolveManual = resolve
    })

    const active: Extract<ActiveAuthOp, { kind: 'browser' }> = {
      kind: 'browser',
      target,
      abort: new AbortController(),
      listener,
      submitManual: (raw: string) => {
        const parsed = parseManualCallback(raw, expectedState)
        if (!parsed.ok) throw new Error(parsed.reason)
        resolveManual({ code: parsed.code, state: expectedState })
      },
      cancelled: false,
    }
    this.activeOp = active

    const opened = await this.openBrowser?.(authUrl).catch(() => false)
    if (active.cancelled || this.disposed || this.activeOp !== active) {
      return {
        snapshot: this.snapshot(),
        message: this.auth.message ?? 'Вход отменён.',
        messageKey: this.auth.messageKey ?? 'rpc.auth.cancelled',
        ...(this.auth.messageParams ? { messageParams: this.auth.messageParams } : {}),
      }
    }

    const waitingKey = opened ? 'rpc.auth.waitingBrowserLoopback' : 'rpc.auth.waitingBrowserManual'
    this.setAuth({
      phase: 'waiting',
      method: 'browser',
      message: opened
        ? 'Браузер открыт. Подтвердите вход в Google — страница вернёт управление автоматически.'
        : 'Откройте ссылку в браузере и войдите через Google.',
      messageKey: waitingKey,
      authUrl,
      accountId: target.id,
      startedAt,
    })

    active.done = this.finishBrowserLogin(active, { client, verifier: pkce.verifier, redirectUri, manualPromise })
    void active.done
    return {
      snapshot: this.snapshot(),
      message: this.auth.message ?? 'Ожидание авторизации Google…',
      messageKey: this.auth.messageKey ?? waitingKey,
    }
  }

  submitCallback(callbackUrl: string): AccountActionResult {
    if (this.activeOp?.kind === 'browser' && this.auth.phase === 'waiting') {
      this.activeOp.submitManual(callbackUrl)
      this.setAuth({
        phase: 'exchanging',
        method: 'browser',
        message: 'Авторизация получена. Обмен токенов и проверка адреса Google…',
        messageKey: 'rpc.auth.exchangingBrowser',
        accountId: this.activeOp.target.id,
        startedAt: this.auth.startedAt,
      })
      return {
        snapshot: this.snapshot(),
        message: 'Авторизация получена. Обмен токенов и проверка адреса Google…',
        messageKey: 'rpc.auth.exchangingBrowser',
      }
    }
    if (this.activeOp?.kind !== 'interactive' || this.auth.phase !== 'waiting')
      throw new Error('当前没有等待中的登录流程')
    this.activeOp.session.submitCode(callbackUrl)
    this.setAuth({
      phase: 'exchanging',
      ...(this.auth.method ? { method: this.auth.method } : {}),
      message: '已提交授权码，官方 agy 正在完成登录…',
      messageKey: 'rpc.auth.exchanging',
      accountId: this.activeOp.target.id,
      startedAt: this.auth.startedAt,
    })
    return {
      snapshot: this.snapshot(),
      message: '已提交给官方 agy，正在完成登录…',
      messageKey: 'rpc.auth.callbackSubmitted',
    }
  }

  /**
   * 通过 refresh_token 导入隔离账号：写入最小过期种子 → 交由官方 `agy login --status` 刷新校验 →
   * 隔离自证通过后原子提交账号目录（支持取消信号透传与失败回滚）。
   */
  async importRefreshToken(input: {
    mode?: 'add' | 'relogin'
    id?: string
    alias?: string
    refreshToken: string
  }): Promise<AccountActionResult> {
    this.assertReadyForAuth()
    const driver = this.requireAuthDriver()
    const refreshToken = extractRefreshTokenInput(input.refreshToken)
    const target = prepareLoginTarget({
      mode: input.mode ?? 'add',
      id: input.id,
      alias: input.alias,
      stagingKind: 'rt',
      baseDir: this.baseDir,
      accounts: this.file.accounts,
      now: this.now,
      randomId: this.randomId,
    })
    if (target.kind === 'relogin') this.requireReloginOwner(target.id)

    const op: Extract<ActiveAuthOp, { kind: 'importing' }> = {
      kind: 'importing',
      target,
      abort: new AbortController(),
      cancelled: false,
    }
    this.activeOp = op
    this.setAuth({
      phase: 'exchanging',
      message: '正在交由官方 agy 验证并刷新 refresh_token…',
      messageKey: 'rpc.auth.importingRt',
      accountId: target.id,
      startedAt: this.now(),
    })

    let resolveDone!: () => void
    op.done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    const isStale = () => this.disposed || op.cancelled || this.activeOp !== op
    const ensureActive = (): void => {
      if (this.disposed) throw new Error('插件已停止，导入已取消')
      if (op.cancelled || this.activeOp !== op) throw new Error('导入已取消')
      if (target.kind === 'relogin') {
        this.syncFromDisk()
        if (!this.file.accounts.some((row) => row.id === target.id)) {
          throw new Error('目标账号已删除，导入已取消')
        }
      }
    }

    let movedToTarget = false
    try {
      ensureAccountSubdirs(target.staging)
      markIsolationUnverified(target.staging)
      await writeRefreshTokenSeed(target.staging, refreshToken)
      ensureActive()

      const probe = await driver.probeAccountStatus({
        accountDir: target.staging,
        timeoutMs: 25_000,
        signal: op.abort.signal,
      })
      ensureActive()
      if (!probe.signedIn) {
        throw new Error(
          probe.error
            ? `官方 agy 无法使用该 refresh_token 登录：${probe.error}`
            : 'refresh_token 无效、已过期，或不属于官方 Antigravity 客户端',
        )
      }
      if (probe.authKind === 'gateway' || snapshotIsolatedStoreFiles(target.staging).size === 0) {
        throw new Error('官方 agy 未在隔离目录保存登录态，已中止导入以保护系统登录')
      }
      clearIsolationUnverified(target.staging)

      const autoActivated = await this.commitStagedAccount(
        target,
        probe.email,
        { authKind: 'oauth' },
        isStale,
        () => {
          movedToTarget = true
        },
        true,
      )
      const doneMessage = autoActivated
        ? 'RT 导入成功（已由官方 agy 校验），已切换到该账号'
        : 'RT 导入成功（已由官方 agy 校验）；点「使用此账号」切换'
      const doneMessageKey = autoActivated ? 'rpc.auth.rtDoneActivated' : 'rpc.auth.rtDone'
      this.setAuth({ phase: 'done', message: doneMessage, messageKey: doneMessageKey, accountId: target.id })
      this.emitChange({ kind: 'login', accountId: target.id })
      return { snapshot: this.snapshot(), message: doneMessage, messageKey: doneMessageKey }
    } catch (error) {
      await removePathQuietly(target.staging, this.log)
      if (movedToTarget) await this.rollbackMovedTarget(target)
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!isStale()) {
        this.setAuth({ phase: 'failed', message, accountId: target.id })
        this.log?.warn?.('antigravity-acp: RT 导入失败', message)
      }
      throw new Error(message)
    } finally {
      if (this.activeOp === op) this.activeOp = undefined
      resolveDone()
    }
  }

  /**
   * 导入 Enterprise LLM Gateway 隔离账号（支持宿主机 `~/.gemini/config/config.json` 一键导入、
   * 粘贴完整 `config.json` 与手动填写 URL/Key/协议/默认模型）。
   * 仅复制白名单 `gateway` + `models` 段到隔离目录，并核对官方 `agy login --status` 识别的地址。
   */
  async importGatewayConfig(input: ImportGatewayConfigRequest): Promise<AccountActionResult> {
    this.assertReadyForAuth()
    const driver = this.requireAuthDriver()
    const parsed = this.parseGatewayImportInput(input)
    const mode = input.mode ?? 'add'
    const target = prepareLoginTarget({
      mode,
      id: input.id,
      alias: input.alias,
      stagingKind: 'gw',
      baseDir: this.baseDir,
      accounts: this.file.accounts,
      now: this.now,
      randomId: this.randomId,
    })
    if (target.kind === 'relogin') {
      this.requireAccountKind(target.id, 'gateway')
      this.invalidateAutoSync(target.id)
    }

    const op: Extract<ActiveAuthOp, { kind: 'importing' }> = {
      kind: 'importing',
      target,
      abort: new AbortController(),
      cancelled: false,
    }
    this.activeOp = op
    this.setAuth({
      phase: 'exchanging',
      message: '正在核对官方 agy 识别的网关地址…',
      messageKey: 'rpc.auth.importingGateway',
      accountId: target.id,
      startedAt: this.now(),
    })

    let resolveDone!: () => void
    op.done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    const isStale = () => this.disposed || op.cancelled || this.activeOp !== op
    const ensureActive = (): void => {
      if (this.disposed) throw new Error('插件已停止，导入已取消')
      if (op.cancelled || this.activeOp !== op) throw new Error('导入已取消')
      if (target.kind === 'relogin') {
        this.syncFromDisk()
        if (!this.file.accounts.some((row) => row.id === target.id)) {
          throw new Error('目标账号已删除，导入已取消')
        }
      }
    }

    // 手填或粘贴是显式改用独立配置，不能在下一次 listAccounts 或重启时被旧宿主配置覆盖。
    const autoSyncHostConfig = input.autoSyncHostConfig === true
    const metadata: AccountCommitMetadata = {
      authKind: 'gateway',
      gatewayUrl: parsed.summary.url,
      gatewayHost: parsed.summary.host,
      autoSyncHostConfig,
    }

    let movedToTarget = false
    try {
      ensureAccountSubdirs(target.staging)
      markIsolationUnverified(target.staging)
      await writeIsolatedGatewayConfig(target.staging, parsed.config)
      ensureActive()

      const probe = await driver.probeAccountStatus({
        accountDir: target.staging,
        timeoutMs: 25_000,
        signal: op.abort.signal,
      })
      ensureActive()
      assertGatewayProbe(probe, parsed, target.staging)
      clearIsolationUnverified(target.staging)

      let autoActivated = false
      if (target.kind === 'relogin') {
        await removePathQuietly(target.staging, this.log)
        ensureActive()
        this.applyGatewayConfigInPlace(target.id, parsed, metadata)
      } else {
        autoActivated =
          (await this.commitStagedAccount(
            target,
            undefined,
            metadata,
            isStale,
            () => {
              movedToTarget = true
            },
            true,
          )) ?? false
      }

      // 只记录已经验证的快照，验证期间 cc-switch 写入的新版本必须留给下一次同步。
      if (parsed.statSig && autoSyncHostConfig) {
        this.lastSyncedHostStat.set(target.id, parsed.statSig)
      } else {
        this.lastSyncedHostStat.delete(target.id)
      }

      const doneMessage =
        mode === 'relogin'
          ? '网关配置已更新，官方 agy 已识别该地址'
          : autoActivated
            ? '官方 agy 已识别网关地址，已导入并切换到该账号'
            : '官方 agy 已识别网关地址，已导入；点「使用此账号」切换'
      const doneMessageKey =
        mode === 'relogin'
          ? 'rpc.auth.gatewayUpdated'
          : autoActivated
            ? 'rpc.auth.gatewayDoneActivated'
            : 'rpc.auth.gatewayDone'
      this.setAuth({ phase: 'done', message: doneMessage, messageKey: doneMessageKey, accountId: target.id })
      this.emitChange({ kind: 'login', accountId: target.id })
      return { snapshot: this.snapshot(), message: doneMessage, messageKey: doneMessageKey }
    } catch (error) {
      await removePathQuietly(target.staging, this.log)
      if (movedToTarget) await this.rollbackMovedTarget(target)
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!isStale()) {
        this.setAuth({ phase: 'failed', message, accountId: target.id })
        this.log?.warn?.('antigravity-acp: 网关配置导入失败', message)
      }
      throw new Error(message)
    } finally {
      if (this.activeOp === op) this.activeOp = undefined
      resolveDone()
    }
  }

  /** 手动将宿主机 `~/.gemini/config/config.json` 同步到指定隔离网关账号（保留对话目录，零历史丢失）。 */
  async syncHostGateway(id: string): Promise<AccountActionResult> {
    this.syncFromDisk()
    const record = this.requireAccountKind(id, 'gateway')
    const host = readHostGatewayConfig(this.hostHomeDir)
    if (!host) {
      throw new Error('未在宿主机 ~/.gemini/config/config.json 检测到已启用的网关配置')
    }
    const current = readVerifiedGatewayConfig(record.dir)
    if (current && current.digest === host.summary.digest && hasVerifiedIsolatedSignIn(record.dir)) {
      this.invalidateAutoSync(id)
      if (record.autoSyncHostConfig) this.lastSyncedHostStat.set(id, host.statSig)
      return {
        snapshot: this.snapshot(),
        message: '已与本机网关配置一致，无需更新',
        messageKey: 'rpc.auth.gatewaySyncUpToDate',
      }
    }
    const res = await this.importGatewayConfig({
      mode: 'relogin',
      id: record.id,
      source: 'host',
      ...(record.autoSyncHostConfig !== undefined ? { autoSyncHostConfig: record.autoSyncHostConfig } : {}),
    })
    return {
      ...res,
      message: `已从本机同步网关配置（${host.summary.host}）`,
      messageKey: 'rpc.auth.gatewaySynced',
      messageParams: { host: host.summary.host },
    }
  }

  /** 切换指定网关账号的「自动跟随本机 `~/.gemini/config/config.json` 同步」开关。 */
  async setAutoSyncHostConfig(id: string, enabled: boolean): Promise<AccountActionResult> {
    this.syncFromDisk()
    const record = this.requireAccountKind(id, 'gateway')
    if (this.activeOp?.target.id === id) throw new Error('请等待当前账号导入完成后再修改自动同步设置')
    record.autoSyncHostConfig = enabled
    this.persist()
    if (!enabled) {
      this.invalidateAutoSync(id)
      this.lastSyncedHostStat.delete(id)
    } else {
      await this.syncHostGatewayIfNeeded(id).catch((error) => {
        this.log?.warn?.('antigravity-acp: 开启自动同步后首次检查失败', error)
      })
    }
    this.emitChange({ kind: 'update', accountId: id })
    return {
      snapshot: this.snapshot(),
      message: enabled ? '已开启本机网关配置自动同步' : '已关闭本机网关配置自动同步',
      messageKey: enabled ? 'rpc.accounts.autoSyncOn' : 'rpc.accounts.autoSyncOff',
    }
  }

  /**
   * 自动同步引擎（供 `listAccounts`、`listModels`、新回合读取账号前等安全边界调用）：
   * - 未开启 `autoSyncHostConfig` 时不读取宿主机网关配置；
   * - 宿主机 `config.json` stat 未变化时仅做单次 `statSync`，零 JSON 解析与零子进程；
   * - 宿主机文件缺失、半写或网关被禁用时严格 fail-closed，保留隔离账号现有可用配置绝不破坏；
   * - 发生真实变更时先在临时目录经 `agy login --status` 核对地址，再原子覆写隔离 `config.json` 并递增 revision，
   *   自动触发旧 ACP 进程优雅排空与模型目录刷新（不中断在途对话、不丢失对话历史）。
   */
  async syncHostGatewayIfNeeded(accountId?: string): Promise<{ synced: boolean; accountId?: string }> {
    const driver = this.authDriver
    if (this.disposed || this.activeOp || !driver) return { synced: false }
    this.syncFromDisk()
    const targetId = accountId ?? this.activeRecordId()
    if (!targetId) return { synced: false }
    const record = this.file.accounts.find((row) => row.id === targetId)
    if (!record?.autoSyncHostConfig || this.resolveRecordAuthKind(record) !== 'gateway') {
      return { synced: false }
    }

    const sig = readHostGatewayConfigStatSig(this.hostHomeDir)
    if (sig === 'ENOENT' || sig === 'NOT_FILE' || sig === 'ERR') {
      return { synced: false }
    }
    if (this.lastSyncedHostStat.get(record.id) === sig) {
      return { synced: false }
    }

    const existingInflight = this.autoSyncInflight.get(record.id)
    if (existingInflight) return existingInflight.promise

    const abort = new AbortController()
    const revision = this.revisions.get(record.id)
    const task = (async (): Promise<{ synced: boolean; accountId?: string }> => {
      try {
        const host = readHostGatewayConfig(this.hostHomeDir)
        if (!host) return { synced: false }
        const current = readVerifiedGatewayConfig(record.dir)
        if (current && current.digest === host.summary.digest && hasVerifiedIsolatedSignIn(record.dir)) {
          this.lastSyncedHostStat.set(record.id, host.statSig)
          return { synced: false }
        }
        const staging = join(this.baseDir, `.staging-gw-sync-${record.id}-${randomBytes(8).toString('hex')}`)
        try {
          ensureAccountSubdirs(staging)
          markIsolationUnverified(staging)
          await writeIsolatedGatewayConfig(staging, host.config)
          abort.signal.throwIfAborted()
          const probe = await driver.probeAccountStatus({
            accountDir: staging,
            timeoutMs: 20_000,
            signal: abort.signal,
          })
          assertGatewayProbe(probe, host, staging)
        } finally {
          await removePathQuietly(staging, this.log)
        }
        // 即使驱动不响应 abort，也不能让旧任务在关闭开关、手动更新或删除后写回。
        this.syncFromDisk()
        if (
          this.disposed ||
          abort.signal.aborted ||
          !record.autoSyncHostConfig ||
          !this.file.accounts.includes(record) ||
          this.revisions.get(record.id) !== revision ||
          readHostGatewayConfigStatSig(this.hostHomeDir) !== host.statSig
        )
          return { synced: false }
        this.applyGatewayConfigInPlace(record.id, host, {
          authKind: 'gateway',
          gatewayUrl: host.summary.url,
          gatewayHost: host.summary.host,
        })
        this.lastSyncedHostStat.set(record.id, host.statSig)
        this.emitChange({ kind: 'login', accountId: record.id })
        this.log?.info?.(`antigravity-acp: 已自动同步本机网关配置到账号 ${record.id}（${host.summary.host}）`)
        return { synced: true, accountId: record.id }
      } catch (error) {
        if (abort.signal.aborted) return { synced: false }
        this.log?.warn?.(`antigravity-acp: 自动同步本机网关配置失败（${record.id}），继续沿用隔离配置`, error)
        return { synced: false }
      }
    })()

    const tracked = task.finally(() => {
      if (this.autoSyncInflight.get(record.id)?.abort === abort) {
        this.autoSyncInflight.delete(record.id)
      }
    })
    this.autoSyncInflight.set(record.id, { abort, promise: tracked })
    return tracked
  }

  private invalidateAutoSync(id: string): void {
    const pending = this.autoSyncInflight.get(id)
    this.autoSyncInflight.delete(id)
    pending?.abort.abort()
  }

  async cancelLogin(): Promise<AccountActionResult> {
    const op = this.activeOp
    if (!op) return { snapshot: this.snapshot(), message: '当前没有进行中的登录', messageKey: 'rpc.auth.noActiveLogin' }
    this.activeOp = undefined
    const done = abortAuthOp(op)
    this.setAuth({
      phase: 'cancelled',
      message: '已取消登录',
      messageKey: 'rpc.auth.cancelled',
      accountId: op.target.id,
    })
    const settled = await settleAuthOpBounded(done, CANCEL_SETTLE_WAIT_MS)
    if (settled) await removePathQuietly(op.target.staging, this.log)
    return { snapshot: this.snapshot(), message: '已取消登录', messageKey: 'rpc.auth.cancelled' }
  }

  activate(id: string): AccountActionResult {
    this.syncFromDisk()
    if (!this.file.accounts.some((row) => row.id === id)) {
      throw new Error('账号不存在或已删除')
    }
    if (!this.resolve(id)) throw new Error('Войдите в аккаунт Antigravity заново, прежде чем выбрать его.')
    this.file.activeAccountId = id
    this.persist()
    this.emitChange({ kind: 'activate', accountId: id })
    return {
      snapshot: this.snapshot(),
      message: '已切换当前账号（将在下次连接时生效）',
      messageKey: 'rpc.accounts.switched',
    }
  }

  async remove(id: string): Promise<AccountActionResult> {
    this.syncFromDisk()
    const index = this.file.accounts.findIndex((row) => row.id === id)
    if (index < 0) throw new Error('账号不存在或已删除')
    let cancelledOp: ActiveAuthOp | undefined
    if (this.activeOp?.target.id === id) {
      cancelledOp = this.activeOp
      this.activeOp = undefined
      abortAuthOp(cancelledOp)
      this.setAuth({
        phase: 'cancelled',
        message: '目标账号已删除，登录已取消',
        messageKey: 'rpc.auth.targetRemovedCancelled',
        accountId: id,
      })
    }
    const [removed] = this.file.accounts.splice(index, 1)
    if (this.file.activeAccountId === id) {
      const nextActive = this.file.accounts.find((row) => hasVerifiedIsolatedSignIn(row.dir)) ?? this.file.accounts[0]
      if (nextActive) this.file.activeAccountId = nextActive.id
      else delete this.file.activeAccountId
    }
    this.persist()
    this.revisions.delete(id)
    this.invalidateAutoSync(id)
    this.lastSyncedHostStat.delete(id)
    if (cancelledOp) {
      await settleAuthOpBounded(cancelledOp.done, CANCEL_SETTLE_WAIT_MS)
      await removePathQuietly(cancelledOp.target.staging, this.log)
    }
    await this.runBeforeReplaceOrRemoveAccountDir(id)
    await removePathQuietly(removed?.dir, this.log)
    this.emitChange({ kind: 'remove', accountId: id })
    const removedName = removed?.alias ?? id
    return {
      snapshot: this.snapshot(),
      message: `已删除账号「${removedName}」`,
      messageKey: 'rpc.accounts.removed',
      messageParams: { name: removedName },
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const id of this.autoSyncInflight.keys()) this.invalidateAutoSync(id)
    if (this.authReset) {
      clearTimeout(this.authReset)
      this.authReset = undefined
    }
    const op = this.activeOp
    this.activeOp = undefined
    if (op) {
      const done = abortAuthOp(op)
      await settleAuthOpBounded(done, CANCEL_SETTLE_WAIT_MS)
      await removePathQuietly(op.target.staging, this.log)
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose()
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  private assertReadyForAuth(): void {
    this.syncFromDisk()
    if (this.disposed) throw new Error('账号服务已卸载')
    if (this.activeOp) throw new Error('已有一条登录流程在进行中；请先完成或取消当前登录')
  }

  private requireAuthDriver(): AgyAuthDriver {
    if (!this.authDriver) {
      throw new Error('官方 agy 登录驱动未初始化，请先确认官方 CLI 已安装')
    }
    return this.authDriver
  }

  private async finishLogin(
    active: Extract<ActiveAuthOp, { kind: 'interactive' }>,
    beforeStore: ReadonlyMap<string, StoreFileStat>,
  ): Promise<void> {
    const { target } = active
    let movedToTarget = false
    const isStale = () => active.cancelled || this.disposed || this.activeOp !== active
    try {
      const outcome = await active.session.result
      if (isStale()) {
        await removePathQuietly(target.staging, this.log)
        return
      }
      const afterStore = snapshotIsolatedStoreFiles(target.staging)
      if (afterStore.size === 0 || !hasUpdatedIsolatedStoreFile(beforeStore, afterStore)) {
        throw new Error('官方 agy 未在隔离账号目录写入登录态，已中止以保护系统账号')
      }

      let email = outcome.email
      // Для существующих чатов сверяем владельца по состоянию сохранённого входа, а не только по строке журнала.
      if ((!email || target.kind === 'relogin') && this.authDriver) {
        const probe = await this.authDriver.probeAccountStatus({
          accountDir: target.staging,
          timeoutMs: 20_000,
          signal: active.abort.signal,
        })
        if (isStale()) {
          await removePathQuietly(target.staging, this.log)
          return
        }
        if (!probe.signedIn || probe.authKind === 'gateway') {
          throw new Error(probe.error ? `隔离账号登录后验证失败：${probe.error}` : '隔离账号登录后未检测到有效登录态')
        }
        if (target.kind === 'relogin' && email && email.toLowerCase() !== probe.email?.toLowerCase()) {
          throw new Error('CLI не подтвердил адрес владельца карточки. Начните вход заново.')
        }
        email = probe.email
      }
      if (isStale()) {
        await removePathQuietly(target.staging, this.log)
        return
      }

      clearIsolationUnverified(target.staging)
      const autoActivated = await this.commitStagedAccount(
        target,
        email,
        { authKind: 'oauth' },
        isStale,
        () => {
          movedToTarget = true
        },
        false,
      )
      if (autoActivated === undefined) return

      if (this.activeOp === active) this.activeOp = undefined
      const doneMessage = autoActivated ? '登录成功，已切换到该账号' : '登录成功；点「使用此账号」切换'
      const doneMessageKey = autoActivated ? 'rpc.auth.loginDoneActivated' : 'rpc.auth.loginDone'
      this.setAuth({ phase: 'done', message: doneMessage, messageKey: doneMessageKey, accountId: target.id })
      this.emitChange({ kind: 'login', accountId: target.id })
    } catch (error) {
      const ownedLock = this.activeOp === active
      if (ownedLock) this.activeOp = undefined
      await removePathQuietly(target.staging, this.log)
      if (movedToTarget) await this.rollbackMovedTarget(target)
      if (active.cancelled || this.disposed || !ownedLock) return
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      this.setAuth({ phase: 'failed', message, accountId: target.id })
      this.log?.warn?.('antigravity-acp: 账号登录失败', message)
    }
  }

  private async finishBrowserLogin(
    active: Extract<ActiveAuthOp, { kind: 'browser' }>,
    params: {
      client: OAuthClientMeta
      verifier: string
      redirectUri: string
      manualPromise: Promise<{ code: string; state: string }>
    },
  ): Promise<void> {
    const { target } = active
    let movedToTarget = false
    const isStale = () => active.cancelled || this.disposed || this.activeOp !== active
    try {
      const { code } = await Promise.race([active.listener.result, params.manualPromise])
      await active.listener.close()
      if (isStale()) return

      this.setAuth({
        phase: 'exchanging',
        method: 'browser',
        message: 'Авторизация получена. Обмен токенов и проверка адреса Google…',
        messageKey: 'rpc.auth.exchangingBrowser',
        accountId: target.id,
        startedAt: this.auth.startedAt,
      })

      const tokens = await exchangeCode({
        code,
        verifier: params.verifier,
        client: params.client,
        redirectUri: params.redirectUri,
        fetchImpl: this.fetchImpl,
        now: this.now,
        signal: active.abort.signal,
      })
      if (!tokens.refreshToken) {
        throw new Error('Google не вернул refresh_token. Повторите вход через браузер и подтвердите доступ.')
      }
      if (isStale()) return

      const email = await fetchVerifiedUserEmail(tokens.accessToken, this.fetchImpl, active.abort.signal)
      if (!email) {
        throw new Error('Google не подтвердил адрес аккаунта (verified_email). Войдите с подтверждённым адресом.')
      }
      if (isStale()) return

      if (target.kind === 'relogin') {
        this.syncFromDisk(true)
        if (!this.file.accounts.some((row) => row.id === target.id)) {
          await removePathQuietly(target.staging, this.log)
          return
        }
        assertReloginOwner(target, this.requireAccountKind(target.id, 'oauth'), email)
      }

      ensureAccountSubdirs(target.staging)
      markIsolationUnverified(target.staging)
      let updateCliStore = false
      const existingReady = target.kind === 'relogin' && hasVerifiedIsolatedSignIn(target.home)

      if (this.authDriver) {
        await writeRefreshTokenSeed(target.staging, tokens.refreshToken)
        if (isStale()) {
          await removePathQuietly(target.staging, this.log)
          return
        }
        const probe = await this.authDriver.probeAccountStatus({
          accountDir: target.staging,
          timeoutMs: 25_000,
          signal: active.abort.signal,
        })
        if (isStale()) {
          await removePathQuietly(target.staging, this.log)
          return
        }
        if (probe.signedIn && probe.authKind !== 'gateway' && snapshotIsolatedStoreFiles(target.staging).size > 0) {
          if (probe.email && probe.email.toLowerCase() !== email.toLowerCase()) {
            throw new Error('CLI не подтвердил адрес владельца карточки. Начните вход заново.')
          }
          updateCliStore = true
        } else if (!existingReady) {
          throw new Error(
            probe.error
              ? `Официальный agy не подтвердил вход для чата: ${probe.error}`
              : 'Официальный agy не записал изолированный вход для чата.',
          )
        }
      } else if (!existingReady) {
        this.requireAuthDriver()
      }

      await writeBrowserQuotaCredentials(target.staging, params.client, tokens)
      if (updateCliStore || target.kind === 'add') {
        clearIsolationUnverified(target.staging)
      }
      if (isStale()) {
        await removePathQuietly(target.staging, this.log)
        return
      }

      const autoActivated = await this.commitStagedAccount(
        target,
        email,
        { authKind: 'oauth' },
        isStale,
        () => {
          movedToTarget = true
        },
        false,
        { publishBrowserQuota: true, updateCliStore },
      )
      if (autoActivated === undefined) return

      if (this.activeOp === active) this.activeOp = undefined
      const doneMessageKey =
        target.kind === 'relogin'
          ? 'rpc.auth.browserReloginDone'
          : autoActivated
            ? 'rpc.auth.browserDoneActivated'
            : 'rpc.auth.browserDone'
      const doneMessage =
        target.kind === 'relogin'
          ? 'Браузерный вход OAuth для квот ACP обновлён.'
          : autoActivated
            ? 'Браузерный вход OAuth выполнен. Аккаунт и доступ к квотам ACP активны.'
            : 'Браузерный вход OAuth выполнен, доступ к квотам ACP сохранён.'
      this.setAuth({
        phase: 'done',
        method: 'browser',
        message: doneMessage,
        messageKey: doneMessageKey,
        accountId: target.id,
      })
      this.emitChange({ kind: 'login', accountId: target.id })
    } catch (error) {
      await active.listener.close().catch(() => undefined)
      const ownedLock = this.activeOp === active
      if (ownedLock) this.activeOp = undefined
      await removePathQuietly(target.staging, this.log)
      if (movedToTarget) await this.rollbackMovedTarget(target)
      if (active.cancelled || this.disposed || !ownedLock) return
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      this.setAuth({ phase: 'failed', method: 'browser', message, accountId: target.id })
      this.log?.warn?.('antigravity-acp: ошибка браузерного входа OAuth', message)
    }
  }

  private resolveRecordAuthKind(record: AccountRecord): AccountAuthKind {
    if (record.authKind) return record.authKind
    return readVerifiedGatewayConfig(resolveEffectiveAccountDir(record.dir)) ? 'gateway' : 'oauth'
  }

  /** Для старой карточки без адреса невозможно доказать, что история принадлежит новому входу. */
  private requireReloginOwner(id: string): void {
    if (!this.requireAccountKind(id, 'oauth').email) {
      throw new Error(
        'В карточке нет подтверждённого адреса. Чтобы сохранить прежнюю историю, добавьте отдельный аккаунт.',
      )
    }
  }

  private requireAccountKind(id: string, kind: AccountAuthKind): AccountRecord {
    const record = this.file.accounts.find((row) => row.id === id)
    if (!record || !isContainedDir(this.baseDir, record.dir)) throw new Error('账号不存在或已删除')
    if (this.resolveRecordAuthKind(record) !== kind) {
      throw new Error('不能在网关账号与 OAuth 账号之间切换认证类型，请新增独立账号')
    }
    return record
  }

  private parseGatewayImportInput(input: ImportGatewayConfigRequest): ParsedGatewayConfig & { statSig?: string } {
    if (input.source === 'host') {
      const host = readHostGatewayConfig(this.hostHomeDir)
      if (!host) {
        throw new Error('未在宿主机 ~/.gemini/config/config.json 检测到已启用的网关配置')
      }
      return host
    }
    if (input.source === 'json') {
      return parseGatewayConfigJsonText(input.configJson ?? '')
    }
    return buildManualGatewayConfig({
      url: input.url ?? '',
      apiKey: input.apiKey,
      wireProtocol: input.wireProtocol,
      defaultModelId: input.defaultModelId,
    })
  }

  /**
   * 原子更新已有网关账号的 `<accountDir>/.gemini/config/config.json` 与元数据，
   * 保留该账号目录下的对话历史（`conversations/*.db`）与设置，仅递增 revision 以优雅排空旧常驻 ACP 进程。
   */
  private applyGatewayConfigInPlace(
    accountId: string,
    parsed: ParsedGatewayConfig,
    metadata: AccountCommitMetadata,
  ): void {
    // 从最终校验到配置与账号元数据提交之间不让出事件循环，避免取消/删除插入写回窗口。
    const record = this.requireAccountKind(accountId, 'gateway')
    ensureAccountSubdirs(record.dir)
    writeAtomicJsonSync(userConfigPathOf(record.dir), parsed.config, 0o600)
    clearIsolationUnverified(record.dir)
    const oldDefaultAlias = record.gatewayHost ? `Gateway (${record.gatewayHost})` : undefined
    record.authKind = 'gateway'
    if (metadata.gatewayUrl) record.gatewayUrl = metadata.gatewayUrl
    if (metadata.gatewayHost) record.gatewayHost = metadata.gatewayHost
    if (metadata.autoSyncHostConfig !== undefined) record.autoSyncHostConfig = metadata.autoSyncHostConfig
    if (metadata.gatewayHost && (!record.alias || (oldDefaultAlias && record.alias === oldDefaultAlias))) {
      record.alias = `Gateway (${metadata.gatewayHost})`
    }
    delete record.email
    this.persist()
    this.revisions.set(accountId, (this.revisions.get(accountId) ?? 0) + 1)
  }

  /**
   * 统一的暂存目录提交事务（`finishLogin`、`importRefreshToken` 与 `importGatewayConfig` 共用）：
   * 返回 `boolean` 表示是否自动切换为当前账号；仅在 `throwOnCancel=false` 且被取消/删除时返回 `undefined`。
   */
  private async commitStagedAccount(
    target: LoginTarget,
    email: string | undefined,
    metadata: AccountCommitMetadata,
    isStale: () => boolean,
    onMoved: () => void,
    throwOnCancel: boolean,
    reloginOptions?: { publishBrowserQuota?: boolean; updateCliStore?: boolean },
  ): Promise<boolean | undefined> {
    const abortOrReturn = async (reason?: string): Promise<undefined> => {
      if (throwOnCancel) throw new Error(reason ?? (this.disposed ? '插件已停止，导入已取消' : '导入已取消'))
      await removePathQuietly(target.staging, this.log)
      if (reason) {
        if (this.activeOp?.target.id === target.id) this.activeOp = undefined
        this.setAuth({
          phase: 'cancelled',
          message: reason,
          messageKey: 'rpc.auth.targetRemovedCancelled',
          accountId: target.id,
        })
      }
      return undefined
    }

    if (target.kind === 'relogin') {
      this.syncFromDisk(true)
      if (!this.file.accounts.some((row) => row.id === target.id)) {
        return abortOrReturn('目标账号已删除，登录已取消')
      }
      assertReloginOwner(target, this.requireAccountKind(target.id, 'oauth'), email)
      const shouldUpdateCli = reloginOptions?.updateCliStore !== false
      const verifiedStore = shouldUpdateCli ? snapshotIsolatedStoreFiles(target.staging) : undefined
      await this.beforeReplaceOrRemoveAccountDir?.(target.id)
      if (isStale()) return abortOrReturn()
      this.syncFromDisk(true)
      if (!this.file.accounts.some((row) => row.id === target.id)) {
        return abortOrReturn('目标账号已删除，登录已取消')
      }
      // После ожидания старого ACP не уступаем управление до фиксации. Реестр и привязка владельца не меняются.
      assertReloginOwner(target, this.requireAccountKind(target.id, 'oauth'), email)
      publishRelogin(this.baseDir, target, verifiedStore, {
        publishBrowserQuota: reloginOptions?.publishBrowserQuota === true,
      })
      this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
      void removePathQuietly(target.staging, this.log)
      return false
    }

    await publishNewAccount(target)
    onMoved()
    if (isStale()) {
      await this.rollbackMovedTarget(target)
      return abortOrReturn()
    }

    const autoActivated = this.commitNewAccount(target, target.home, email, metadata)
    this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
    return autoActivated
  }

  private async rollbackMovedTarget(target: LoginTarget): Promise<void> {
    if (target.kind === 'add') await removePathQuietly(target.home, this.log)
  }

  private commitNewAccount(
    target: LoginTarget,
    dir: string,
    email: string | undefined,
    metadata: AccountCommitMetadata,
  ): boolean {
    this.syncFromDisk()
    const prevActiveId = this.activeRecordId()
    const prevActive = prevActiveId ? this.file.accounts.find((row) => row.id === prevActiveId) : undefined
    const activeReady = prevActive ? hasVerifiedIsolatedSignIn(prevActive.dir) : false
    const defaultAlias =
      metadata.authKind === 'gateway' && metadata.gatewayHost
        ? `Gateway (${metadata.gatewayHost})`
        : (email ?? `账号 ${this.file.accounts.length + 1}`)
    const record: AccountRecord = {
      id: target.id,
      alias: target.alias ?? defaultAlias,
      ...(email ? { email } : {}),
      authKind: metadata.authKind,
      ...(metadata.gatewayUrl ? { gatewayUrl: metadata.gatewayUrl } : {}),
      ...(metadata.gatewayHost ? { gatewayHost: metadata.gatewayHost } : {}),
      ...(metadata.autoSyncHostConfig !== undefined ? { autoSyncHostConfig: metadata.autoSyncHostConfig } : {}),
      dir,
      createdAt: this.now(),
    }
    this.file.accounts.push(record)
    this.knownIds.add(record.id)
    if (!activeReady) this.file.activeAccountId = record.id
    this.persist()
    return !activeReady
  }

  private async runBeforeReplaceOrRemoveAccountDir(accountId: string): Promise<void> {
    if (!this.beforeReplaceOrRemoveAccountDir) return
    try {
      await this.beforeReplaceOrRemoveAccountDir(accountId)
    } catch (error) {
      this.log?.warn?.(`antigravity-acp: 账号 ${accountId} 替换/删除前退位钩子执行失败`, error)
    }
  }

  private setAuth(next: AccountAuthView): void {
    this.auth = next
    if (this.authReset) {
      clearTimeout(this.authReset)
      this.authReset = undefined
    }
    if (next.phase === 'done' || next.phase === 'cancelled') {
      this.authReset = setTimeout(() => {
        if (this.auth === next) this.auth = { phase: 'idle' }
      }, AUTH_TERMINAL_RESET_MS)
      this.authReset.unref?.()
    }
    for (const listener of this.authListeners) {
      try {
        listener(next.accountId)
      } catch {
        /* изолируем подписчиков */
      }
    }
  }

  private readDiskSig(): string {
    try {
      const stat = statSync(accountsFilePath(this.baseDir))
      return `${stat.ino}:${stat.mtimeMs}:${stat.size}`
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'ENOENT' : `err:${this.now()}`
    }
  }

  private emitChange(event: AccountChangeEvent): void {
    try {
      this.onChange?.()
    } catch (error) {
      this.log?.warn?.('antigravity-acp: не удалось отправить уведомление об изменении аккаунта', error)
    }
    for (const listener of this.changeListeners) {
      try {
        listener(event)
      } catch {
        /* 订阅方异常不影响账号状态机 */
      }
    }
  }

  private syncFromDisk(requireCurrent = false): void {
    const sig = this.readDiskSig()
    if (!requireCurrent && sig === this.lastDiskSig) return
    try {
      const latest = loadAccountsFile(this.baseDir)
      this.file = latest
      this.lastDiskSig = sig
      for (const row of latest.accounts) this.knownIds.add(row.id)
    } catch (error) {
      if (requireCurrent) throw error
      this.log?.warn?.('antigravity-acp: 同步账号配置失败，继续沿用内存快照', error)
    }
  }

  private persist(): void {
    saveAccountsFile(this.baseDir, this.file, this.knownIds)
    this.lastDiskSig = this.readDiskSig()
  }

  private activeRecordId(): string | null {
    const id = this.file.activeAccountId
    if (id && this.file.accounts.some((row) => row.id === id)) return id
    const fallback = this.file.accounts.find((row) => hasVerifiedIsolatedSignIn(row.dir)) ?? this.file.accounts[0]
    return fallback?.id ?? null
  }
}
