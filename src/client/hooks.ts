import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
/**
 * Web Client 共享 React Hooks：
 * - `useQuotaSnapshot`：药丸与账号卡片共用的 SWR 额度拉取、订阅与轮询逻辑；
 * - `useBundleChanging`：监听 DSH 0.4.0 `pluginChanges` 服务，在 bundle 更新/重载期间暂停后台轮询；
 * - `useQuotaPillSettings`: общие настройки видимости, положения и стиля плашки;
 * - `useAntigravitySettings`：基于 `dsh-provider-ui` `useOptimisticSettings` 的乐观即时设置状态机，
 *   统一管理模型可见性与连接/行为/超时配置，分别接入插件表单与 `remote:settings`。
 */
import {
  commitDshConfigForm,
  type DshConfigPageForm,
  type OptimisticSettingsState,
  toDshSettingsPathOps,
  useOptimisticSettings,
} from 'dsh-provider-ui'
import React from 'react'
import { errorMessage, isRecord } from '../shared/guards.js'
import { canonicalHiddenModels } from '../shared/model-groups.js'
import {
  isMatchingSettingsNamespaceId,
  type ModelQuotaMode,
  type ModelRowView,
  matchSettingsNamespace,
  normalizeModelQuotaMode,
  normalizeQuotaPillPlacement,
  normalizeQuotaPillStyle,
  type QuotaSnapshot,
  quotaAccessLost,
} from '../shared/rpc-contract.js'
import { resolveLocalizedMessage, type TranslateFn } from './i18n.js'
import {
  type AntigravityClientApi,
  extractQuotaPillSettings,
  isTransientTransportError,
  type QuotaPillSettings,
  type SettingsMutationOp,
  type SettingsRemote,
  unwrapEnvelope,
} from './remote.js'

/**
 * SWR 合并额度更新：新快照成功时完整替换；刷新失败但已有上次成功数据时，保留原有额度分组与进度条，
 * 仅附带错误提示，避免偶发抖动把界面清空成空白报错。
 */
export function mergeQuotaUpdate(prev: QuotaSnapshot | null, next: QuotaSnapshot): QuotaSnapshot {
  // При переключении профиля нельзя показывать новый аккаунт с остатками квоты предыдущего.
  if (next.accountId && prev?.accountId && next.accountId !== prev.accountId) return next
  if (next.status === 'ok') return next
  if (next.status === 'loading') {
    if (prev && prev.groups.length > 0) {
      return {
        ...prev,
        stale: true,
        refreshing: true,
      }
    }
    return next
  }
  if (quotaAccessLost(next)) return next
  if (prev && prev.groups.length > 0) {
    return {
      ...prev,
      status: 'error',
      updatedAt: next.updatedAt,
      stale: true,
      refreshing: next.refreshing ?? false,
      error: next.error,
    }
  }
  return next
}

export interface UseQuotaSnapshotOptions {
  api: AntigravityClientApi
  /** 省略时跟踪当前活跃账号（额度药丸用）；传入时跟踪指定账号（账号卡片用）。 */
  accountId?: string
  enabled: boolean
  pollIntervalMs?: number
}

const FALLBACK_REFRESH_DELAYS_MS = [1_500, 2_500, 4_000, 4_000, 5_000, 5_000, 5_000, 5_000] as const
const STREAM_SAFETY_RESYNC_MS = 20_000
const RESUME_REFRESH_THRESHOLD_MS = 30_000

// Для меню, карточек и плашки очистка кэша квот так же важна, как смена аккаунта.
export function subscribeQuotaReset(api: AntigravityClientApi, reset: () => void): () => void {
  const offAccount = api.subscribeAccountChanged(reset)
  const offReconnect = api.subscribeStreamReconnected(reset)
  const offEvents = api.subscribeHostEvents((event) => {
    if (event.kind === 'quota-invalidated' && !event.accountId) reset()
  })
  return () => {
    offAccount()
    offReconnect()
    offEvents()
  }
}

export function useQuotaSnapshot({ api, accountId, enabled, pollIntervalMs }: UseQuotaSnapshotOptions): {
  data: QuotaSnapshot | null
  refreshing: boolean
  refresh: (force?: boolean) => Promise<void>
} {
  const readCached = React.useCallback(
    () => (accountId ? api.getCachedAccountQuota(accountId) : api.getCachedCurrentQuota()),
    [api, accountId],
  )
  const [data, setData] = React.useState<QuotaSnapshot | null>(() => readCached())
  const [localRefreshing, setLocalRefreshing] = React.useState(false)
  const seqRef = React.useRef(0)
  const aliveRef = React.useRef(true)
  const lastAttemptAtRef = React.useRef(0)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const load = React.useCallback(
    async (force = false) => {
      const seq = ++seqRef.current
      lastAttemptAtRef.current = Date.now()
      if (force) setLocalRefreshing(true)
      try {
        const value = accountId ? await api.readAccountQuota(accountId, force) : await api.readCurrentQuota({ force })
        if (aliveRef.current && seq === seqRef.current) {
          setData((prev) => mergeQuotaUpdate(prev, value))
        }
      } catch (error) {
        if (aliveRef.current && seq === seqRef.current) {
          const transient = isTransientTransportError(error)
          const failure: QuotaSnapshot = {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            refreshing: false,
            error: { code: 'request-failed', message: errorMessage(error) },
          }
          // 后台静默刷新遭遇瞬态传输抖动（如宿主短暂重启 HTTP 502）且已有有效缓存时，保持当前视图无闪烁，
          // 等待 watchEvents 重连或下一轮静默恢复，不再把药丸染红。
          setData((prev) =>
            transient && !force && prev && prev.groups.length > 0 ? prev : mergeQuotaUpdate(prev, failure),
          )
        }
      } finally {
        if (aliveRef.current && seq === seqRef.current) setLocalRefreshing(false)
      }
    },
    [api, accountId],
  )

  React.useEffect(() => {
    let alive = true
    setData(readCached())
    const update = (next: QuotaSnapshot) => {
      if (!alive) return
      // Ответ уже начатого RPC может прийти позже уведомления об отзыве доступа.
      if (quotaAccessLost(next)) {
        seqRef.current += 1
        setLocalRefreshing(false)
      }
      setData((prev) => mergeQuotaUpdate(prev, next))
    }
    const offQuota = accountId ? api.subscribeAccountQuota(accountId, update) : api.subscribeCurrentQuota(update)
    const offReset = subscribeQuotaReset(api, () => {
      if (!alive) return
      seqRef.current += 1
      setLocalRefreshing(false)
      setData(readCached())
      if (enabled) void load(false)
    })
    if (!enabled) {
      setLocalRefreshing(false)
      return () => {
        alive = false
        offQuota()
        offReset()
      }
    }

    const isPageHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'
    void load(false)

    let timer: ReturnType<typeof setInterval> | undefined
    const onResume = (): void => {
      if (!isPageHidden() && Date.now() - lastAttemptAtRef.current >= RESUME_REFRESH_THRESHOLD_MS) {
        void load(false)
      }
    }
    if (pollIntervalMs && pollIntervalMs > 0) {
      timer = setInterval(() => {
        if (!isPageHidden()) void load(false)
      }, pollIntervalMs)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onResume)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onResume)
    }

    return () => {
      alive = false
      seqRef.current += 1
      setLocalRefreshing(false)
      offQuota()
      offReset()
      if (timer !== undefined) clearInterval(timer)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onResume)
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onResume)
      }
    }
  }, [api, accountId, enabled, pollIntervalMs, load, readCached])

  const hostRefreshing = data?.refreshing === true

  // 当 Host 正在后台刷新时：
  // - watchEvents 已连接：由实时推送直接收敛，仅挂一个 20s 安全网防极小概率丢包卡在 refreshing；
  // - watchEvents 未连接（如无流环境或重连空窗）：自动用轻量 SWR 短退避轮询直至收敛。
  React.useEffect(() => {
    if (!enabled || !hostRefreshing) return
    let cancelled = false
    let step = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const schedule = (): void => {
      if (cancelled) return
      const streamLive = api.isEventStreamConnected()
      if (!streamLive && step >= FALLBACK_REFRESH_DELAYS_MS.length) return
      const delay = streamLive ? STREAM_SAFETY_RESYNC_MS : FALLBACK_REFRESH_DELAYS_MS[step]!
      if (!streamLive) step += 1
      timer = setTimeout(() => {
        if (cancelled) return
        void load(false).finally(() => {
          if (!cancelled && !streamLive) schedule()
        })
      }, delay)
    }

    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [api, enabled, hostRefreshing, load])

  return { data, refreshing: localRefreshing || hostRefreshing, refresh: load }
}

/** Не запрашиваем настройки плашки в сессиях других провайдеров. */
export function useQuotaPillSettings(
  remote: SettingsRemote | undefined,
  api: AntigravityClientApi,
  active: boolean,
): QuotaPillSettings | undefined {
  const subscribe = React.useCallback(
    (listener: () => void) => (active ? api.subscribeQuotaPillSettings(listener, remote) : () => undefined),
    [active, api, remote],
  )
  return React.useSyncExternalStore(subscribe, api.getQuotaPillSettings, api.getQuotaPillSettings)
}

/** Читаем подпись только для видимой плашки; общие RPC и события уже объединены в клиентском API. */
export function useActiveAccount(api: AntigravityClientApi, paused: boolean, accountId?: string) {
  const account = React.useSyncExternalStore(api.subscribeActiveAccount, api.getActiveAccount, api.getActiveAccount)
  React.useEffect(() => {
    if (paused) return
    const sync = () => {
      void api.listAccounts().catch(() => undefined)
    }
    const cached = api.getActiveAccount()
    if (!cached || (accountId && cached.id !== accountId)) sync()
    const offAccount = api.subscribeAccountChanged(sync)
    const offReconnect = api.subscribeStreamReconnected(sync)
    return () => {
      offAccount()
      offReconnect()
    }
  }, [api, paused, accountId])
  return !accountId || accountId === account?.id ? account : undefined
}

/** 监听 DSH 0.4.0 `pluginChanges` 服务：当本 bundle 正在更新/重载时返回 true，以便暂停后台额度轮询。 */
export function useBundleChanging(pluginChanges: Context['pluginChanges'] | undefined, packageName: string): boolean {
  const observable = React.useMemo(
    () => (pluginChanges ? pluginChanges.bundle(packageName) : undefined),
    [pluginChanges, packageName],
  )
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => (observable ? observable.subscribe(onStoreChange) : () => undefined),
    [observable],
  )
  const getSnapshot = React.useCallback(() => (observable ? observable.getSnapshot() === true : false), [observable])
  return React.useSyncExternalStore(subscribe, getSnapshot, () => false)
}

export interface AntigravitySettingsValues extends QuotaPillSettings {
  modelQuotaMode: ModelQuotaMode
  hiddenModels: string[]
  proxyUrl: string
  agyCliPath: string
  resumeSessions: boolean
  autoSwitchAccountOnQuota: boolean
  enableNativeImageGeneration: boolean
  idleRecycleMs: number
  cancelGraceMs: number
}

export function extractAntigravitySettings(value: Record<string, unknown> | undefined): AntigravitySettingsValues {
  return {
    modelQuotaMode: normalizeModelQuotaMode(value?.modelQuotaMode),
    hiddenModels: canonicalHiddenModels(value?.hiddenModels),
    proxyUrl: typeof value?.proxyUrl === 'string' ? value.proxyUrl : '',
    agyCliPath: typeof value?.agyCliPath === 'string' ? value.agyCliPath : '',
    resumeSessions: value?.resumeSessions !== false,
    autoSwitchAccountOnQuota: value?.autoSwitchAccountOnQuota !== false,
    ...extractQuotaPillSettings(value),
    enableNativeImageGeneration: value?.enableNativeImageGeneration === true,
    idleRecycleMs:
      typeof value?.idleRecycleMs === 'number' && Number.isFinite(value.idleRecycleMs)
        ? Math.trunc(value.idleRecycleMs)
        : 900_000,
    cancelGraceMs:
      typeof value?.cancelGraceMs === 'number' && Number.isFinite(value.cancelGraceMs)
        ? Math.trunc(value.cancelGraceMs)
        : 30_000,
  }
}

const DEFAULT_SETTINGS = extractAntigravitySettings(undefined)

/** Конфликт хранит черновик только для затронутых полей. Его данные не попадают в текст ошибки. */
class SettingsConflict extends Error {
  constructor(
    message: string,
    readonly draft: Partial<AntigravitySettingsValues>,
  ) {
    super(message)
  }
}

function normalizeSettingsPatch(patch: Partial<AntigravitySettingsValues>): Partial<AntigravitySettingsValues> {
  const next: Partial<AntigravitySettingsValues> = { ...patch }
  if (next.modelQuotaMode !== undefined) next.modelQuotaMode = normalizeModelQuotaMode(next.modelQuotaMode)
  if (next.hiddenModels !== undefined) {
    next.hiddenModels = canonicalHiddenModels(next.hiddenModels)
  }
  if (typeof next.proxyUrl === 'string') {
    next.proxyUrl = next.proxyUrl.trim()
  }
  if (typeof next.agyCliPath === 'string') {
    next.agyCliPath = next.agyCliPath.trim()
  }
  if (next.quotaPillPlacement !== undefined)
    next.quotaPillPlacement = normalizeQuotaPillPlacement(next.quotaPillPlacement)
  if (next.quotaPillStyle !== undefined) next.quotaPillStyle = normalizeQuotaPillStyle(next.quotaPillStyle)
  return next
}

export function useAntigravitySettings(
  remote: SettingsRemote | undefined,
  api: AntigravityClientApi,
  t: TranslateFn,
  form?: DshConfigPageForm<Record<string, unknown>>,
): {
  models: ModelRowView[]
  noAccount: boolean
  loadingModels: boolean
  refreshingModels: boolean
  writable: boolean
  settingsLoaded: boolean
  settings: OptimisticSettingsState<AntigravitySettingsValues>
  modelsError: string | null
  settingsError: string | null
  clearModelsError: () => void
  loadModels: (force: boolean) => Promise<void>
  toggleModel: (id: string, enabled: boolean) => void
  batchToggleModels: (ids: readonly string[], enabled: boolean) => void
} {
  const [models, setModels] = React.useState<ModelRowView[]>([])
  const [noAccount, setNoAccount] = React.useState(false)
  const [loadingModels, setLoadingModels] = React.useState(true)
  const [refreshingModels, setRefreshingModels] = React.useState(false)
  const [remoteWritable, setRemoteWritable] = React.useState(false)
  const [remoteLoaded, setRemoteLoaded] = React.useState(false)
  const [remoteSource, setRemoteSource] = React.useState<AntigravitySettingsValues>(DEFAULT_SETTINGS)
  const [remoteRevision, setRemoteRevision] = React.useState<number | undefined>(undefined)
  const [modelsError, setModelsError] = React.useState<string | null>(null)
  const [settingsError, setSettingsError] = React.useState<string | null>(null)

  const aliveRef = React.useRef(true)
  const metaRef = React.useRef<{
    ns: string | null
    revision: number | null
    writable: boolean
    source: AntigravitySettingsValues
  }>({
    ns: null,
    revision: null,
    writable: false,
    source: DEFAULT_SETTINGS,
  })
  const modelsReqRef = React.useRef(0)
  const settingsReqRef = React.useRef(0)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const loadSettings = React.useCallback(async () => {
    if (form) return
    if (!remote?.settings?.describe) {
      setSettingsError(t('settings.noDescribe'))
      return
    }
    const request = ++settingsReqRef.current
    try {
      const doc = unwrapEnvelope(await remote.settings.describe())
      if (!aliveRef.current || request !== settingsReqRef.current) return
      const ns = matchSettingsNamespace(doc.namespaces)
      const nsId = ns?.ns ?? null
      const nextWritable = doc.writable === true && nsId !== null
      const nextRevision = ns?.revision ?? null
      const nextSource = extractAntigravitySettings(isRecord(ns?.value) ? ns.value : undefined)
      metaRef.current = { ns: nsId, revision: nextRevision, writable: nextWritable, source: nextSource }
      setRemoteWritable(nextWritable)
      setRemoteLoaded(true)
      setSettingsError(null)

      setRemoteSource(nextSource)
      setRemoteRevision(nextRevision ?? undefined)
      api.setQuotaPillSettings(nextSource)
      return ns
    } catch (error) {
      if (aliveRef.current && request === settingsReqRef.current) {
        setSettingsError(errorMessage(error))
      }
    }
  }, [api, form, remote, t])

  const loadModels = React.useCallback(
    async (force: boolean) => {
      const reqId = ++modelsReqRef.current
      if (force) setRefreshingModels(true)
      try {
        const res = await api.listModels(force)
        if (!aliveRef.current || reqId !== modelsReqRef.current) return
        // При ошибке Host возвращает последний каталог именно этого аккаунта, в том числе пустой.
        setModels(res.models)
        setNoAccount(res.reason === 'no-account')
        setModelsError(res.status === 'ok' ? null : resolveLocalizedMessage(t, res) || t('rpc.models.refreshFailed'))
      } catch (error) {
        if (aliveRef.current && reqId === modelsReqRef.current) {
          setModelsError(errorMessage(error))
        }
      } finally {
        if (aliveRef.current && reqId === modelsReqRef.current) {
          setLoadingModels(false)
          setRefreshingModels(false)
        }
      }
    },
    [api, t],
  )

  React.useEffect(() => {
    void loadSettings()
    if (form || typeof remote?.$on !== 'function') return
    return remote.$on('settings/document-updated', (ns) => {
      if (isMatchingSettingsNamespaceId(ns, metaRef.current.ns)) void loadSettings()
    })
  }, [form, remote, loadSettings])

  React.useEffect(() => {
    void loadModels(false)
    // Убираем предыдущий каталог сразу, даже если чтение нового затянется или завершится ошибкой.
    const resetModels = () => {
      setModels([])
      setNoAccount(false)
      setModelsError(null)
      setLoadingModels(true)
      setRefreshingModels(false)
      void loadModels(false)
    }
    const offAccount = api.subscribeAccountChanged(resetModels)
    const offEvents = api.subscribeHostEvents((event) => {
      if (event.kind === 'models-changed') resetModels()
    })
    const offReconnect = api.subscribeStreamReconnected(resetModels)
    return () => {
      offAccount()
      offEvents()
      offReconnect()
    }
  }, [api, loadModels])

  const mutateWithRevisionRetry = React.useCallback(
    async (ops: SettingsMutationOp[], patch: Partial<AntigravitySettingsValues>): Promise<void> => {
      if (!remote?.settings?.mutate) throw new Error(t('settings.noDescribe'))
      for (let attempt = 0; ; attempt++) {
        const { ns, revision, writable: canWrite, source: base } = metaRef.current
        if (!canWrite || ns === null || revision === null) {
          throw new Error(t('settings.readonly'))
        }
        const result = await remote.settings.mutate(ns, ops, revision)
        if (result.ok) {
          metaRef.current.revision = result.value.revision
          metaRef.current.source = { ...metaRef.current.source, ...patch }
          return
        }
        if (result.error.code !== 'settings/conflict') throw result.error
        const fresh = await loadSettings()
        // Повтор безопасен только при независимой правке. Поля уже нормализованы, включая порядок hiddenModels.
        const keys = Object.keys(patch) as Array<keyof AntigravitySettingsValues>
        if (
          attempt !== 0 ||
          fresh?.ns !== ns ||
          fresh.revision === revision ||
          keys.some((key) => JSON.stringify(base[key]) !== JSON.stringify(metaRef.current.source[key]))
        ) {
          throw new SettingsConflict(t('settings.conflictDraft'), patch)
        }
      }
    },
    [remote, loadSettings, t],
  )

  const formSource = React.useMemo(
    () => (form ? extractAntigravitySettings(form.state.value) : undefined),
    [form, form?.state.value],
  )

  React.useEffect(() => {
    if (formSource && form?.state.status === 'ready') {
      api.setQuotaPillSettings(formSource)
    }
  }, [api, formSource, form?.state.status])

  const source = formSource ?? remoteSource
  const revision = form ? form.state.revision : remoteRevision
  const writable = form ? form.state.status === 'ready' && form.state.writable : remoteWritable
  const settingsLoaded = form ? form.state.status !== 'loading' : remoteLoaded

  const handleCommit = React.useCallback(
    async (patch: Partial<AntigravitySettingsValues>): Promise<boolean> => {
      const normalized = normalizeSettingsPatch(patch)
      // Без watchEvents после успешной записи обновим каталог и квоты локально.
      const onSaved = () => {
        api.setQuotaPillSettings(normalized)
        if (
          'proxyUrl' in normalized ||
          'agyCliPath' in normalized ||
          ('modelQuotaMode' in normalized && !api.isEventStreamConnected())
        ) {
          api.notifyAccountChanged({ invalidate: true })
        }
      }

      if (form) {
        if (form.state.status !== 'ready' || !form.state.writable) throw new Error(t('settings.readonly'))
        const accepted = await commitDshConfigForm(form, normalized as Partial<Record<string, unknown>>)
        if (!accepted) throw new Error(t('settings.saveFailed'))
        onSaved()
        return true
      }

      const ops = toDshSettingsPathOps(normalized)
      if (ops.length === 0) return true
      try {
        await mutateWithRevisionRetry(ops, normalized)
        onSaved()
        if (!aliveRef.current) return true
        setRemoteSource((prev) => ({ ...prev, ...normalized }))
        setRemoteRevision(metaRef.current.revision ?? undefined)
        void loadSettings()
        return true
      } catch (error) {
        if (aliveRef.current && !(error instanceof SettingsConflict)) void loadSettings()
        throw error
      }
    },
    [api, form, loadSettings, mutateWithRevisionRetry, t],
  )

  const optimistic = useOptimisticSettings<AntigravitySettingsValues>({
    source,
    revision,
    onCommit: handleCommit,
    rejectedMessage: t('settings.saveFailed'),
  })

  // Штатный retry сохраняет последний патч, а локальное представление не затирает введённое при конфликте.
  const settings = { ...optimistic, value: { ...optimistic.value } }
  for (const error of Object.values(optimistic.errors)) {
    if (error instanceof SettingsConflict) Object.assign(settings.value, error.draft)
  }

  const latestHiddenRef = React.useRef<string[]>(settings.value.hiddenModels)
  latestHiddenRef.current = settings.value.hiddenModels
  const { setField } = settings

  const applyHiddenModels = React.useCallback(
    (nextHidden: string[]) => {
      if (!writable) return
      const canonical = canonicalHiddenModels(nextHidden)
      latestHiddenRef.current = canonical
      void setField('hiddenModels', canonical)
    },
    [setField, writable],
  )

  const toggleModel = React.useCallback(
    (id: string, enabled: boolean) => {
      const next = new Set(latestHiddenRef.current)
      if (enabled) next.delete(id)
      else next.add(id)
      applyHiddenModels([...next])
    },
    [applyHiddenModels],
  )

  const batchToggleModels = React.useCallback(
    (ids: readonly string[], enabled: boolean) => {
      const next = new Set(latestHiddenRef.current)
      for (const id of ids) {
        if (enabled) next.delete(id)
        else next.add(id)
      }
      applyHiddenModels([...next])
    },
    [applyHiddenModels],
  )

  const clearModelsError = React.useCallback(() => {
    setModelsError(null)
  }, [])

  return {
    models,
    noAccount,
    loadingModels,
    refreshingModels,
    writable,
    settingsLoaded,
    settings,
    modelsError,
    settingsError,
    clearModelsError,
    loadModels,
    toggleModel,
    batchToggleModels,
  }
}
