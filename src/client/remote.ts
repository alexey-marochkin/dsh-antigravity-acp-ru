import type { ClientRemote } from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-settings-controller/remote'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-settings/types'
import type { RemoteResult, TypertClientRemote } from '@deepseek-ai/dsh-typert-protocol'
/**
 * Web Client 侧 `remote:antigravity` 挂载、一元 RPC 调用与 `watchEvents` 实时事件流封装。
 *
 * 复用 `src/shared/rpc-contract.ts` 的唯一契约；绝不把 `remote:antigravity` 写进插件 `inject`。
 */
import { isRecord } from '../shared/guards.js'
import {
  type AccountsResult,
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  type AntigravityEvent,
  type AntigravityRawRemoteFace,
  type ImportGatewayConfigRequest,
  type ImportRefreshTokenRequest,
  type InstallCliResult,
  isMatchingSettingsNamespaceId,
  type ModelsResult,
  matchSettingsNamespace,
  normalizeQuotaPillPlacement,
  normalizeQuotaPillStyle,
  PACKAGE_NAME,
  parseAntigravityEvent,
  type QuotaPillPlacement,
  type QuotaPillStyle,
  type QuotaSnapshot,
  quotaAccessLost,
  type ReadQuotaRequest,
  type StartLoginRequest,
  type StorageMaintenanceAction,
  type StorageStatsResult,
} from '../shared/rpc-contract.js'
import { type ClientLocaleServiceLike, resolveClientTranslator, resolveLocalizedError } from './i18n.js'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteNamespaceMap {
    antigravity: AntigravityRawRemoteFace
  }
}

export function unwrapEnvelope<T>(result: RemoteResult<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: () => string, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  return Promise.race([
    Promise.resolve(promise),
    new Promise<never>((_resolve, reject) => {
      cancel = () => reject(signal?.reason)
      if (signal?.aborted) return cancel()
      signal?.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(() => reject(new Error(message())), ms)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
    if (cancel) signal?.removeEventListener('abort', cancel)
  })
}

// Остановка подписки снимает также таймеры повторных попыток, не дожидаясь их срабатывания.
function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    if (signal.aborted) done()
    else signal.addEventListener('abort', done, { once: true })
  })
}

export type SettingsMutationOp = SettingsPathOpView

export interface ClientMountContext {
  remote: Pick<TypertClientRemote, '$mount'>
}

export type SettingsRemote = Pick<ClientRemote, '$on'> & {
  settings: Pick<ClientRemote['settings'], 'describe' | 'mutate'>
}

export interface QuotaPillSettings {
  showComposerQuota: boolean
  quotaPillPlacement: QuotaPillPlacement
  quotaPillStyle: QuotaPillStyle
}

/** Не переносим в плашку весь документ настроек, в частности адрес прокси. */
export function extractQuotaPillSettings(value: unknown): QuotaPillSettings {
  const fields = isRecord(value) ? value : {}
  return {
    showComposerQuota: fields.showComposerQuota !== false,
    quotaPillPlacement: normalizeQuotaPillPlacement(fields.quotaPillPlacement),
    quotaPillStyle: normalizeQuotaPillStyle(fields.quotaPillStyle),
  }
}

export interface ActiveAccountSummary {
  readonly id: string
  readonly alias: string
  readonly email?: string
  readonly duplicateEmailLocalPart: boolean
}

/** Отличаем одинаковые имена ящиков в разных доменах, не сохраняя список всех аккаунтов. */
function summarizeActiveAccount({ accounts, activeAccountId }: AccountsResult): ActiveAccountSummary | undefined {
  const account = accounts.find(({ id }) => id === activeAccountId)
  if (!account) return undefined
  const email = account.email?.trim()
  const localPart = email?.toLowerCase().split('@')[0]
  const duplicateEmailLocalPart = Boolean(
    localPart &&
      accounts.some((row) => row.id !== account.id && row.email?.trim().toLowerCase().startsWith(`${localPart}@`)),
  )
  return { id: account.id, alias: account.alias, email, duplicateEmailLocalPart }
}

export interface AntigravityClientApi {
  readCurrentQuota(req?: Omit<ReadQuotaRequest, 'accountId'>): Promise<QuotaSnapshot>
  readAccountQuota(accountId: string, force?: boolean): Promise<QuotaSnapshot>
  getCachedCurrentQuota(): QuotaSnapshot | null
  getCachedAccountQuota(accountId: string): QuotaSnapshot | null
  subscribeCurrentQuota(listener: (snapshot: QuotaSnapshot) => void): () => void
  subscribeAccountQuota(accountId: string, listener: (snapshot: QuotaSnapshot) => void): () => void
  notifyAccountChanged(options?: { invalidate?: boolean }): void
  subscribeAccountChanged(listener: () => void): () => void
  subscribeHostEvents(listener: (event: AntigravityEvent) => void): () => void
  /** 启动 Host `watchEvents` 流订阅（自动重连，由 Cordis 子作用域卸载时取消）。 */
  startEventStream(): () => void
  /** 当前 `watchEvents` 实时事件流是否处于已连接状态。 */
  isEventStreamConnected(): boolean
  /** 订阅 `watchEvents` 断线重连成功事件（供 UI 在宿主重启恢复后静默重同步 SWR 快照）。 */
  subscribeStreamReconnected(listener: () => void): () => void
  getQuotaPillSettings(): QuotaPillSettings | undefined
  setQuotaPillSettings(patch: Partial<QuotaPillSettings>): void
  subscribeQuotaPillSettings(listener: () => void, remote?: SettingsRemote): () => void
  getActiveAccount(): ActiveAccountSummary | undefined
  subscribeActiveAccount(listener: () => void): () => void

  listModels(force?: boolean): Promise<ModelsResult>
  listAccounts(): Promise<AccountsResult>
  startAccountLogin(req: StartLoginRequest): Promise<AccountsResult>
  importAccountRefreshToken(req: ImportRefreshTokenRequest): Promise<AccountsResult>
  importAccountGateway(req: ImportGatewayConfigRequest): Promise<AccountsResult>
  syncAccountHostGateway(id: string): Promise<AccountsResult>
  setAccountAutoSync(id: string, enabled: boolean): Promise<AccountsResult>
  submitAccountCallback(callbackUrl: string): Promise<AccountsResult>
  cancelAccountLogin(): Promise<AccountsResult>
  activateAccount(id: string): Promise<AccountsResult>
  removeAccount(id: string): Promise<AccountsResult>
  installCli(): Promise<InstallCliResult>
  getStorageStats(): Promise<StorageStatsResult>
  maintainStorage(action: StorageMaintenanceAction, expectedAccountId: string): Promise<StorageStatsResult>
}

const CALL_TIMEOUT_MS = 35_000
/**
 * 客户端等待 `installCli` RPC 的总超时上限（16.5 分钟）。
 * 必须严格大于宿主侧 `AGY_CLI_INSTALL_TIMEOUT_MS`（60s manifest）+ `AGY_CLI_DOWNLOAD_TIMEOUT_MS`（15m 下载）
 * 与 Windows Defender 重命名重试余量，避免 333 MB 未压缩 Windows `.exe` 在慢网下被客户端提前误报超时。
 */
export const INSTALL_CLI_TIMEOUT_MS = 16 * 60_000 + 30_000
const STREAM_RECONNECT_MS = 3_000
const TRANSIENT_TRANSPORT_RE = /\bHTTP\s*(?:502|503|504)\b|transport failure|failed to fetch|networkerror|load failed/i
const READ_RETRY_DELAYS_MS = [350, 1_100] as const

/** 判断错误是否属于网关/代理瞬态传输故障（如宿主短暂重启导致的 HTTP 502/503/504）。 */
export function isTransientTransportError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return TRANSIENT_TRANSPORT_RE.test(message)
}

/** 通过 Cordis 的可追踪代理调用，不能解构 $mount 后再调用，否则会丢失 Gateway 的 shadow context。 */
export function mountAntigravityRemote(ctx: ClientMountContext): Promise<() => void | Promise<void>> {
  return ctx.remote.$mount({
    package: PACKAGE_NAME,
    descriptors: [...ANTIGRAVITY_REMOTE_INVOCATIONS],
  })
}

/** Оба слота используют один снимок настроек и одну подписку на изменения документа DSH. */
function createQuotaPillStore() {
  const listeners = new Set<() => void>()
  let settings: QuotaPillSettings | undefined
  let offRemote: (() => void) | undefined
  let sequence = 0

  // Сохранённое изменение имеет приоритет над уже отправленным запросом describe.
  function setQuotaPillSettings(patch: Partial<QuotaPillSettings>) {
    if (!('showComposerQuota' in patch || 'quotaPillPlacement' in patch || 'quotaPillStyle' in patch)) return
    sequence += 1
    const next = extractQuotaPillSettings({ ...settings, ...patch })
    if (
      settings?.showComposerQuota === next.showComposerQuota &&
      settings.quotaPillPlacement === next.quotaPillPlacement &&
      settings.quotaPillStyle === next.quotaPillStyle
    )
      return
    settings = next
    for (const listener of listeners) listener()
  }

  // При сбое повторного чтения оставляем проверенную позицию, а не дублируем плашку в поле ввода.
  async function sync(remote?: SettingsRemote) {
    if (!remote?.settings?.describe && settings) return
    const request = ++sequence
    try {
      const doc = remote?.settings?.describe ? unwrapEnvelope(await remote.settings.describe()) : undefined
      if (request === sequence)
        setQuotaPillSettings(extractQuotaPillSettings(matchSettingsNamespace(doc?.namespaces)?.value))
    } catch {
      if (request === sequence && !settings) setQuotaPillSettings(extractQuotaPillSettings(undefined))
    }
  }

  return {
    getQuotaPillSettings: () => settings,
    setQuotaPillSettings,
    subscribeQuotaPillSettings(listener: () => void, remote?: SettingsRemote) {
      listeners.add(listener)
      if (listeners.size === 1) {
        offRemote = remote?.$on?.('settings/document-updated', (ns) => {
          if (isMatchingSettingsNamespaceId(ns)) void sync(remote)
        })
        void sync(remote)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          sequence += 1
          offRemote?.()
          offRemote = undefined
        }
      }
    },
  }
}

export function createAntigravityClientApi(
  face: AntigravityRawRemoteFace,
  locale?: ClientLocaleServiceLike,
): AntigravityClientApi {
  const quotaListeners = new Set<(snapshot: QuotaSnapshot) => void>()
  const accountQuotaListeners = new Map<string, Set<(snapshot: QuotaSnapshot) => void>>()
  const accountListeners = new Set<() => void>()
  const hostEventListeners = new Set<(event: AntigravityEvent) => void>()
  const activeAccountListeners = new Set<() => void>()
  const reconnectListeners = new Set<() => void>()

  let activeAccount: ActiveAccountSummary | undefined
  let currentQuotaCache: QuotaSnapshot | null = null
  const accountQuotaCache = new Map<string, QuotaSnapshot>()
  /** `undefined` 表示尚未同步过账号列表；`null` 表示已知当前无账号；`string` 为当前活跃账号 ID。 */
  let activeAccountIdCache: string | null | undefined
  let streamConnected = false
  let reads = new AbortController()
  let accountsEpoch = 0
  let mutationEpoch = 0
  let globalQuotaEpoch = 0
  let currentQuotaEpoch = 0
  const accountQuotaEpochs = new Map<string, number>()
  const inflightCurrent = new Map<string, Promise<QuotaSnapshot>>()
  const inflightAccount = new Map<string, Promise<QuotaSnapshot>>()
  let inflightListAccounts: Promise<AccountsResult> | undefined

  const accountEpochFor = (accountId: string): number => accountQuotaEpochs.get(accountId) ?? 0

  const bumpAccountsEpoch = (): number => {
    accountsEpoch += 1
    inflightListAccounts = undefined
    return accountsEpoch
  }

  const invalidateCurrentQuota = (): void => {
    currentQuotaEpoch += 1
    currentQuotaCache = null
    inflightCurrent.clear()
  }

  // При смене источника квот сбрасываем все снимки и не принимаем результаты прежних запросов.
  const invalidateAllQuotas = (): void => {
    globalQuotaEpoch += 1
    invalidateCurrentQuota()
    accountQuotaCache.clear()
    inflightAccount.clear()
  }

  const clearInflightForAccount = (accountId: string): void => {
    const prefix = `${accountId}:`
    for (const key of inflightAccount.keys()) {
      if (key.startsWith(prefix)) inflightAccount.delete(key)
    }
  }

  // Отказ в доступе и отзыв данных хостом одинаково исключают поздние ответы старого входа.
  const invalidateAccountQuota = (accountId: string): void => {
    accountQuotaEpochs.set(accountId, accountEpochFor(accountId) + 1)
    accountQuotaCache.delete(accountId)
    clearInflightForAccount(accountId)
    if (activeAccountIdCache === accountId || activeAccountIdCache === undefined) invalidateCurrentQuota()
  }

  const emitCurrentQuota = (snapshot: QuotaSnapshot): void => {
    currentQuotaCache = snapshot
    for (const listener of quotaListeners) listener(snapshot)
  }

  const notifyCurrentQuota = (snapshot: QuotaSnapshot): void => {
    for (const listener of quotaListeners) listener(snapshot)
  }

  const emitAccountQuota = (accountId: string, snapshot: QuotaSnapshot): void => {
    accountQuotaCache.set(accountId, snapshot)
    const set = accountQuotaListeners.get(accountId)
    if (set) {
      for (const listener of set) listener(snapshot)
    }
  }

  const notifyAccountQuota = (accountId: string, snapshot: QuotaSnapshot): void => {
    const set = accountQuotaListeners.get(accountId)
    if (set) {
      for (const listener of set) listener(snapshot)
    }
  }

  const notifyAccountChanged = (options?: { invalidate?: boolean }): void => {
    bumpAccountsEpoch()
    if (options?.invalidate) invalidateAllQuotas()
    for (const listener of accountListeners) listener()
  }

  // Обновление подписи не должно перезапускать загрузку квоты или список аккаунтов.
  const setActiveAccount = (next: ActiveAccountSummary | undefined): void => {
    if (
      activeAccount?.id === next?.id &&
      activeAccount?.alias === next?.alias &&
      activeAccount?.email === next?.email &&
      activeAccount?.duplicateEmailLocalPart === next?.duplicateEmailLocalPart
    )
      return
    activeAccount = next
    for (const listener of activeAccountListeners) listener()
  }

  const observeAccounts = (result: AccountsResult, options?: { forceSwitch?: boolean }): AccountsResult => {
    const prevActive = activeAccountIdCache
    activeAccountIdCache = result.activeAccountId
    setActiveAccount(summarizeActiveAccount(result))
    const switched =
      options?.forceSwitch === true || (prevActive !== undefined && result.activeAccountId !== prevActive)
    if (switched) {
      currentQuotaEpoch += 1
      inflightCurrent.clear()
      const cachedForNext = result.activeAccountId ? accountQuotaCache.get(result.activeAccountId) : undefined
      if (cachedForNext && cachedForNext.status === 'ok') {
        emitCurrentQuota(cachedForNext)
      } else {
        currentQuotaCache = null
      }
    }
    return result
  }

  const call = async <T>(
    invoke: (face: AntigravityRawRemoteFace) => Promise<RemoteResult<T>>,
    timeoutMs = CALL_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<T> => {
    try {
      const raw = invoke(face)
      return unwrapEnvelope(
        await withTimeout(raw, timeoutMs, () => resolveClientTranslator(locale)('remote.requestTimeout'), signal),
      )
    } catch (error) {
      const message = resolveLocalizedError(resolveClientTranslator(locale), error)
      if (error instanceof Error && error.message === message) throw error
      throw new Error(message, { cause: error })
    }
  }

  /** 幂等读操作专用：遭遇 HTTP 502/503/504 等瞬态传输抖动时短退避自动重试，平滑吸收宿主重启或代理闪断。 */
  const callRead = async <T>(
    invoke: (face: AntigravityRawRemoteFace) => Promise<RemoteResult<T>>,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<T> => {
    let attempt = 0
    const { signal } = reads
    while (true) {
      signal.throwIfAborted()
      try {
        return await call<T>(invoke, timeoutMs, signal)
      } catch (error) {
        if (!isTransientTransportError(error) || attempt >= READ_RETRY_DELAYS_MS.length) {
          throw error
        }
        const delay = READ_RETRY_DELAYS_MS[attempt]!
        attempt += 1
        await waitForRetry(delay, signal)
      }
    }
  }

  const handleIncomingHostEvent = (raw: unknown): void => {
    let event: AntigravityEvent
    try {
      event = parseAntigravityEvent(raw)
    } catch {
      return
    }
    if (event.kind === 'quota-invalidated') {
      if (event.accountId) {
        invalidateAccountQuota(event.accountId)
      } else {
        // Смена режима не меняет аккаунт. Каталог обновит отдельное событие models-changed.
        invalidateAllQuotas()
      }
    } else if (event.kind === 'quota-updated' && event.snapshot) {
      const snapshot = event.snapshot
      if (event.accountId) {
        if (quotaAccessLost(snapshot)) invalidateAccountQuota(event.accountId)
        if (snapshot.status === 'ok') emitAccountQuota(event.accountId, snapshot)
        else notifyAccountQuota(event.accountId, snapshot)
        if (activeAccountIdCache === event.accountId || activeAccountIdCache === undefined) {
          if (snapshot.status === 'ok') emitCurrentQuota(snapshot)
          else notifyCurrentQuota(snapshot)
        }
      } else if (snapshot.status === 'ok') {
        emitCurrentQuota(snapshot)
      } else {
        notifyCurrentQuota(snapshot)
      }
    } else if (event.kind === 'accounts-changed') {
      // accountId события может быть удалённым аккаунтом. Новый активный профиль подтверждает listAccounts.
      invalidateCurrentQuota()
      setActiveAccount(undefined)
      notifyAccountChanged()
    }
    for (const listener of hostEventListeners) {
      try {
        listener(event)
      } catch {
        // 隔离单个 UI 订阅者异常
      }
    }
  }

  const mutateAccounts = (
    invoke: (face: AntigravityRawRemoteFace) => Promise<RemoteResult<AccountsResult>>,
    options?: { forceSwitch?: boolean; before?: () => void; after?: () => void },
  ): Promise<AccountsResult> => {
    const startMutationEpoch = ++mutationEpoch
    bumpAccountsEpoch()
    options?.before?.()
    return call<AccountsResult>(invoke).then((res) => {
      options?.after?.()
      if (startMutationEpoch !== mutationEpoch) return res
      bumpAccountsEpoch()
      return observeAccounts(res, options?.forceSwitch ? { forceSwitch: true } : undefined)
    })
  }

  return {
    async readCurrentQuota(req) {
      const force = req?.force === true
      const inflightKey = `${force ? '1' : '0'}:${req?.model ?? ''}`
      const existing = inflightCurrent.get(inflightKey)
      if (existing) return existing
      const activeAtStart = activeAccountIdCache
      const startGlobalEpoch = globalQuotaEpoch
      const startCurrentEpoch = currentQuotaEpoch
      const startAccountEpoch = activeAtStart ? accountEpochFor(activeAtStart) : 0
      const task = (async () => {
        const swrReq: ReadQuotaRequest = { ...req, mode: 'swr' }
        const snapshot = await callRead<QuotaSnapshot>((face) => face.readQuota(swrReq))
        const stillCurrent =
          startGlobalEpoch === globalQuotaEpoch &&
          startCurrentEpoch === currentQuotaEpoch &&
          (activeAtStart === undefined || activeAtStart === activeAccountIdCache)
        if (stillCurrent) {
          if (snapshot.accountId) {
            activeAccountIdCache = snapshot.accountId
          } else if (snapshot.status === 'error' && snapshot.error?.code === 'account-missing') {
            activeAccountIdCache = null
            currentQuotaCache = null
            setActiveAccount(undefined)
          }
        }
        const effectiveAccountId = snapshot.accountId ?? (typeof activeAtStart === 'string' ? activeAtStart : undefined)
        if (stillCurrent && effectiveAccountId && quotaAccessLost(snapshot)) invalidateAccountQuota(effectiveAccountId)
        if (snapshot.status === 'ok' && stillCurrent) {
          emitCurrentQuota(snapshot)
          if (
            effectiveAccountId &&
            (activeAtStart === undefined || accountEpochFor(effectiveAccountId) === startAccountEpoch)
          ) {
            emitAccountQuota(effectiveAccountId, snapshot)
          }
        }
        return snapshot
      })().finally(() => {
        if (inflightCurrent.get(inflightKey) === task) inflightCurrent.delete(inflightKey)
      })
      inflightCurrent.set(inflightKey, task)
      return task
    },
    async readAccountQuota(accountId, force = false) {
      const inflightKey = `${accountId}:${force ? '1' : '0'}`
      const existing = inflightAccount.get(inflightKey)
      if (existing) return existing
      const startGlobalEpoch = globalQuotaEpoch
      const startAccountEpoch = accountEpochFor(accountId)
      const task = (async () => {
        const snapshot = await callRead<QuotaSnapshot>((face) => face.readQuota({ accountId, force, mode: 'swr' }))
        const stillValid = startGlobalEpoch === globalQuotaEpoch && accountEpochFor(accountId) === startAccountEpoch
        if (stillValid && quotaAccessLost(snapshot)) invalidateAccountQuota(accountId)
        if (snapshot.status === 'ok' && stillValid) {
          emitAccountQuota(accountId, snapshot)
          if (activeAccountIdCache === accountId) emitCurrentQuota(snapshot)
        }
        return snapshot
      })().finally(() => {
        if (inflightAccount.get(inflightKey) === task) inflightAccount.delete(inflightKey)
      })
      inflightAccount.set(inflightKey, task)
      return task
    },
    getCachedCurrentQuota() {
      return currentQuotaCache
    },
    getCachedAccountQuota(accountId) {
      const direct = accountQuotaCache.get(accountId)
      if (direct) return direct
      if (activeAccountIdCache === accountId && currentQuotaCache) return currentQuotaCache
      return null
    },
    subscribeCurrentQuota(listener) {
      quotaListeners.add(listener)
      return () => {
        quotaListeners.delete(listener)
      }
    },
    subscribeAccountQuota(accountId, listener) {
      let set = accountQuotaListeners.get(accountId)
      if (!set) {
        set = new Set()
        accountQuotaListeners.set(accountId, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
        if (set && set.size === 0) accountQuotaListeners.delete(accountId)
      }
    },
    notifyAccountChanged,
    subscribeAccountChanged(listener) {
      accountListeners.add(listener)
      return () => {
        accountListeners.delete(listener)
      }
    },
    subscribeHostEvents(listener) {
      hostEventListeners.add(listener)
      return () => {
        hostEventListeners.delete(listener)
      }
    },
    startEventStream() {
      let stopped = false
      let hadDisconnect = false
      let controller: AbortController | undefined
      if (reads.signal.aborted) reads = new AbortController()
      const currentReads = reads

      const run = async (): Promise<void> => {
        while (!stopped) {
          try {
            controller = new AbortController()
            const iterable = face.watchEvents(controller.signal)
            streamConnected = true
            if (hadDisconnect) {
              hadDisconnect = false
              // Пока поток был недоступен, могли смениться источник квот или аккаунт.
              invalidateAllQuotas()
              for (const listener of reconnectListeners) {
                try {
                  listener()
                } catch {
                  // 隔离单个重连监听异常
                }
              }
            }
            for await (const raw of iterable) {
              if (stopped) break
              handleIncomingHostEvent(raw)
            }
          } catch {
            // 流断开或重连退避；前端仍保留按需拉取与低频兜底轮询
          } finally {
            streamConnected = false
          }
          if (stopped) return
          hadDisconnect = true
          await waitForRetry(STREAM_RECONNECT_MS, currentReads.signal)
        }
      }

      void run()

      return () => {
        stopped = true
        streamConnected = false
        currentReads.abort()
        controller?.abort()
      }
    },
    isEventStreamConnected() {
      return streamConnected
    },
    subscribeStreamReconnected(listener) {
      reconnectListeners.add(listener)
      return () => {
        reconnectListeners.delete(listener)
      }
    },
    ...createQuotaPillStore(),
    getActiveAccount: () => activeAccount,
    subscribeActiveAccount(listener) {
      activeAccountListeners.add(listener)
      return () => {
        activeAccountListeners.delete(listener)
      }
    },
    listModels: (force = false) => callRead<ModelsResult>((face) => face.listModels({ force })),
    listAccounts() {
      if (inflightListAccounts) return inflightListAccounts
      const startAccountsEpoch = accountsEpoch
      const task = callRead<AccountsResult>((face) => face.listAccounts())
        .then((res) => (startAccountsEpoch === accountsEpoch ? observeAccounts(res) : res))
        .finally(() => {
          if (inflightListAccounts === task) inflightListAccounts = undefined
        })
      inflightListAccounts = task
      return task
    },
    startAccountLogin: (req) => mutateAccounts((face) => face.startAccountLogin(req)),
    importAccountRefreshToken: (req) => {
      const wasCold = activeAccountIdCache === undefined || activeAccountIdCache === null
      return mutateAccounts((face) => face.importAccountRefreshToken(req), { forceSwitch: wasCold })
    },
    importAccountGateway: (req) => {
      const wasCold = activeAccountIdCache === undefined || activeAccountIdCache === null
      return mutateAccounts((face) => face.importAccountGateway(req), { forceSwitch: wasCold })
    },
    syncAccountHostGateway: (id) =>
      mutateAccounts((face) => face.syncAccountHostGateway({ id }), { forceSwitch: activeAccountIdCache === id }),
    setAccountAutoSync: (id, enabled) => mutateAccounts((face) => face.setAccountAutoSync({ id, enabled })),
    submitAccountCallback: (callbackUrl) => mutateAccounts((face) => face.submitAccountCallback({ callbackUrl })),
    cancelAccountLogin: () => mutateAccounts((face) => face.cancelAccountLogin()),
    activateAccount: (id) =>
      mutateAccounts((face) => face.activateAccount({ id }), {
        forceSwitch: true,
        before: invalidateCurrentQuota,
      }),
    removeAccount: (id) => {
      const affectedCurrent = activeAccountIdCache === id || activeAccountIdCache === undefined
      const purge = (): void => {
        accountQuotaEpochs.set(id, accountEpochFor(id) + 1)
        accountQuotaCache.delete(id)
        clearInflightForAccount(id)
      }
      return mutateAccounts((face) => face.removeAccount({ id }), {
        forceSwitch: affectedCurrent,
        before: () => {
          purge()
          if (affectedCurrent) invalidateCurrentQuota()
        },
        after: purge,
      })
    },
    installCli: () => call<InstallCliResult>((face) => face.installCli(), INSTALL_CLI_TIMEOUT_MS),
    getStorageStats: () => callRead<StorageStatsResult>((face) => face.getStorageStats()),
    maintainStorage: (action, expectedAccountId) =>
      call<StorageStatsResult>((face) => face.maintainStorage({ action, expectedAccountId }), 130_000),
  }
}
