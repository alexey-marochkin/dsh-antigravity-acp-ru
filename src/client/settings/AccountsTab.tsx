/**
 * 设置页「账号」标签，通过 `watchEvents` 实时同步。
 */

import {
  AccountCard,
  Button,
  Card,
  Chip,
  CodeBlock,
  ConfirmButton,
  EmptyState,
  Field,
  Modal,
  Notice,
  Popover,
  PopoverItem,
  QuotaProgressBar,
  Row,
  SecretInput,
  SettingsGroup,
  Stack,
  StatusDot,
  Switch,
  Tag,
  Text,
  Textarea,
  TextInput,
} from 'dsh-provider-ui'
import React from 'react'
import { errorMessage } from '../../shared/guards.js'
import type {
  AccountAuthView,
  AccountLoginMethod,
  AccountsResult,
  AccountView,
  CliInstallProgress,
  ModelQuotaMode,
} from '../../shared/rpc-contract.js'
import { ActionButton } from '../ActionButton.js'
import { ConfirmAction } from '../ConfirmAction.js'
import { useQuotaSnapshot } from '../hooks.js'
import { createStaticTranslator, resolveLocalizedMessage, type TranslateFn } from '../i18n.js'
import { displayAccountAlias, QuotaDetails } from '../quota-view.js'
import type { AntigravityClientApi } from '../remote.js'

const DEFAULT_T = createStaticTranslator()

/** Разрешаем только URL страницы авторизации, которую распознаёт официальный драйвер agy. */
function isSafeAuthUrl(url: string | undefined): url is string {
  if (!url || !/^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>\\#]+$/.test(url)) return false
  return URL.canParse(url)
}

/** Не выводим даже пояснение хоста, если оно может дублировать непроверенную ссылку. */
function hasUnsafeAuthUrl(auth?: AccountAuthView) {
  return auth && (auth.phase === 'waiting' || auth.authUrl !== undefined) && !isSafeAuthUrl(auth.authUrl)
}

/** Код живёт только в пределах одной попытки. Смена ключа или завершение входа размонтирует форму. */
function LoginProgress({
  auth,
  busy,
  onCancel,
  onSubmit,
  t,
}: {
  auth: AccountAuthView
  busy: boolean
  onCancel: () => void
  onSubmit: (code: string) => void
  t: TranslateFn
}) {
  const [callback, setCallback] = React.useState('')
  const url = auth.phase === 'waiting' ? auth.authUrl : undefined
  const cancel = (
    <Button
      disabled={busy}
      onClick={() => {
        setCallback('')
        onCancel()
      }}
    >
      {t('accounts.cancelLogin')}
    </Button>
  )
  if (hasUnsafeAuthUrl(auth)) {
    return (
      <Notice kind="error" action={cancel}>
        {t('accounts.unsafeAuthUrl')}
      </Notice>
    )
  }
  const submit = () => {
    const code = callback.trim()
    if (busy || !url || !code) return
    setCallback('')
    onSubmit(code)
  }
  return (
    <Card aria-label={t('accounts.authInProgress')}>
      <Stack gap="8px">
        <Row between>
          <strong>{resolveLocalizedMessage(t, auth, t('accounts.waitingAuth'))}</strong>
          {cancel}
        </Row>
        {url ? (
          <>
            <a href={url} target="_blank" rel="noreferrer noopener">
              {t('accounts.openAuthPage')}
            </a>
            <CodeBlock
              copyText={url}
              copyLabel={t('accounts.copyAuthUrl')}
              copiedLabel={t('accounts.copied')}
              copyFailedLabel={t('accounts.copyFailed')}
            >
              {url}
            </CodeBlock>
            <Field label={t(auth.method === 'browser' ? 'accounts.browserCallbackLabel' : 'accounts.callbackLabel')}>
              <TextInput
                type="text"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                aria-label={t('accounts.callbackLabel')}
                placeholder={t(
                  auth.method === 'browser' ? 'accounts.browserCallbackPlaceholder' : 'accounts.callbackPlaceholder',
                )}
                value={callback}
                onChange={(e) => setCallback(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    submit()
                  }
                }}
              />
            </Field>
            <Row>
              <Button variant="primary" disabled={!callback.trim() || busy} onClick={submit}>
                {t('accounts.submitCallback')}
              </Button>
            </Row>
          </>
        ) : null}
      </Stack>
    </Card>
  )
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${Math.round(bytes)} B`
}

function formatInstallProgress(
  progress: CliInstallProgress,
  t: TranslateFn,
): { label: string; valueText: string; subtitle?: string; percent: number | null } {
  const sizePart =
    progress.downloadedBytes !== undefined && progress.totalBytes !== undefined
      ? `${formatByteSize(progress.downloadedBytes)} / ${formatByteSize(progress.totalBytes)}`
      : progress.downloadedBytes !== undefined
        ? formatByteSize(progress.downloadedBytes)
        : undefined
  const speedPart =
    progress.bytesPerSecond !== undefined && progress.bytesPerSecond > 0
      ? `${formatByteSize(progress.bytesPerSecond)}/s`
      : undefined
  const downloadSubtitle =
    [sizePart, speedPart].filter((part): part is string => Boolean(part)).join(' · ') || undefined

  if (progress.phase === 'manifest') {
    return {
      label: t('accounts.installStageManifest'),
      valueText: t('accounts.installingCli'),
      percent: null,
    }
  }
  if (progress.phase === 'verifying') {
    return {
      label: t('accounts.installStageVerifying'),
      valueText: '100%',
      subtitle: sizePart,
      percent: 100,
    }
  }
  if (progress.phase === 'writing') {
    return {
      label: t('accounts.installStageWriting'),
      valueText: '100%',
      subtitle: sizePart,
      percent: 100,
    }
  }
  const label = progress.version
    ? t('accounts.installStageDownloadingVersion', { version: progress.version })
    : t('accounts.installStageDownloading')
  const percent = progress.percent ?? null
  const valueText =
    percent !== null
      ? `${Math.round(percent)}%`
      : progress.downloadedBytes !== undefined
        ? formatByteSize(progress.downloadedBytes)
        : t('accounts.installingCli')
  return {
    label,
    valueText,
    subtitle: downloadSubtitle,
    percent,
  }
}

function ManagedAccount({
  api,
  account,
  active,
  busy,
  authInFlight,
  modelQuotaMode,
  onActivate,
  onRelogin,
  onEditGateway,
  onSyncHostGateway,
  onToggleAutoSync,
  onRemove,
  t,
}: {
  api: AntigravityClientApi
  account: AccountView
  active: boolean
  busy: boolean
  authInFlight: boolean
  modelQuotaMode: ModelQuotaMode
  onActivate: () => void
  onRelogin: (method?: AccountLoginMethod) => void
  onEditGateway: (trigger: HTMLButtonElement | null) => void
  onSyncHostGateway: () => void
  onToggleAutoSync: (enabled: boolean) => void
  onRemove: () => void
  t: TranslateFn
}) {
  const isGateway = account.authKind === 'gateway'
  const alias = displayAccountAlias(account.alias, t)
  const actionsButton = React.useRef<HTMLButtonElement>(null)
  const [actionsOpen, setActionsOpen] = React.useState(false)
  const { data, refreshing, refresh } = useQuotaSnapshot({
    api,
    accountId: account.id,
    enabled: active && account.ready && !isGateway,
  })
  const subtitle = isGateway
    ? account.gatewayHost && account.alias !== `Gateway (${account.gatewayHost})`
      ? account.gatewayHost
      : undefined
    : account.email && account.email !== account.alias
      ? account.email
      : undefined

  const badge = isGateway ? t('accounts.gatewayTag') : data?.plan
  const needsBrowserQuotaAuth =
    !isGateway &&
    account.ready &&
    modelQuotaMode === 'acp' &&
    (account.acpQuotaReady === false ||
      data?.error?.messageKey === 'rpc.quota.acpExpired' ||
      data?.error?.messageKey === 'rpc.quota.httpExpired')
  return (
    <AccountCard
      title={alias}
      subtitle={subtitle}
      badge={badge ? <Tag>{badge}</Tag> : null}
      status={
        <Row gap="6px" wrap>
          <StatusDot tone={!account.ready ? 'warn' : account.active ? 'ok' : 'idle'} />
          {account.active ? t('accounts.activeTag') : null}
          {!account.ready ? (
            <Tag tone="warn">{t('accounts.notReadyTag')}</Tag>
          ) : !account.active ? (
            t('accounts.readyTag')
          ) : null}
          {!isGateway && account.acpQuotaReady ? <Tag>{t('accounts.acpOAuthTag')}</Tag> : null}
          {isGateway && account.hostSyncOutOfDate ? <Tag tone="warn">{t('accounts.hostSyncOutOfDateTag')}</Tag> : null}
        </Row>
      }
      actions={
        <>
          {!account.ready ? (
            <Button
              variant="primary"
              size="sm"
              disabled={busy || authInFlight}
              onClick={(event) => (isGateway ? onEditGateway(event.currentTarget) : onRelogin('browser'))}
            >
              {isGateway ? t('accounts.updateGateway') : t('accounts.relogin')}
            </Button>
          ) : !account.active ? (
            <Button variant="primary" size="sm" disabled={busy} onClick={onActivate}>
              {t('accounts.useAccount')}
            </Button>
          ) : null}
          {needsBrowserQuotaAuth ? (
            <Button size="sm" disabled={busy || authInFlight} onClick={() => onRelogin('browser')}>
              {t('accounts.connectBrowserOAuth')}
            </Button>
          ) : null}
          {isGateway ? (
            <Button
              size="sm"
              variant={account.hostSyncOutOfDate ? 'primary' : 'default'}
              disabled={busy || authInFlight}
              onClick={onSyncHostGateway}
            >
              {t('accounts.syncHostGateway')}
            </Button>
          ) : null}
          {!isGateway && account.ready ? (
            <ActionButton
              icon="refresh"
              label={refreshing ? t('accounts.refreshing') : t('accounts.refreshQuota')}
              loading={refreshing}
              onClick={() => void refresh(true)}
            />
          ) : null}
          <Popover
            trigger={<ActionButton ref={actionsButton} icon="more" label={t('accounts.actions', { name: alias })} />}
            title={alias}
            open={actionsOpen}
            onOpenChange={setActionsOpen}
            align="end"
          >
            {isGateway ? (
              <PopoverItem
                disabled={busy || authInFlight}
                onClick={() => {
                  setActionsOpen(false)
                  onEditGateway(actionsButton.current)
                }}
              >
                {t('accounts.updateGateway')}
              </PopoverItem>
            ) : (
              <>
                <PopoverItem
                  disabled={busy || authInFlight}
                  onClick={() => {
                    setActionsOpen(false)
                    onRelogin('browser')
                  }}
                >
                  {t('accounts.reloginBrowser')}
                </PopoverItem>
                <PopoverItem
                  disabled={busy || authInFlight}
                  onClick={() => {
                    setActionsOpen(false)
                    onRelogin()
                  }}
                >
                  {t('accounts.relogin')}
                </PopoverItem>
              </>
            )}
            <ConfirmButton
              size="sm"
              label={t('accounts.delete')}
              confirmLabel={t('accounts.confirmDelete')}
              disabled={busy}
              onConfirm={() => {
                setActionsOpen(false)
                onRemove()
              }}
            />
          </Popover>
        </>
      }
      footer={
        isGateway ? (
          <Row between wrap>
            <Text size="xs" tone="muted">
              {t('accounts.gatewayQuotaHint')}
            </Text>
            <Row gap="8px" wrap={false}>
              <Text size="xs" tone="muted">
                {t('accounts.autoSyncLabel')}
              </Text>
              <Switch
                checked={Boolean(account.autoSyncHostConfig)}
                disabled={busy || authInFlight}
                aria-label={t('accounts.autoSyncLabel')}
                onChange={onToggleAutoSync}
              />
            </Row>
          </Row>
        ) : null
      }
    >
      {!isGateway && account.ready && !(data?.status === 'ok' && !data.groups.length) ? (
        <QuotaDetails data={data} t={t} />
      ) : null}
    </AccountCard>
  )
}

export function AccountsTab({
  api,
  active = true,
  modelQuotaMode = 'acp',
  t = DEFAULT_T,
}: {
  api: AntigravityClientApi
  active?: boolean
  modelQuotaMode?: ModelQuotaMode
  t?: TranslateFn
}) {
  const [state, setState] = React.useState<AccountsResult | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<{ kind: 'ok' | 'error' | 'busy'; text: string } | null>(null)
  const [newAlias, setNewAlias] = React.useState('')
  const [showRtImport, setShowRtImport] = React.useState(false)
  const [refreshTokenInput, setRefreshTokenInput] = React.useState('')
  const [showGatewayImport, setShowGatewayImport] = React.useState(false)
  const [gatewayEdit, setGatewayEdit] = React.useState<Pick<AccountView, 'id' | 'gatewayUrl'> | null>(null)
  const gatewayEditId = gatewayEdit?.id ?? null
  const [replacement, setReplacement] = React.useState<{ id: string; source: 'editor' | 'host' | 'auto' } | null>(null)
  const [gatewayMode, setGatewayMode] = React.useState<'manual' | 'json'>('manual')
  const [gatewayUrlInput, setGatewayUrlInput] = React.useState('')
  const [gatewayApiKeyInput, setGatewayApiKeyInput] = React.useState('')
  const [gatewayProtocolInput, setGatewayProtocolInput] = React.useState('genai')
  const [gatewayDefaultModelInput, setGatewayDefaultModelInput] = React.useState('')
  const [gatewayJsonInput, setGatewayJsonInput] = React.useState('')
  const [confirmDiscard, setConfirmDiscard] = React.useState(false)
  const importOpen = showRtImport || showGatewayImport
  const importTrigger = React.useRef<HTMLButtonElement>(null)
  const importField = React.useRef<HTMLInputElement>(null)
  const jsonField = React.useRef<HTMLTextAreaElement>(null)
  const keepEditingRef = React.useRef<HTMLButtonElement>(null)
  const [installingCli, setInstallingCli] = React.useState(false)
  const [installProgress, setInstallProgress] = React.useState<CliInstallProgress | null>(null)
  const aliveRef = React.useRef(true)
  const accountsReqRef = React.useRef(0)
  const pollInflightRef = React.useRef(false)

  // При подтверждении защищаем черновик; при отмене или успешном импорте возвращаем фокус на исходную кнопку.
  React.useEffect(() => {
    if (!importOpen) {
      importTrigger.current?.focus()
      importTrigger.current = null
      return
    }
    const frame = requestAnimationFrame(() => {
      const target = confirmDiscard ? keepEditingRef.current : (importField.current ?? jsonField.current)
      target?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [importOpen, confirmDiscard])

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const applyAccountSnapshot = React.useCallback(
    (next: AccountsResult) => {
      setState(next)
      if (next.auth.phase === 'done') {
        setNotice({ kind: 'ok', text: resolveLocalizedMessage(t, next.auth, t('accounts.loginSuccess')) ?? '' })
        api.notifyAccountChanged({ invalidate: true })
      } else if (next.auth.phase === 'failed') {
        setNotice({ kind: 'error', text: resolveLocalizedMessage(t, next.auth, t('accounts.loginFailed')) ?? '' })
      } else if (next.cliInstalled) {
        setInstallProgress(null)
        setNotice((prev) => (prev?.kind === 'busy' ? null : prev))
      }
    },
    [api, t],
  )

  const refresh = React.useCallback(async () => {
    const reqId = ++accountsReqRef.current
    try {
      const result = await api.listAccounts()
      if (aliveRef.current && reqId === accountsReqRef.current) {
        setState(result)
        setNotice((prev) => (prev?.kind === 'error' ? null : prev))
      }
    } catch (error) {
      if (aliveRef.current && reqId === accountsReqRef.current) {
        setNotice({ kind: 'error', text: errorMessage(error) })
      }
    }
  }, [api])

  React.useEffect(() => {
    if (!active) return
    void refresh()
  }, [active, refresh])

  // 订阅 Host `watchEvents` 实时推送，登录完成、账号变更或 CLI 安装阶段推进时立即同步 UI。
  React.useEffect(() => {
    if (!active) return
    return api.subscribeHostEvents((event) => {
      if (event.kind === 'cli-install-progress') {
        if (event.installProgress) {
          setInstallProgress(event.installProgress)
          setNotice((prev) => (prev?.kind === 'busy' || prev?.kind === 'error' ? null : prev))
        } else if (event.message) {
          setNotice({ kind: 'busy', text: event.message })
        } else {
          setInstallProgress(null)
        }
        return
      }
      if (event.kind !== 'accounts-changed' && event.kind !== 'auth-changed') return
      const reqId = ++accountsReqRef.current
      void api.listAccounts().then(
        (next) => {
          if (aliveRef.current && reqId === accountsReqRef.current) {
            applyAccountSnapshot(next)
          }
        },
        () => undefined,
      )
    })
  }, [active, api, applyAccountSnapshot])

  // 等待浏览器授权或换码期间保留低频兜底轮询（Tab 不可见或页面隐藏时自动暂停，错误显式提示）。
  const authPhase = state?.auth.phase
  React.useEffect(() => {
    if (!active) return
    if (authPhase !== 'preparing' && authPhase !== 'waiting' && authPhase !== 'exchanging') return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (pollInflightRef.current) return
      pollInflightRef.current = true
      const reqId = ++accountsReqRef.current
      void api
        .listAccounts()
        .then(
          (next) => {
            if (aliveRef.current && reqId === accountsReqRef.current) {
              applyAccountSnapshot(next)
            }
          },
          (error) => {
            if (aliveRef.current && reqId === accountsReqRef.current) {
              setNotice({ kind: 'error', text: errorMessage(error) })
            }
          },
        )
        .finally(() => {
          pollInflightRef.current = false
        })
    }, 1_500)
    return () => clearInterval(timer)
  }, [active, api, authPhase, applyAccountSnapshot])

  const runAction = async (
    fn: () => Promise<AccountsResult>,
    notifyOptions: false | true | { invalidate?: boolean } = false,
  ) => {
    setBusy(true)
    try {
      const next = await fn()
      if (!aliveRef.current) return
      accountsReqRef.current += 1
      setState(next)
      if (next.auth.phase === 'failed') {
        setNotice({
          kind: 'error',
          text: resolveLocalizedMessage(t, next.auth) ?? resolveLocalizedMessage(t, next) ?? t('accounts.loginFailed'),
        })
      } else {
        const localized = resolveLocalizedMessage(t, next)
        if (localized) {
          setNotice({ kind: 'ok', text: localized })
        }
      }
      if (notifyOptions !== false || next.auth.phase === 'done') {
        const invalidate =
          next.auth.phase === 'done' || (typeof notifyOptions === 'object' && notifyOptions.invalidate === true)
        api.notifyAccountChanged({ invalidate })
      }
    } catch (error) {
      if (aliveRef.current) setNotice({ kind: 'error', text: errorMessage(error) })
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const handleInstallCli = async () => {
    setInstallingCli(true)
    setNotice(null)
    setInstallProgress({ phase: 'manifest' })
    try {
      const outcome = await api.installCli()
      if (!aliveRef.current) return
      setInstallProgress(null)
      setNotice({ kind: 'ok', text: resolveLocalizedMessage(t, outcome) ?? outcome.message })
      await refresh()
    } catch (error) {
      if (aliveRef.current) {
        setInstallProgress(null)
        setNotice({ kind: 'error', text: errorMessage(error) })
      }
    } finally {
      if (aliveRef.current) setInstallingCli(false)
    }
  }

  const auth = state?.auth
  const authInFlight = auth?.phase === 'preparing' || auth?.phase === 'waiting' || auth?.phase === 'exchanging'
  const cliInstallActive = installingCli || installProgress !== null
  const installProgressView = installProgress ? formatInstallProgress(installProgress, t) : null

  const startAddLogin = (method?: AccountLoginMethod) => {
    if (busy || authInFlight) return
    const alias = newAlias.trim()
    setNewAlias('')
    void runAction(() =>
      api.startAccountLogin({
        mode: 'add',
        ...(method ? { method } : {}),
        ...(alias ? { alias } : {}),
      }),
    )
  }

  const submitRtImport = () => {
    if (busy || authInFlight || !refreshTokenInput.trim()) return
    const alias = newAlias.trim()
    const token = refreshTokenInput.trim()
    void runAction(async () => {
      const next = await api.importAccountRefreshToken({
        mode: 'add',
        ...(alias ? { alias } : {}),
        refreshToken: token,
      })
      if (next.auth.phase === 'done') {
        setNewAlias('')
        setRefreshTokenInput('')
        setShowRtImport(false)
      }
      return next
    }, true)
  }

  const resetGatewayForm = () => {
    setGatewayEdit(null)
    setGatewayMode('manual')
    setGatewayUrlInput('')
    setGatewayApiKeyInput('')
    setGatewayProtocolInput('genai')
    setGatewayDefaultModelInput('')
    setGatewayJsonInput('')
    setShowGatewayImport(false)
  }

  const openGatewayEditor = (trigger: HTMLButtonElement | null, account?: AccountView) => {
    importTrigger.current = trigger
    setNotice(null)
    setShowRtImport(false)
    if (account) {
      setGatewayEdit({ id: account.id, gatewayUrl: account.gatewayUrl })
      setGatewayMode('manual')
      setGatewayUrlInput(account.gatewayUrl ?? '')
      setGatewayApiKeyInput('')
      setGatewayProtocolInput('genai')
      setGatewayDefaultModelInput('')
      setGatewayJsonInput('')
      setShowGatewayImport(true)
      return
    }
    setGatewayEdit(null)
    setShowGatewayImport(true)
  }

  const submitHostGatewayImport = () => {
    if (busy || authInFlight) return
    const alias = newAlias.trim()
    void runAction(async () => {
      const next = await api.importAccountGateway({
        mode: 'add',
        ...(alias ? { alias } : {}),
        source: 'host',
        // Разовый импорт не даёт разрешения на последующие чтения конфигурации хоста.
        autoSyncHostConfig: false,
      })
      if (next.auth.phase === 'done') {
        setNewAlias('')
        resetGatewayForm()
      }
      return next
    }, true)
  }

  const submitGatewayImport = () => {
    if (gatewaySubmitDisabled) return
    const alias = newAlias.trim()
    const isEdit = gatewayEditId !== null
    if (gatewayMode === 'json') {
      const configJson = gatewayJsonInput.trim()
      if (!configJson) return
      void runAction(async () => {
        const next = await api.importAccountGateway({
          mode: isEdit ? 'relogin' : 'add',
          ...(isEdit ? { id: gatewayEditId } : {}),
          ...(!isEdit && alias ? { alias } : {}),
          source: 'json',
          configJson,
        })
        if (next.auth.phase === 'done') {
          if (!isEdit) setNewAlias('')
          resetGatewayForm()
        }
        return next
      }, true)
      return
    }
    const url = gatewayUrlInput.trim()
    if (!url) return
    const apiKey = gatewayApiKeyInput.trim()
    const wireProtocol = gatewayProtocolInput.trim()
    const defaultModelId = gatewayDefaultModelInput.trim()
    void runAction(async () => {
      const next = await api.importAccountGateway({
        mode: isEdit ? 'relogin' : 'add',
        ...(isEdit ? { id: gatewayEditId } : {}),
        ...(!isEdit && alias ? { alias } : {}),
        source: 'manual',
        url,
        ...(apiKey ? { apiKey } : {}),
        ...(wireProtocol ? { wireProtocol } : {}),
        ...(defaultModelId ? { defaultModelId } : {}),
      })
      if (next.auth.phase === 'done') {
        if (!isEdit) setNewAlias('')
        resetGatewayForm()
      }
      return next
    }, true)
  }

  const hostGateway = state?.hostGateway
  const hasMatchingHostGatewayAccount = Boolean(
    hostGateway &&
      (state?.accounts ?? []).some((acc) => acc.authKind === 'gateway' && acc.gatewayHost === hostGateway.host),
  )
  const gatewayOriginalUrl = gatewayEdit?.gatewayUrl ?? ''
  const manualChanged = Boolean(
    gatewayUrlInput.trim() !== gatewayOriginalUrl.trim() ||
      gatewayApiKeyInput.trim() ||
      gatewayDefaultModelInput.trim() ||
      (gatewayProtocolInput.trim() || 'genai') !== 'genai',
  )
  const gatewaySubmitDisabled =
    busy ||
    authInFlight ||
    (gatewayMode === 'json'
      ? !gatewayJsonInput.trim()
      : !gatewayUrlInput.trim() || (gatewayEditId !== null && !manualChanged))
  const gatewayTarget = replacement
    ? state?.accounts.find((row) => row.id === replacement.id && row.authKind === 'gateway')
    : undefined

  // Для существующей карточки синхронизация сохраняет выбор автосинхронизации, а не включает его сама.
  const confirmReplacement = () => {
    if (busy || authInFlight || !replacement || !gatewayTarget) return
    const { id, source } = replacement
    setReplacement(null)
    if (source === 'editor') {
      if (gatewayEditId === id) submitGatewayImport()
      return
    }
    void runAction(
      async () => {
        const next = source === 'auto' ? await api.setAccountAutoSync(id, true) : await api.syncAccountHostGateway(id)
        if (gatewayEditId === id && next.auth.phase !== 'failed') resetGatewayForm()
        return next
      },
      { invalidate: true },
    )
  }
  const importDirty = showRtImport
    ? Boolean(refreshTokenInput)
    : Boolean(
        gatewayUrlInput !== gatewayOriginalUrl ||
          gatewayApiKeyInput ||
          gatewayJsonInput ||
          gatewayDefaultModelInput ||
          gatewayProtocolInput !== 'genai',
      )

  // Закрытие по Escape и явная отмена очищают секреты только после подтверждения.
  const closeImport = () => {
    setReplacement(null)
    setConfirmDiscard(false)
    setRefreshTokenInput('')
    setShowRtImport(false)
    resetGatewayForm()
    setNotice(null)
  }
  const requestCloseImport = () => {
    if (busy) return
    if (importDirty) setConfirmDiscard((current) => !current)
    else closeImport()
  }

  return (
    <Stack gap="12px">
      {notice && !importOpen && !hasUnsafeAuthUrl(auth) ? (
        <Notice
          kind={notice.kind}
          dismissible={notice.kind !== 'busy' && (state !== null || notice.kind !== 'error')}
          onDismiss={() => {
            setNotice(null)
          }}
          action={
            !state && notice.kind === 'error' ? (
              <Button
                size="sm"
                onClick={() => {
                  void refresh()
                }}
              >
                {t('accounts.retry')}
              </Button>
            ) : undefined
          }
        >
          {notice.text}
        </Notice>
      ) : null}

      <Row gap="8px" wrap>
        <TextInput
          type="text"
          aria-label={t('accounts.newAliasLabel')}
          placeholder={t('accounts.newAliasPlaceholder')}
          value={newAlias}
          onChange={(e) => setNewAlias(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              startAddLogin()
            }
          }}
        />
        <Button variant="primary" disabled={busy || authInFlight} onClick={() => startAddLogin('browser')}>
          {t('accounts.addBrowserLogin')}
        </Button>
        <Button disabled={busy || authInFlight} onClick={() => startAddLogin()}>
          {t('accounts.addLogin')}
        </Button>
        <Button
          disabled={busy || authInFlight}
          onClick={(event) => {
            importTrigger.current = event.currentTarget
            setNotice(null)
            setShowGatewayImport(false)
            setShowRtImport(true)
          }}
        >
          {t('accounts.importRt')}
        </Button>
        <Button disabled={busy || authInFlight} onClick={(event) => openGatewayEditor(event.currentTarget)}>
          {t('accounts.importGateway')}
        </Button>
        {state && !state.cliInstalled ? (
          <Button
            loading={cliInstallActive}
            disabled={cliInstallActive}
            onClick={() => {
              void handleInstallCli()
            }}
          >
            {cliInstallActive ? t('accounts.installingCli') : t('accounts.installCli')}
          </Button>
        ) : null}
      </Row>

      {hostGateway && !hasMatchingHostGatewayAccount ? (
        <Notice
          kind="info"
          action={
            <Button
              variant="primary"
              size="sm"
              disabled={busy || authInFlight}
              onClick={() => submitHostGatewayImport()}
            >
              {t('accounts.importHostGatewayAction')}
            </Button>
          }
        >
          {t('accounts.hostGatewayDetected', { host: hostGateway.host })}
        </Notice>
      ) : null}

      {installProgressView ? (
        <Card aria-label={t('accounts.installCliProgress')}>
          <QuotaProgressBar
            label={installProgressView.label}
            valueText={installProgressView.valueText}
            subtitle={installProgressView.subtitle}
            percent={installProgressView.percent}
            tone="brand"
          />
        </Card>
      ) : null}

      <Modal
        open={importOpen}
        onOpenChange={(open) => {
          if (!open) requestCloseImport()
        }}
        title={
          showRtImport
            ? t('accounts.importRtTitle')
            : gatewayEditId
              ? t('accounts.updateGatewayTitle')
              : t('accounts.importGatewayTitle')
        }
        size={showRtImport ? 'sm' : 'md'}
        showClose={false}
      >
        {confirmDiscard ? (
          <div role="alert">
            <Stack gap="12px">
              <strong>{t('ui.confirmDiscard')}</strong>
              <Row gap="8px" wrap>
                <Button ref={keepEditingRef} variant="primary" onClick={() => setConfirmDiscard(false)}>
                  {t('ui.keepEditing')}
                </Button>
                <Button variant="danger" onClick={closeImport}>
                  {t('settings.discard')}
                </Button>
              </Row>
            </Stack>
          </div>
        ) : (
          <Stack gap="10px">
            {notice?.kind === 'error' ? <Notice kind="error">{notice.text}</Notice> : null}
            {showRtImport ? (
              <Stack gap="8px">
                <Field label={t('accounts.importRtLabel')} required>
                  <SecretInput
                    ref={importField}
                    hideOnBlur
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={t('accounts.importRtLabel')}
                    placeholder={t('accounts.importRtPlaceholder')}
                    showLabel={t('accounts.showToken')}
                    hideLabel={t('accounts.hideToken')}
                    value={refreshTokenInput}
                    onChange={(e) => setRefreshTokenInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        submitRtImport()
                      }
                    }}
                  />
                </Field>
                <Row gap="8px" wrap>
                  <Button
                    variant="primary"
                    disabled={busy || authInFlight || !refreshTokenInput.trim()}
                    onClick={submitRtImport}
                  >
                    {t('accounts.importRtSubmit')}
                  </Button>
                  <Button disabled={busy} onClick={requestCloseImport}>
                    {t('accounts.importRtCancel')}
                  </Button>
                </Row>
              </Stack>
            ) : null}

            {showGatewayImport ? (
              <Stack gap="10px">
                <Row gap="6px" wrap>
                  <Chip
                    type="button"
                    disabled={busy}
                    active={gatewayMode === 'manual'}
                    onClick={() => setGatewayMode('manual')}
                  >
                    {t('accounts.gatewayModeManual')}
                  </Chip>
                  <Chip
                    type="button"
                    disabled={busy}
                    active={gatewayMode === 'json'}
                    onClick={() => setGatewayMode('json')}
                  >
                    {t('accounts.gatewayModeJson')}
                  </Chip>
                  <Button
                    size="sm"
                    disabled={busy || authInFlight}
                    onClick={() =>
                      gatewayEditId ? setReplacement({ id: gatewayEditId, source: 'host' }) : submitHostGatewayImport()
                    }
                  >
                    {hostGateway
                      ? t('accounts.importHostGatewayShort', { host: hostGateway.host })
                      : t('accounts.importHostGatewayAction')}
                  </Button>
                </Row>
                {gatewayEditId ? <Notice kind="warn">{t('accounts.replaceGatewayWarning')}</Notice> : null}
                <Text size="xs" tone="muted">
                  {t('accounts.importGatewayHint')}
                </Text>
                {gatewayMode === 'manual' ? (
                  <Stack gap="8px">
                    <Field label={t('accounts.gatewayUrlLabel')} required>
                      <TextInput
                        ref={importField}
                        type="url"
                        disabled={busy}
                        spellCheck={false}
                        placeholder={t('accounts.gatewayUrlPlaceholder')}
                        value={gatewayUrlInput}
                        onChange={(e) => setGatewayUrlInput(e.target.value)}
                      />
                    </Field>
                    <Field label={t('accounts.gatewayApiKeyLabel')}>
                      <SecretInput
                        hideOnBlur
                        disabled={busy}
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={t('accounts.gatewayApiKeyPlaceholder')}
                        showLabel={t('accounts.showToken')}
                        hideLabel={t('accounts.hideToken')}
                        value={gatewayApiKeyInput}
                        onChange={(e) => setGatewayApiKeyInput(e.target.value)}
                      />
                    </Field>
                    <Row gap="8px" wrap>
                      <Field label={t('accounts.gatewayProtocolLabel')}>
                        <TextInput
                          type="text"
                          disabled={busy}
                          spellCheck={false}
                          placeholder="genai"
                          value={gatewayProtocolInput}
                          onChange={(e) => setGatewayProtocolInput(e.target.value)}
                        />
                      </Field>
                      <Field label={t('accounts.gatewayDefaultModelLabel')}>
                        <TextInput
                          type="text"
                          disabled={busy}
                          spellCheck={false}
                          placeholder="gemini-4-helium"
                          value={gatewayDefaultModelInput}
                          onChange={(e) => setGatewayDefaultModelInput(e.target.value)}
                        />
                      </Field>
                    </Row>
                  </Stack>
                ) : (
                  <Field label={t('accounts.gatewayJsonLabel')}>
                    <Textarea
                      ref={jsonField}
                      rows={5}
                      disabled={busy}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={t('accounts.gatewayJsonPlaceholder')}
                      value={gatewayJsonInput}
                      onChange={(e) => setGatewayJsonInput(e.target.value)}
                    />
                  </Field>
                )}
                <Row gap="8px" wrap>
                  <Button
                    variant="primary"
                    disabled={gatewaySubmitDisabled}
                    onClick={() =>
                      gatewayEditId ? setReplacement({ id: gatewayEditId, source: 'editor' }) : submitGatewayImport()
                    }
                  >
                    {gatewayEditId ? t('accounts.updateGatewaySubmit') : t('accounts.importGatewaySubmit')}
                  </Button>
                  <Button disabled={busy} onClick={requestCloseImport}>
                    {t('accounts.importRtCancel')}
                  </Button>
                </Row>
              </Stack>
            ) : null}
          </Stack>
        )}
      </Modal>

      {replacement && gatewayTarget && !busy && !authInFlight ? (
        <ConfirmAction
          title={t('accounts.replaceGatewayTitle', { name: displayAccountAlias(gatewayTarget.alias, t) })}
          message={t(
            replacement.source === 'auto'
              ? 'accounts.autoSyncWarning'
              : replacement.source === 'host'
                ? 'accounts.syncGatewayWarning'
                : 'accounts.replaceGatewayWarning',
          )}
          cancelLabel={t('accounts.importRtCancel')}
          confirmLabel={t(
            replacement.source === 'auto' ? 'accounts.confirmAutoSync' : 'accounts.confirmReplaceGateway',
          )}
          onCancel={() => setReplacement(null)}
          onConfirm={confirmReplacement}
        />
      ) : null}

      {active && authInFlight && auth ? (
        <LoginProgress
          key={JSON.stringify([auth.phase, auth.accountId, auth.startedAt, auth.authUrl])}
          auth={auth}
          t={t}
          busy={busy}
          onCancel={() => void runAction(() => api.cancelAccountLogin())}
          onSubmit={(code) => void runAction(() => api.submitAccountCallback(code))}
        />
      ) : null}

      <SettingsGroup title={t('accounts.groupTitle')}>
        <Stack gap="10px">
          {state === null && !notice ? (
            <Text size="xs" tone="muted">
              {t('modelMenu.accountsLoading')}
            </Text>
          ) : state && state.accounts.length === 0 ? (
            <EmptyState
              surface="card"
              align="start"
              compact
              title={t('accounts.emptyTitle')}
              description={state.cliInstalled ? t('accounts.emptyDesc') : t('accounts.emptyCliHint')}
            />
          ) : null}
          {(state?.accounts ?? []).map((account) => (
            <ManagedAccount
              key={account.id}
              api={api}
              account={account}
              active={active}
              busy={busy}
              authInFlight={authInFlight}
              modelQuotaMode={modelQuotaMode}
              onActivate={() => {
                if (!account.ready) return
                void runAction(() => api.activateAccount(account.id), true)
              }}
              onRelogin={(method) => {
                void runAction(() =>
                  api.startAccountLogin({
                    mode: 'relogin',
                    ...(method ? { method } : {}),
                    id: account.id,
                  }),
                )
              }}
              onEditGateway={(trigger) => {
                openGatewayEditor(trigger, account)
              }}
              onSyncHostGateway={() => {
                setReplacement({ id: account.id, source: 'host' })
              }}
              onToggleAutoSync={(enabled) => {
                if (enabled) setReplacement({ id: account.id, source: 'auto' })
                else void runAction(() => api.setAccountAutoSync(account.id, false), false)
              }}
              onRemove={() => {
                void runAction(() => api.removeAccount(account.id), { invalidate: true })
              }}
              t={t}
            />
          ))}
        </Stack>
      </SettingsGroup>
    </Stack>
  )
}
