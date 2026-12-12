/**
 * Web Client 侧 `remote.antigravity` 挂载与调用封装。
 *
 * 复用 `src/shared/rpc-contract.ts` 的唯一契约（不再手写第二份 codec），
 * 通过短轮询等待已挂载的贡献型 remote 服务就绪（绝不把 `remote.antigravity` 写进 inject）。
 */
import {
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  PACKAGE_NAME,
  PROVIDER_ID,
  REMOTE_SERVICE_NAME,
} from '../shared/rpc-contract.js'
import type {
  AccountIdRequest,
  AccountView,
  AccountsResult,
  ImportRefreshTokenRequest,
  InstallCliResult,
  ListModelsRequest,
  ModelsResult,
  QuotaSnapshot,
  ReadQuotaRequest,
  StartLoginRequest,
  SubmitCallbackRequest,
} from '../shared/rpc-contract.js'

export interface RemoteEnvelope<T> {
  ok: boolean
  value?: T
  error?: { message?: string }
}

export function unwrapEnvelope<T>(result: T | RemoteEnvelope<T>): T {
  if (result && typeof result === 'object' && 'ok' in result) {
    const env = result as RemoteEnvelope<T>
    if (env.ok) return env.value as T
    throw new Error(env.error?.message || 'Неизвестная ошибка')
  }
  return result as T
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    Promise.resolve(promise),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export interface ClientContextLike {
  get?(name: string): unknown
  remote?: {
    $mount?(spec: { package: string; descriptors: unknown[] }): () => void
    $on?(event: string, listener: (ns?: string) => void): () => void
    settings?: {
      describe(): Promise<unknown>
      mutate(entryId: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>, revision: number): Promise<unknown>
    }
    llm?: {
      listProviders?(): Promise<unknown>
    }
  }
}

interface RawRemoteFace {
  readQuota?(req?: ReadQuotaRequest): Promise<unknown>
  listModels?(req?: ListModelsRequest): Promise<unknown>
  listAccounts?(): Promise<unknown>
  startAccountLogin?(req: StartLoginRequest): Promise<unknown>
  importAccountRefreshToken?(req: ImportRefreshTokenRequest): Promise<unknown>
  submitAccountCallback?(req: SubmitCallbackRequest): Promise<unknown>
  cancelAccountLogin?(): Promise<unknown>
  activateAccount?(req: AccountIdRequest): Promise<unknown>
  removeAccount?(req: AccountIdRequest): Promise<unknown>
  installCli?(): Promise<unknown>
}

export interface ActiveAccountSummary {
  readonly id: string
  readonly alias: string
  readonly email?: string
  readonly duplicateEmailLocalPart?: boolean
}

export interface CurrentQuotaSnapshot extends QuotaSnapshot {
  readonly account?: ActiveAccountSummary
}

export interface AntigravityClientApi {
  /** 读取当前账号额度并广播给额度药丸。 */
  readCurrentQuota(req?: Omit<ReadQuotaRequest, 'accountId'>): Promise<CurrentQuotaSnapshot | null>
  /** 读取指定账号额度（不广播给药丸，用于设置页逐账号卡片）。 */
  readAccountQuota(accountId: string, force?: boolean): Promise<QuotaSnapshot>
  /** 订阅当前账号最新额度（药丸用）。 */
  subscribeCurrentQuota(listener: (snapshot: CurrentQuotaSnapshot) => void): () => void
  /** 账号切换/登录/删除后通知药丸重新取数。 */
  notifyAccountChanged(): void
  subscribeAccountChanged(listener: () => void): () => void
  /** Подписывается на события хоста (`llm/models-updated`) для live-синхронизации смены аккаунта. */
  connectHostSync(): () => void

  listModels(force?: boolean): Promise<ModelsResult>
  listAccounts(): Promise<AccountsResult>
  startAccountLogin(req: StartLoginRequest): Promise<AccountsResult>
  importAccountRefreshToken(req: ImportRefreshTokenRequest): Promise<AccountsResult>
  submitAccountCallback(callbackUrl: string): Promise<AccountsResult>
  cancelAccountLogin(): Promise<AccountsResult>
  activateAccount(id: string): Promise<AccountsResult>
  removeAccount(id: string): Promise<AccountsResult>
  installCli(): Promise<InstallCliResult>
}

const REMOTE_KEY = `remote.${REMOTE_SERVICE_NAME}`
const MOUNT_WAIT_MS = 20_000
const CALL_TIMEOUT_MS = 45_000

async function waitForRemoteFace(ctx: ClientContextLike): Promise<RawRemoteFace> {
  const deadline = Date.now() + MOUNT_WAIT_MS
  for (;;) {
    const face = ctx.get?.(REMOTE_KEY) as RawRemoteFace | undefined
    if (face && typeof face.readQuota === 'function') return face
    if (Date.now() >= deadline) {
      throw new Error(`Служба хоста ${REMOTE_KEY} не готова; убедитесь, что Host-плагин включён и версии совпадают`)
    }
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
}

/** 挂载 `remote.antigravity` 客户端描述符（每包仅执行一次）。 */
export function mountAntigravityRemote(ctx: ClientContextLike): () => void {
  if (typeof ctx.remote?.$mount !== 'function') return () => undefined
  return ctx.remote.$mount({
    package: PACKAGE_NAME,
    descriptors: [...ANTIGRAVITY_REMOTE_INVOCATIONS],
  })
}

function summarizeActiveAccount(accounts: readonly AccountView[], account: AccountView): ActiveAccountSummary {
  const email = account.email?.trim()
  const localPart = email && email.includes('@') ? email.slice(0, email.indexOf('@')).toLowerCase() : undefined
  const duplicateEmailLocalPart = localPart !== undefined && accounts.some((row) => {
    if (row.system || row.id === account.id || !row.email) return false
    const other = row.email.trim()
    const at = other.indexOf('@')
    if (at <= 0) return false
    return other.slice(0, at).toLowerCase() === localPart && other.toLowerCase() !== email!.toLowerCase()
  })
  return {
    id: account.id,
    alias: account.alias,
    ...(email ? { email } : {}),
    ...(duplicateEmailLocalPart ? { duplicateEmailLocalPart: true } : {}),
  }
}

export function createAntigravityClientApi(ctx: ClientContextLike): AntigravityClientApi {
  const quotaListeners = new Set<(snapshot: CurrentQuotaSnapshot) => void>()
  const accountListeners = new Set<() => void>()
  let accountVersion = 0
  let lastKnownActiveAccountId: string | undefined

  const call = async <T>(
    invoke: (face: RawRemoteFace) => Promise<unknown> | undefined,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<T> => {
    const face = await waitForRemoteFace(ctx)
    const raw = invoke(face)
    if (!raw) throw new Error('Удалённый метод недоступен')
    return unwrapEnvelope<T>(await withTimeout(raw, timeoutMs, 'Таймаут запроса к Host; повторите попытку позже') as T | RemoteEnvelope<T>)
  }

  const callAccountAction = async (invoke: (face: RawRemoteFace) => Promise<unknown> | undefined): Promise<AccountsResult> => {
    const result = await call<AccountsResult>(invoke)
    lastKnownActiveAccountId = result.activeAccountId
    return result
  }

  return {
    async readCurrentQuota(req) {
      // Не запрашиваем квоту без ID: старые хосты в этом случае используют системный CLI.
      const version = accountVersion
      const { accounts, activeAccountId } = await callAccountAction((face) => face.listAccounts?.())
      const account = accounts.find(row => row.id === activeAccountId && !row.system)
      if (!account || version !== accountVersion) return null
      const summary = summarizeActiveAccount(accounts, account)
      if (!account.ready) return {
        status: 'error',
        groups: [],
        updatedAt: new Date().toISOString(),
        account: summary,
        error: { code: 'token-missing', message: 'Нажмите «Войти заново» на активной карточке в настройках Antigravity ACP.' },
      }
      const snapshot = await call<QuotaSnapshot>((face) => face.readQuota?.({ ...req, accountId: account.id }))
      if (version !== accountVersion) return null
      const enriched: CurrentQuotaSnapshot = { ...snapshot, account: summary }
      if (enriched.status === 'ok') {
        for (const listener of quotaListeners) listener(enriched)
      }
      return enriched
    },
    async readAccountQuota(accountId, force = false) {
      return call<QuotaSnapshot>((face) => face.readQuota?.({ accountId, force }))
    },
    subscribeCurrentQuota(listener) {
      quotaListeners.add(listener)
      return () => { quotaListeners.delete(listener) }
    },
    notifyAccountChanged() {
      accountVersion++
      for (const listener of accountListeners) listener()
    },
    subscribeAccountChanged(listener) {
      accountListeners.add(listener)
      return () => { accountListeners.delete(listener) }
    },
    connectHostSync() {
      if (typeof ctx.remote?.$on !== 'function') return () => undefined
      let checking = false
      let rerun = false
      const sync = async () => {
        if (checking) {
          rerun = true
          return
        }
        checking = true
        try {
          do {
            rerun = false
            const result = await call<AccountsResult>((face) => face.listAccounts?.())
            const prev = lastKnownActiveAccountId
            lastKnownActiveAccountId = result.activeAccountId
            if (prev !== undefined && result.activeAccountId !== prev) {
              accountVersion++
              for (const listener of accountListeners) listener()
            }
          } while (rerun)
        } catch {
          // Игнорируем временный сбой фоновой проверки активного аккаунта
        } finally {
          checking = false
        }
      }
      const off = ctx.remote.$on('llm/models-updated', (providerId) => {
        if (providerId !== undefined && providerId !== PROVIDER_ID) return
        if (accountListeners.size === 0) return
        void sync()
      })
      return () => {
        if (typeof off === 'function') off()
      }
    },
    listModels: (force = false) => call<ModelsResult>((face) => face.listModels?.({ force })),
    listAccounts: () => callAccountAction((face) => face.listAccounts?.()),
    startAccountLogin: (req) => callAccountAction((face) => face.startAccountLogin?.(req)),
    importAccountRefreshToken: (req) => callAccountAction((face) => face.importAccountRefreshToken?.(req)),
    submitAccountCallback: (callbackUrl) => callAccountAction((face) => face.submitAccountCallback?.({ callbackUrl })),
    cancelAccountLogin: () => callAccountAction((face) => face.cancelAccountLogin?.()),
    activateAccount: (id) => callAccountAction((face) => face.activateAccount?.({ id })),
    removeAccount: (id) => callAccountAction((face) => face.removeAccount?.({ id })),
    installCli: () => call<InstallCliResult>((face) => face.installCli?.(), 180_000),
  }
}
