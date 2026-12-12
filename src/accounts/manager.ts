/**
 * Менеджер изолированных профилей плагина: отдельный HOME и OAuth для каждой карточки.
 *
 * v1.0 直接暴露清晰领域方法（startLogin / submitCallback / cancelLogin / activate / remove），
 * 不再经过字符串 action 联合分发，统一依赖 `src/auth/`。
 */
import { copyFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  buildAuthorizeUrl,
  CallbackRejected,
  exchangeCode,
  fetchUserEmail,
  generatePkce,
  OAUTH_CALLBACK_PATH,
  parseManualCallback,
  refreshAccessToken,
  resolveOAuthClient,
  startCallbackListener,
} from '../auth/oauth-client.js'
import type { CallbackListener, OAuthClientMeta, TokenSet } from '../auth/oauth-client.js'
import {
  ACP_HOME_SUBPATH,
  ACP_TOKEN_FILENAME,
  CLI_TOKEN_SUBPATH,
  parseTokenState,
  writeAcpCredentialFiles,
  writeCliTokenFile,
} from '../auth/token-store.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { initializeAuthGuard } from '../auth/refresh-guard.js'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { publishNativeAdd, publishNativeRelogin, publishRelogin, SETTINGS_REL } from './credential-commit.js'
import { accountsFilePath } from './paths.js'
import { accountDirFor, isContainedDir, isValidAccountId, loadAccountsFile, saveAccountsFile } from './store.js'
import type { AccountsFile } from './store.js'
import {
  type AccountAuthView,
  type AccountView,
  type ResolvedAccount,
} from './types.js'

export interface AccountsSnapshot {
  accounts: AccountView[]
  activeAccountId: string
  auth: AccountAuthView
}

export interface AccountActionResult {
  snapshot: AccountsSnapshot
  message: string
}

export type NativeRelogin = (input: {
  home: string
  terminal: boolean
  noBrowser?: boolean
  signal: AbortSignal
  onDiagnostic: (event: string) => void
  onAuthUrl: (url: string) => void
  onCodePrompt?: (submit: (codeOrUrl: string) => void) => void
}) => Promise<{
  accessToken: string
  files: readonly string[]
  configOptions: SessionConfigOption[]
  assertCurrent?: () => void
}>

export interface AccountsManagerOptions {
  baseDir: string
  /** Проверяет наличие официального CLI или отдельного ACP-сервера перед запуском браузерной авторизации. */
  assertRuntimeAvailable?: () => Promise<void>
  resolveNativeRelogin?: () => Promise<NativeRelogin | undefined>
  onNativeConfirmed?: (accountId: string, configOptions: SessionConfigOption[]) => void
  now?: () => number
  randomId?: () => string
  fetchImpl?: typeof fetch
  resolveClient?: () => OAuthClientMeta
  writeCredentials?: (input: { home: string; client: OAuthClientMeta; tokens: TokenSet }) => Promise<void>
  openBrowser?: (url: string) => Promise<boolean>
  loginTimeoutMs?: number
  loginPort?: number
  onChange?: () => void
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

interface LoginTarget {
  kind: 'add' | 'relogin'
  id: string
  alias?: string
  email?: string
  home: string
}

interface ActiveLogin {
  target: LoginTarget
  verifier: string
  redirectUri: string
  listener: CallbackListener
  submit(raw: string): void
  cancel(): void
}

const AUTH_TERMINAL_RESET_MS = 15_000

/**
 * 从用户输入提取 refresh_token：支持裸 token 字符串、`refresh_token=...` 键值行，
 * 以及包含 `refresh_token` / `refreshToken`（含嵌套 `token.{...}`）的 JSON 文本。
 */
export function extractRefreshTokenInput(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Введите корректный refresh_token')
  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new Error('Некорректный формат JSON, не удалось разобрать refresh_token')
    }
    const state = parseTokenState(parsed)
    const camel = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as { refreshToken?: unknown }).refreshToken
      : undefined
    const token = state.refreshToken ?? (typeof camel === 'string' && camel.trim() ? camel.trim() : undefined)
    if (!token) throw new Error('В JSON не найдено поле refresh_token')
    return token
  }
  const kvMatch = /^refresh_token\s*[:=]\s*["']?([^\s"']+)["']?$/i.exec(trimmed)
  const candidate = kvMatch?.[1] ?? trimmed
  if (/\s/.test(candidate) || candidate.length < 8) {
    throw new Error('Некорректный формат refresh_token (вставьте сам токен или полный JSON)')
  }
  return candidate
}

export interface AccountChangeEvent {
  readonly kind: 'activate' | 'remove' | 'login'
  readonly accountId: string
  readonly previousAccountId?: string
}

export class AccountsManager {
  private file: AccountsFile
  private auth: AccountAuthView = { phase: 'idle' }
  private login: ActiveLogin | undefined
  private attempt?: LoginTarget
  private authReset?: ReturnType<typeof setTimeout>
  private nativeAbort?: AbortController
  private nativeSubmit?: (codeOrUrl: string) => void
  private readonly resolveNativeRelogin: AccountsManagerOptions['resolveNativeRelogin']
  private readonly onNativeConfirmed: AccountsManagerOptions['onNativeConfirmed']
  private readonly assertRuntimeAvailable: AccountsManagerOptions['assertRuntimeAvailable']
  private disposed = false
  private lastDiskSig: string | undefined
  private readonly revisions = new Map<string, number>()
  private readonly knownIds = new Set<string>()
  private readonly changeListeners = new Set<(event: AccountChangeEvent) => void>()
  private readonly baseDir: string
  private readonly now: () => number
  private readonly randomId: () => string
  private readonly fetchImpl: typeof fetch
  private readonly resolveClient: () => OAuthClientMeta
  private readonly writeCredentials: NonNullable<AccountsManagerOptions['writeCredentials']>
  private readonly openBrowser: AccountsManagerOptions['openBrowser']
  private readonly loginTimeoutMs: number
  private readonly loginPort: number | undefined
  private readonly onChange: (() => void) | undefined
  private readonly log: AccountsManagerOptions['log']

  constructor(options: AccountsManagerOptions) {
    this.baseDir = options.baseDir
    this.now = options.now ?? Date.now
    this.randomId = options.randomId ?? (() => `acc_${this.now()}_${randomBytes(4).toString('hex')}`)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.resolveClient = options.resolveClient ?? (() => resolveOAuthClient())
    this.writeCredentials = options.writeCredentials ?? (async ({ home, client, tokens }) => {
      await writeAcpCredentialFiles(home, client, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        ...(tokens.expiresAt === undefined ? {} : { expiry: new Date(tokens.expiresAt).toISOString() }),
      })
    })
    this.assertRuntimeAvailable = options.assertRuntimeAvailable
    this.resolveNativeRelogin = options.resolveNativeRelogin
    this.onNativeConfirmed = options.onNativeConfirmed
    this.openBrowser = options.openBrowser
    this.loginTimeoutMs = options.loginTimeoutMs ?? 300_000
    this.loginPort = options.loginPort
    this.onChange = options.onChange
    this.log = options.log
    this.file = loadAccountsFile(this.baseDir)
    this.lastDiskSig = this.readDiskSig()
    for (const row of this.file.accounts) this.knownIds.add(row.id)
  }

  /** 订阅账号激活、删除或重登事件（返回退订函数），供额度缓存等联动失效。 */
  subscribe(listener: (event: AccountChangeEvent) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  snapshot(): AccountsSnapshot {
    this.syncFromDisk()
    const activeId = this.activeRecordId()
    const isolated: AccountView[] = this.file.accounts.map((row) => ({
      id: row.id,
      alias: row.alias,
      ...(row.email ? { email: row.email } : {}),
      system: false,
      active: activeId === row.id,
      ready: row.dir ? this.tokenExists(row.dir) : false,
      createdAt: row.createdAt,
      ...(row.lastUsedAt === undefined ? {} : { lastUsedAt: row.lastUsedAt }),
    }))
    return {
      accounts: isolated,
      activeAccountId: activeId,
      auth: { ...this.auth },
    }
  }

  active(): ResolvedAccount | undefined {
    this.syncFromDisk()
    const id = this.activeRecordId()
    return this.resolve(id)
  }

  resolve(id: string): ResolvedAccount | undefined {
    this.syncFromDisk()
    const found = this.file.accounts.find((row) => row.id === id)
    if (!found || ![join(found.dir, SETTINGS_REL), join(found.dir, ...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME),
      join(found.dir, ...CLI_TOKEN_SUBPATH)].every(path => isContainedDir(this.baseDir, path))) return undefined
    return {
      id: found.id,
      alias: found.alias,
      system: false,
      home: found.dir,
      dir: found.dir,
      revision: this.revisions.get(found.id) ?? 0,
    }
  }

  async startLogin(input: { mode: 'add' | 'relogin'; id?: string; alias?: string; terminal?: boolean; noBrowser?: boolean }): Promise<AccountActionResult> {
    if (input.terminal && input.noBrowser) throw new Error('Нельзя одновременно выбрать вход через терминал и по коду CLI.')
    if ((input.terminal || input.noBrowser) && !this.resolveNativeRelogin) {
      throw new Error(input.noBrowser
        ? 'Вход по коду CLI требует активного официального CLI.'
        : 'Вход через терминал требует активного официального CLI.')
    }
    const target = this.beginAttempt(input)
    this.setAuth({ phase: 'preparing', mode: target.kind, message: 'Подготовка процесса авторизации…', accountId: target.id, startedAt: this.now() })
    if (this.resolveNativeRelogin) {
      try {
        const native = await this.resolveNativeRelogin()
        if (this.disposed || this.attempt !== target) throw new Error('Вход отменён.')
        if (input.terminal && !native) throw new Error('Вход через терминал требует активного официального CLI.')
        if (input.noBrowser && !native) throw new Error('Вход по коду CLI требует активного официального CLI.')
        if (native) {
          if (target.kind === 'relogin' && !target.email) throw new Error('На карточке нет адреса Google для проверки владельца.')
          const abort = new AbortController()
          this.nativeAbort = abort
          this.nativeSubmit = undefined
          const noBrowser = input.noBrowser === true
          const message = input.terminal
            ? 'Завершите вход в отдельном окне терминала на компьютере с DSH.'
            : noBrowser
              ? 'Подготовка ссылки авторизации официального CLI…'
              : 'Ожидание штатного входа Google через официальный CLI…'
          this.setAuth({ phase: 'waiting', mode: target.kind, manualCallback: noBrowser, message, accountId: target.id, startedAt: this.auth.startedAt })
          void this.finishNativeLogin(target, native, abort, input.terminal === true, noBrowser)
          return { snapshot: this.snapshot(), message }
        }
      } catch (error) {
        const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
        if (this.attempt === target) {
          this.attempt = undefined
          this.setAuth({ phase: 'failed', mode: target.kind, accountId: target.id, message })
        }
        throw new Error(message)
      }
    }
    if (this.assertRuntimeAvailable) {
      try {
        await this.assertRuntimeAvailable()
        if (this.disposed || this.attempt !== target) throw new Error('Вход отменён.')
      } catch (error) {
        const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
        if (this.attempt === target) {
          this.attempt = undefined
          this.setAuth({ phase: 'failed', mode: target.kind, accountId: target.id, message })
        }
        throw new Error(message)
      }
    }
    const pkce = generatePkce()
    const state = randomBytes(16).toString('hex')
    const client = this.resolveClient()

    let listener: CallbackListener
    try {
      listener = await startCallbackListener({
        expectedState: state,
        ...(this.loginPort === undefined ? {} : { port: this.loginPort }),
        timeoutMs: this.loginTimeoutMs,
      })
    } catch (error) {
      if (this.attempt !== target) throw new Error('Вход отменён.')
      this.attempt = undefined
      const message = error instanceof Error ? error.message : String(error)
      this.setAuth({ phase: 'failed', mode: target.kind, message: `Не удалось запустить локальный сервер обратного вызова: ${message}`, accountId: target.id })
      throw new Error(`Не удалось запустить локальный сервер обратного вызова: ${message}`)
    }

    if (this.disposed || this.attempt !== target) {
      void listener.result.catch(() => undefined)
      listener.cancel()
      await listener.close()
      throw new Error('Вход отменён.')
    }
    const redirectUri = `http://localhost:${listener.port}${OAUTH_CALLBACK_PATH}`
    const authUrl = buildAuthorizeUrl({ clientId: client.clientId, challenge: pkce.challenge, state, redirectUri })

    let manualResolve!: (code: string) => void
    const manualPromise = new Promise<{ code: string; state: string }>((resolve) => {
      manualResolve = (code) => resolve({ code, state })
    })

    const active: ActiveLogin = {
      target,
      verifier: pkce.verifier,
      redirectUri,
      listener,
      submit: (raw: string) => {
        const parsed = parseManualCallback(raw, state)
        if (!parsed.ok) throw new Error(parsed.reason)
        manualResolve(parsed.code)
      },
      cancel: () => {
        listener.cancel('Вход отменён')
      },
    }
    this.login = active

    void this.finishLogin(active, client, Promise.race([listener.result, manualPromise]))
    this.log?.info('antigravity-acp: initiator=user-login action=open-oauth-browser')
    const opened = await this.openBrowser?.(authUrl).catch(() => false)
    if (this.login !== active || this.auth.phase !== 'preparing') return { snapshot: this.snapshot(), message: this.auth.message ?? '' }
    this.setAuth({
      phase: 'waiting', mode: target.kind,
      message: opened
        ? 'Браузер открыт, завершите авторизацию Google на странице…'
        : 'Откройте ссылку авторизации в браузере; на сервере без браузера можно вставить URL обратного вызова вручную',
      authUrl,
      accountId: target.id,
      startedAt: this.auth.startedAt,
    })

    return {
      snapshot: this.snapshot(),
      message: this.auth.message ?? 'Ожидание авторизации в браузере…',
    }
  }

  submitCallback(callbackUrl: string): AccountActionResult {
    if (this.nativeSubmit) {
      const submit = this.nativeSubmit
      submit(callbackUrl)
      this.nativeSubmit = undefined
      this.setAuth({
        phase: 'exchanging',
        mode: this.attempt?.kind ?? this.auth.mode ?? 'relogin',
        accountId: this.auth.accountId,
        startedAt: this.auth.startedAt,
        ...(this.auth.diagnosticLog ? { diagnosticLog: this.auth.diagnosticLog } : {}),
        message: 'Код получен, выполняется обмен токенов и проверка официального CLI…',
      })
      return { snapshot: this.snapshot(), message: 'Код получен, выполняется проверка официального CLI…' }
    }
    if (this.nativeAbort) throw new Error('Официальный CLI сейчас не ожидает ввод кода авторизации')
    if (!this.login) throw new Error('Сейчас нет ожидающего завершения входа')
    this.login.submit(callbackUrl)
    return { snapshot: this.snapshot(), message: 'URL обратного вызова получен, завершается вход…' }
  }

  /**
   * 通过 refresh_token 直接新增或覆盖隔离账号：
   * 换取 access_token 校验有效性 → 拉取邮箱 → 0600 原子落盘 CLI & ACP 凭据 → 提交账号记录。
   */
  async importRefreshToken(input: {
    mode?: 'add' | 'relogin'
    id?: string
    alias?: string
    refreshToken: string
  }): Promise<AccountActionResult> {
    const refreshToken = extractRefreshTokenInput(input.refreshToken)
    const target = this.beginAttempt(input)
    this.setAuth({ phase: 'exchanging', mode: target.kind, message: 'Проверка refresh_token и получение сессии…', accountId: target.id, startedAt: this.now() })
    const client = this.resolveClient()

    try {
      const tokens = await refreshAccessToken({
        refreshToken,
        client,
        fetchImpl: this.fetchImpl,
        now: this.now,
      })
      if (this.disposed) throw new Error('Плагин остановлен, импорт отменён')

      const finalTokens: TokenSet = {
        ...tokens,
        refreshToken: tokens.refreshToken ?? refreshToken,
      }
      const email = await fetchUserEmail(finalTokens.accessToken, this.fetchImpl)

      await this.saveLogin(target, client, finalTokens, email)
      const doneMessage = this.auth.message ?? ''
      return { snapshot: this.snapshot(), message: doneMessage }
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      if (!this.disposed && this.attempt === target) {
        this.setAuth({ phase: 'failed', mode: target.kind, message, accountId: target.id })
        this.log?.warn?.('antigravity-acp: ошибка импорта refresh_token', message)
      }
      throw new Error(message)
    } finally {
      if (this.attempt === target) this.attempt = undefined
    }
  }

  async cancelLogin(): Promise<AccountActionResult> {
    const target = this.attempt
    if (!target) return { snapshot: this.snapshot(), message: 'Сейчас нет активного процесса входа' }
    const active = this.login
    this.attempt = undefined
    this.nativeSubmit = undefined
    this.nativeAbort?.abort()
    this.nativeAbort = undefined
    this.login = undefined
    this.setAuth({ phase: 'cancelled', mode: target.kind, message: 'Вход отменён', accountId: target.id })
    active?.cancel()
    await active?.listener.close().catch(() => undefined)
    return { snapshot: this.snapshot(), message: 'Вход отменён' }
  }

  activate(id: string): AccountActionResult {
    this.syncFromDisk()
    const record = this.file.accounts.find(row => row.id === id)
    if (!record) throw new Error('Аккаунт не найден или был удалён')
    const previousAccountId = this.activeRecordId()
    record.lastUsedAt = this.now()
    this.file.activeAccountId = id
    this.persist()
    this.emitChange({
      kind: 'activate',
      accountId: id,
      ...(previousAccountId && previousAccountId !== id ? { previousAccountId } : {}),
    })
    return { snapshot: this.snapshot(), message: 'Текущий аккаунт переключён (применится при следующем подключении)' }
  }

  async remove(id: string): Promise<AccountActionResult> {
    if (this.attempt?.id === id) await this.cancelLogin()
    this.syncFromDisk()
    const index = this.file.accounts.findIndex(row => row.id === id)
    if (index < 0) throw new Error('Аккаунт не найден или был удалён')
    const [removed] = this.file.accounts.splice(index, 1)
    if (this.file.activeAccountId === id) {
      this.file.activeAccountId = this.file.accounts[0]?.id
    }
    this.persist()
    this.revisions.delete(id)
    if (removed && isContainedDir(this.baseDir, removed.dir)) {
      await rm(removed.dir, { recursive: true, force: true }).catch(() => undefined)
    }
    this.emitChange({ kind: 'remove', accountId: id })
    return { snapshot: this.snapshot(), message: `Аккаунт «${removed?.alias ?? id}» удалён` }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.attempt = undefined
    this.nativeSubmit = undefined
    this.nativeAbort?.abort()
    this.nativeAbort = undefined
    if (this.authReset) { clearTimeout(this.authReset); this.authReset = undefined }
    const active = this.login
    this.login = undefined
    if (active) {
      active.cancel()
      await active.listener.close().catch(() => undefined)
    }
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  // Запускает CLI только в чистом HOME, проверяет владельца и публикует подтверждённое состояние без выдачи standalone credentials.
  private async finishNativeLogin(target: LoginTarget, login: NativeRelogin, abort: AbortController, terminal: boolean, noBrowser: boolean): Promise<void> {
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(this.loginTimeoutMs)])
    const active = () => !this.disposed && this.attempt === target && !signal.aborted
    const verify = () => { if (!active()) throw new Error('Вход отменён или истекло время ожидания.') }
    const diagnosticLog: string[] = []
    const started = Date.now()
    // В журнал попадают только собственные диагностические события, не сырой вывод процесса.
    const record = (event: string) => {
      if (this.disposed || this.attempt !== target) return
      diagnosticLog.push(`+${Date.now() - started} мс  ${event}`.slice(0, 512))
      if (diagnosticLog.length > 64) diagnosticLog.shift()
      this.setAuth({ ...this.auth, diagnosticLog: [...diagnosticLog] })
    }
    let stage: string | undefined
    try {
      record('Подготовка временного профиля официального CLI.')
      stage = await mkdtemp(join(this.baseDir, '.native-login-'))
      verify()
      const result = await login({
        home: stage,
        signal,
        terminal,
        noBrowser,
        onDiagnostic: record,
        onCodePrompt: submit => {
          if (active()) this.nativeSubmit = submit
        },
        onAuthUrl: url => {
          if (!active()) return
          this.setAuth({
            ...this.auth,
            phase: 'waiting',
            authUrl: url,
            ...(noBrowser ? {
              manualCallback: true,
              message: 'Откройте ссылку в браузере, войдите в Google и вставьте полученный код авторизации или URL обратного вызова.',
            } : {}),
          })
        },
      })
      verify()
      this.nativeSubmit = undefined
      record('Проверка адреса Google для карточки.')
      this.setAuth({ phase: 'exchanging', mode: target.kind, accountId: target.id, diagnosticLog: [...diagnosticLog], message: 'Проверка адреса Google…' })
      const email = await fetchUserEmail(result.accessToken, (url, init) => this.fetchImpl(url, {
        ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
      }))
      verify()
      this.syncFromDisk()
      if (target.kind === 'relogin') {
        const currentCard = this.file.accounts.find(row => row.id === target.id)
        if (!currentCard || currentCard.dir !== target.home || currentCard.email?.toLowerCase() !== target.email?.toLowerCase()) {
          throw new Error('Карточка изменилась. Начните вход заново.')
        }
        if (!email) throw new Error('Google не подтвердил адрес аккаунта.')
        if (email.toLowerCase() !== target.email?.toLowerCase()) throw new Error('Выбран другой аккаунт Google. Войдите с адресом, указанным на карточке.')
        result.assertCurrent?.()
        publishNativeRelogin(this.baseDir, target.home, stage, result.files, () => this.persist())
        this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
      } else {
        const before = this.file
        if (!isContainedDir(this.baseDir, target.home) || before.accounts.some(row => row.id === target.id) || existsSync(target.home)) {
          throw new Error('Карточка изменилась. Начните вход заново.')
        }
        result.assertCurrent?.()
        const next = {
          ...before,
          accounts: [...before.accounts, {
            id: target.id,
            dir: target.home,
            alias: this.nextAlias(before.accounts, target.alias),
            createdAt: this.now(),
            ...(email ? { email } : {}),
          }],
          activeAccountId: this.activeRecordId() || target.id,
        }
        publishNativeAdd(this.baseDir, target.home, stage, result.files, () => saveAccountsFile(this.baseDir, next, this.knownIds))
        this.file = next
        this.lastDiskSig = this.readDiskSig()
        this.knownIds.add(target.id)
        this.revisions.set(target.id, (this.revisions.get(target.id) ?? 0) + 1)
      }
      // Уведомления происходят после фиксации: сбой подписчика не должен выдавать уже состоявшийся вход за отказ.
      try { this.emitChange({ kind: 'login', accountId: target.id }) }
      catch { this.log?.warn?.('antigravity-acp: не удалось уведомить о смене профиля CLI') }
      let message = 'Вход подтверждён официальным CLI; каталог моделей получен.'
      try { this.onNativeConfirmed?.(target.id, result.configOptions) }
      catch { message = 'Вход подтверждён официальным CLI. Обновите каталог моделей.' }
      record('Профиль CLI сохранён.')
      this.setAuth({ phase: 'done', mode: target.kind, accountId: target.id, diagnosticLog: [...diagnosticLog], message })
    } catch (error) {
      if (!this.disposed && this.attempt === target) this.setAuth({ phase: 'failed', mode: target.kind, accountId: target.id, diagnosticLog: [...diagnosticLog],
        message: redactSensitiveText(error instanceof Error ? error.message : 'Не удалось завершить вход CLI.') })
    } finally {
      if (this.nativeAbort === abort) {
        this.nativeAbort = undefined
        this.nativeSubmit = undefined
      }
      if (this.attempt === target) this.attempt = undefined
      if (stage) await rm(stage, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private async finishLogin(
    active: ActiveLogin,
    client: OAuthClientMeta,
    callbackPromise: Promise<{ code: string; state: string }>,
  ): Promise<void> {
    const { target, verifier, redirectUri } = active
    try {
      const callback = await callbackPromise
      await active.listener.close().catch(() => undefined)
      if (this.login !== active || this.disposed) return

      this.setAuth({ phase: 'exchanging', mode: target.kind, message: 'Авторизация получена, выполняется обмен токенов…', accountId: target.id, startedAt: this.auth.startedAt })
      const tokens = await exchangeCode({
        code: callback.code,
        verifier,
        client,
        fetchImpl: this.fetchImpl,
        redirectUri,
        now: this.now,
      })
      if (this.login !== active || this.disposed) return
      if (!tokens.refreshToken) {
        throw new Error('Google не вернул refresh_token; повторите авторизацию и подтвердите доступ (consent)')
      }
      const email = await fetchUserEmail(tokens.accessToken, this.fetchImpl)

      await this.saveLogin(target, client, tokens, email)
    } catch (error) {
      await active.listener.close().catch(() => undefined)
      if (this.disposed || this.attempt !== target) return
      if (error instanceof CallbackRejected && error.reason === 'cancelled') return
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      this.setAuth({ phase: 'failed', mode: target.kind, message, accountId: target.id })
      this.log?.warn?.('antigravity-acp: ошибка авторизации', message)
    } finally {
      if (this.login === active) this.login = undefined
      if (this.attempt === target) this.attempt = undefined
    }
  }

  // Фиксирует адресата до первого await: вторая попытка не может занять чужой callback.
  private beginAttempt(input: { mode?: 'add' | 'relogin'; id?: string; alias?: string }): LoginTarget {
    if (this.disposed) throw new Error('Сервис аккаунтов выгружен')
    if (this.attempt) throw new Error('Процесс входа уже выполняется; сначала завершите или отмените текущий вход')
    this.syncFromDisk()
    if (input.mode === 'relogin') {
      const record = this.file.accounts.find(row => row.id === input.id?.trim())
      if (!record || !this.resolve(record.id)) throw new Error('Аккаунт не найден или был удалён')
      return this.attempt = { kind: 'relogin', id: record.id, alias: record.alias, home: record.dir, email: record.email }
    }
    const id = this.randomId()
    if (!isValidAccountId(id)) throw new Error('Сгенерированный идентификатор аккаунта некорректен')
    const home = accountDirFor(this.baseDir, id)
    if (this.resolve(id) || existsSync(home)) throw new Error('Каталог этого аккаунта уже существует.')
    return this.attempt = { kind: 'add', id, alias: input.alias?.trim().slice(0, 80), home }
  }

  // Готовит файлы вне рабочей карточки; только полностью завершённая авторизация меняет её ревизию.
  private async saveLogin(target: LoginTarget, client: OAuthClientMeta, tokens: TokenSet, email?: string): Promise<void> {
    const verify = () => {
      if (this.attempt !== target || this.disposed) throw new Error('Вход отменён.')
      this.syncFromDisk()
      const current = this.file.accounts.find(row => row.id === target.id)
      if (!isContainedDir(this.baseDir, target.home) || (target.kind === 'relogin'
        ? current?.dir !== target.home : current || existsSync(target.home))) throw new Error('Карточка изменилась. Начните вход заново.')
      const expectedEmail = current?.email || target.email
      if (expectedEmail && !email) throw new Error('Google не подтвердил адрес аккаунта. Повторите вход с этой карточки.')
      if (expectedEmail && email?.toLowerCase() !== expectedEmail.toLowerCase()) {
        throw new Error('Выбран другой аккаунт Google. Войдите с адресом, указанным на карточке.')
      }
    }
    verify()
    await mkdir(this.baseDir, { recursive: true, mode: 0o700 })
    const stage = await mkdtemp(join(this.baseDir, '.staging-'))
    try {
      const settings = join(target.home, SETTINGS_REL)
      if (target.kind === 'relogin' && existsSync(settings)) {
        if (!isContainedDir(this.baseDir, settings)) throw new Error('Недопустимый путь настроек профиля.')
        mkdirSync(dirname(join(stage, SETTINGS_REL)), { recursive: true, mode: 0o700 })
        copyFileSync(settings, join(stage, SETTINGS_REL))
      }
      await writeCliTokenFile(stage, tokens)
      await this.writeCredentials({ home: stage, client, tokens })
      await initializeAuthGuard(stage)
      verify()
      const { id, home } = target
      const before = this.file
      const accounts = target.kind === 'add' ? [...before.accounts, {
        id, dir: home, alias: this.nextAlias(before.accounts, target.alias), createdAt: this.now(), ...(email ? { email } : {}),
      }] : before.accounts.map(row => row.id === id && email ? { ...row, email } : row)
      const next = { ...before, accounts, activeAccountId: this.activeRecordId() || id }
      const persist = () => saveAccountsFile(this.baseDir, next, this.knownIds)
      if (target.kind === 'add') {
        renameSync(stage, home)
        try { persist() } catch (error) { renameSync(home, stage); throw error }
      } else publishRelogin(this.baseDir, home, stage, persist)
      this.file = next
      this.lastDiskSig = this.readDiskSig()
      this.knownIds.add(id)
      this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1)
      this.setAuth({ phase: 'done', mode: target.kind, accountId: id })
      this.emitChange({ kind: 'login', accountId: id })
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private nextAlias(accounts: readonly { alias: string }[], preferred?: string): string {
    if (preferred) return preferred
    const numbers = new Set(accounts.map(row => /^(?:账号|Аккаунт|Account) (\d+)$/i.exec(row.alias)?.[1]))
    let number = 1
    while (numbers.has(String(number))) number++
    return `Аккаунт ${number}`
  }

  private setAuth(next: AccountAuthView): void {
    this.auth = next
    if (this.authReset) { clearTimeout(this.authReset); this.authReset = undefined }
    if (next.phase === 'done' || next.phase === 'cancelled') {
      this.authReset = setTimeout(() => {
        if (this.auth === next) this.auth = { phase: 'idle' }
      }, AUTH_TERMINAL_RESET_MS)
      this.authReset.unref?.()
    }
  }

  private readDiskSig(): string {
    try {
      const stat = statSync(accountsFilePath(this.baseDir))
      return `${stat.ino}:${stat.mtimeMs}:${stat.size}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'ENOENT'
      return `err:${this.now()}`
    }
  }

  private emitChange(event: AccountChangeEvent): void {
    this.onChange?.()
    for (const listener of this.changeListeners) {
      try { listener(event) } catch { /* ошибка подписчика не влияет на конечный автомат аккаунтов */ }
    }
  }

  private syncFromDisk(): void {
    const sig = this.readDiskSig()
    if (sig === this.lastDiskSig) return
    try {
      const latest = loadAccountsFile(this.baseDir)
      this.file = latest
      this.lastDiskSig = sig
      for (const row of latest.accounts) this.knownIds.add(row.id)
    } catch {
      // 保留内存快照，避免瞬时读盘失败打断运行。
    }
  }

  private persist(): void {
    saveAccountsFile(this.baseDir, this.file, this.knownIds)
    this.lastDiskSig = this.readDiskSig()
  }

  private activeRecordId(): string {
    const id = this.file.activeAccountId
    if (id && this.file.accounts.some(row => row.id === id)) return id
    return this.file.accounts[0]?.id ?? ''
  }

  private tokenExists(home: string): boolean {
    return [join(home, ...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME), join(home, ...CLI_TOKEN_SUBPATH), join(home, '.native-cli', ...CLI_TOKEN_SUBPATH)]
      .some(path => isContainedDir(this.baseDir, path) && existsSync(path))
  }

}
