/**
 * 设置页「账号」标签：多账号卡片（切换 / 登录 / 重新登录 / 二次确认删除）、
 * 无头手动回调粘贴、已登录账号按需读取额度与官方 CLI 一键安装按钮。
 */
import React from 'react'
import { Button, Card, CodeBlock, ConfirmButton, Notice, Tag, TextInput } from 'dsh-provider-ui'
import type { AccountView, AccountsResult, QuotaSnapshot } from '../../shared/rpc-contract.js'
import { createStaticTranslator } from '../i18n.js'
import type { TranslateFn } from '../i18n.js'
import { DEFAULT_HOST_LOCALIZE } from '../host-message.js'
import type { HostMessageLocalizer } from '../host-message.js'
import type { AntigravityClientApi } from '../remote.js'
import { QuotaDetails } from '../quota-view.js'
import { CliInstallAction } from './CliInstallAction.js'
import type { CliInstallState } from './CliInstallAction.js'

const DEFAULT_T = createStaticTranslator('ru')

type LoginTarget = { mode: 'add' | 'relogin'; id?: string; alias?: string }

/** Переводим только сгенерированную метку; пользовательские имена и сохранённые данные не меняем. */
function accountLabel(account: AccountView, t: TranslateFn): string {
  const number = /^(?:账号|Аккаунт) (\d+)$/.exec(account.alias)?.[1]
  return number ? t('accounts.numbered', { number }) : account.alias
}

/** Если подписи совпадают, в действии и статусе показываем также адрес или устойчивый ID. */
function targetLabel(account: AccountView, accounts: AccountView[], t: TranslateFn): string {
  const label = accountLabel(account, t)
  const same = accounts.filter(row => !row.system && accountLabel(row, t) === label)
  if (same.length < 2) return label
  const uniqueEmail = account.email && !same.some(row => row.id !== account.id && row.email === account.email)
  return `${label} (${uniqueEmail ? account.email : account.id})`
}

/** Показываем, создаётся ли карточка или обновляется вход конкретного аккаунта. */
function loginLabel(target: LoginTarget, t: TranslateFn): string {
  return target.mode === 'relogin'
    ? t('accounts.reloginFor', { account: target.alias || target.id || '' })
    : t('accounts.addLogin') + (target.alias ? `: ${target.alias}` : '')
}

function AccountQuotaBlock({
  api,
  account,
  active,
  refreshVersion,
  t,
  localize,
}: {
  api: AntigravityClientApi
  account: AccountView
  active: boolean
  refreshVersion: number
  t: TranslateFn
  localize: HostMessageLocalizer
}) {
  const [data, setData] = React.useState<QuotaSnapshot | null>(null)
  const [refreshing, setRefreshing] = React.useState(false)
  const versionRef = React.useRef(0)

  const load = React.useCallback(async (force: boolean) => {
    const version = ++versionRef.current
    setRefreshing(true)
    try {
      const value = await api.readAccountQuota(account.id, force)
      if (version === versionRef.current) setData(value)
    } catch (error) {
      if (version === versionRef.current) {
        setData({
          status: 'error',
          updatedAt: new Date().toISOString(),
          groups: [],
          error: { code: 'request-failed', message: error instanceof Error ? error.message : String(error) },
        })
      }
    } finally {
      if (version === versionRef.current) setRefreshing(false)
    }
  }, [api, account.id])

  // Если вход обновился на скрытой вкладке, перечитаем квоту при её открытии.
  const loadedVersion = React.useRef(0)
  React.useEffect(() => {
    if (!active || !account.ready) return
    const force = loadedVersion.current !== refreshVersion
    loadedVersion.current = refreshVersion
    if (force) setData(null)
    void load(force)
    return () => { versionRef.current += 1 }
  }, [active, account.ready, load, refreshVersion])

  return (
    <div style={{ display: 'grid', gap: '6px', paddingTop: '6px', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16))' }}>
      <div className="dpui-row-between">
        <span className="dpui-field-desc">
          {data?.plan ? `${t('accounts.planPrefix')}${data.plan}` : t('accounts.planQuota')}
        </span>
        <Button disabled={refreshing || !account.ready} onClick={() => { void load(true) }}>
          {refreshing ? t('accounts.refreshing') : t('accounts.refreshQuota')}
        </Button>
      </div>
      {!account.ready ? (
        <span className="dpui-field-desc">{t('accounts.notReadyQuotaHint')}</span>
      ) : (
        <QuotaDetails data={data} showCredits={true} t={t} localize={localize} />
      )}
    </div>
  )
}

export function AccountsTab({
  api,
  backend,
  active = true,
  cliRefreshVersion = 0,
  onCliStateChange,
  t = DEFAULT_T,
  localize = DEFAULT_HOST_LOCALIZE,
}: {
  api: AntigravityClientApi
  backend: 'auto' | 'cli' | 'standalone'
  active?: boolean
  cliRefreshVersion?: number
  onCliStateChange?: (cli: CliInstallState) => void
  t?: TranslateFn
  localize?: HostMessageLocalizer
}) {
  const [state, setState] = React.useState<AccountsResult | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<{ kind: 'ok' | 'error' | 'busy'; text: string } | null>(null)
  const [newAlias, setNewAlias] = React.useState('')
  const [callbackUrl, setCallbackUrl] = React.useState('')
  const [showRtImport, setShowRtImport] = React.useState(false)
  const [refreshTokenInput, setRefreshTokenInput] = React.useState('')
  const [copiedState, setCopiedState] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const [installingCli, setInstallingCli] = React.useState(false)
  const aliveRef = React.useRef(true)
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const login = React.useRef<LoginTarget | undefined>(undefined)
  const previousAuth = React.useRef<AccountsResult['auth'] | undefined>(undefined)
  const actionVersion = React.useRef(0)
  const [quotaVersions, setQuotaVersions] = React.useState<Record<string, number>>({})

  // Один путь для ответа RPC, опроса и повторного открытия вкладки после callback.
  const receiveAuth = React.useCallback((next: AccountsResult) => {
    const { auth } = next
    const account = next.accounts.find(row => !row.system && row.id === auth.accountId)
    const previous = previousAuth.current
    previousAuth.current = auth
    if (!login.current || login.current.id !== auth.accountId) {
      // На старом хосте тип операции известен во время ожидания, но не по одной завершённой карточке.
      const mode = 'mode' in auth ? auth.mode : undefined
      const pending = auth.phase === 'preparing' || auth.phase === 'waiting' || auth.phase === 'exchanging'
      login.current = mode === 'add' || mode === 'relogin' ? { mode, id: auth.accountId }
        : pending ? { mode: account ? 'relogin' : 'add', id: auth.accountId } : undefined
    }
    if (login.current && account) login.current.alias = targetLabel(account, next.accounts, t)
    setState(next)
    if (auth.phase === 'waiting' || auth.phase === 'preparing' || auth.phase === 'exchanging') {
      setNotice(prev => prev?.text === t('accounts.statusUnavailable') ? null : prev)
      return
    }
    if (previous?.phase === auth.phase && previous.accountId === auth.accountId && previous.message === auth.message) return
    const label = account ? targetLabel(account, next.accounts, t) : login.current?.alias || auth.accountId
    if (auth.phase === 'failed') {
      const title = login.current?.mode === 'relogin' && label
        ? t('accounts.reloginFailed', { account: label }) : t('accounts.loginFailed')
      setNotice({ kind: 'error', text: auth.message ? `${title}: ${localize(auth.message)}` : title })
    } else if (auth.phase === 'done') {
      setCallbackUrl('')
      const title = login.current?.mode === 'relogin' && label
        ? t('accounts.reloginDone', { account: label })
        : t('accounts.loginSuccess') + (label ? `: ${label}` : '')
      const selection = account ? t(account.id === next.activeAccountId ? 'accounts.nowActive' : 'accounts.notActive') : ''
      // Старый хост мог посоветовать переключиться на уже активную карточку. Сохраняем диагностику частичного успеха.
      const legacySuccess = ['登录成功，已切换到该账号', '登录成功；点「使用此账号」切换', 'RT 导入成功，已切换到该账号', 'RT 导入成功；点「使用此账号」切换']
      const detail = auth.message && !legacySuccess.includes(auth.message) ? localize(auth.message) : ''
      const partial = Boolean(auth.message?.includes('ACP 登录态写入失败') || auth.message?.includes('acp_token.json'))
      setNotice({ kind: partial ? 'error' : 'ok', text: [title, selection, detail].filter(Boolean).join('. ') })
      if (account) {
        setQuotaVersions(prev => ({ ...prev, [account.id]: (prev[account.id] ?? 0) + 1 }))
        if (account.id === next.activeAccountId) api.notifyAccountChanged()
      }
    } else if (auth.phase === 'cancelled') {
      setCallbackUrl('')
      setNotice({ kind: 'ok', text: t('accounts.cancelled') })
    }
  }, [api, localize, t])

  const refresh = React.useCallback(async () => {
    const version = actionVersion.current
    try {
      const result = await api.listAccounts()
      if (aliveRef.current && version === actionVersion.current) {
        if (!previousAuth.current) setNotice(null)
        receiveAuth(result)
      }
    } catch (error) {
      if (aliveRef.current && version === actionVersion.current) setNotice({ kind: 'error', text: localize(error instanceof Error ? error.message : String(error)) })
    }
  }, [api, localize, receiveAuth])

  React.useEffect(() => {
    if (!active) return
    void refresh()
    return api.subscribeAccountChanged(() => { void refresh() })
  }, [active, api, backend, refresh])

  React.useEffect(() => {
    if (cliRefreshVersion > 0) void refresh()
  }, [cliRefreshVersion, refresh])

  React.useEffect(() => {
    if (!state || !onCliStateChange) return
    onCliStateChange({
      cliInstalled: state.cliInstalled,
      cliAutoInstallAvailable: state.cliAutoInstallAvailable,
      cliDownloadUrl: state.cliDownloadUrl,
    })
  }, [state?.cliInstalled, state?.cliAutoInstallAvailable, state?.cliDownloadUrl, onCliStateChange])

  // 等待浏览器授权或换码期间轮询登录状态
  const authPhase = state?.auth.phase
  React.useEffect(() => {
    if (authPhase !== 'preparing' && authPhase !== 'waiting' && authPhase !== 'exchanging') return
    let current = true
    let pending = false
    const timer = setInterval(async () => {
      if (pending) return
      pending = true
      try {
        const version = actionVersion.current
        const next = await api.listAccounts()
        if (current && version === actionVersion.current) receiveAuth(next)
      } catch {
        if (current) setNotice({ kind: 'error', text: t('accounts.statusUnavailable') })
      } finally { pending = false }
    }, 1_500)
    return () => { current = false; clearInterval(timer) }
  }, [api, authPhase, receiveAuth, t])

  // Обычное действие использует свой результат, а не сохранённую фазу предыдущего входа.
  const runAction = async (fn: () => Promise<AccountsResult>, target?: LoginTarget | 'account') => {
    actionVersion.current++
    if (target && target !== 'account') {
      login.current = target
      previousAuth.current = undefined
      setCallbackUrl('')
      setRefreshTokenInput('')
      setShowRtImport(false)
    }
    setBusy(true)
    setNotice(null)
    try {
      const next = await fn()
      if (!aliveRef.current) return
      if (target === 'account') {
        setState(next)
        previousAuth.current = next.auth
        if (next.message) setNotice({ kind: 'ok', text: localize(next.message) })
        api.notifyAccountChanged()
      } else {
        if (target?.mode === 'add') login.current = { ...target, id: next.auth.accountId }
        receiveAuth(next)
      }
    } catch (error) {
      const detail = localize(error instanceof Error ? error.message : String(error))
      const current = target === 'account' ? undefined : login.current
      if (aliveRef.current) setNotice({ kind: 'error', text: current ? `${loginLabel(current, t)}: ${detail}` : detail })
    } finally {
      actionVersion.current++
      if (aliveRef.current) setBusy(false)
    }
  }

  const handleInstallCli = async () => {
    setInstallingCli(true)
    setNotice({ kind: 'busy', text: t('accounts.installingCliNotice') })
    try {
      const outcome = await api.installCli()
      if (!aliveRef.current) return
      setNotice({ kind: 'ok', text: localize(outcome.message) })
      await refresh()
    } catch (error) {
      if (aliveRef.current) setNotice({ kind: 'error', text: localize(error instanceof Error ? error.message : String(error)) })
    } finally {
      if (aliveRef.current) setInstallingCli(false)
    }
  }

  const copyAuthUrl = (url: string) => {
    const done = (ok: boolean) => {
      if (!aliveRef.current) return
      setCopiedState(ok ? 'copied' : 'failed')
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined
        if (aliveRef.current) setCopiedState('idle')
      }, 2_000)
    }
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (clipboard && typeof clipboard.writeText === 'function') {
      void clipboard.writeText(url).then(() => done(true), () => done(false))
    } else {
      done(false)
    }
  }

  const auth = state?.auth
  const authInFlight = auth?.phase === 'preparing' || auth?.phase === 'waiting' || auth?.phase === 'exchanging'
  const isCliCodeFlow = React.useMemo(() => {
    const url = auth?.authUrl
    if (!url) return false
    if (typeof URL === 'function') {
      try {
        const redirect = new URL(url).searchParams.get('redirect_uri')
        return Boolean(redirect && new URL(redirect).hostname === 'antigravity.google')
      } catch { return false }
    }
    return /[?&]redirect_uri=https%3A%2F%2Fantigravity\.google%2Foauth-callback(?:[&#]|$)/i.test(url)
  }, [auth?.authUrl])
  const accounts = state?.accounts.filter(account => !account.system) ?? []
  const runtimeMissing = state?.runtimeAvailable === false || state?.resolvedBackend === 'none'
  const effectiveBackend: 'standalone' | 'cli' | 'none' =
    state?.resolvedBackend
      ?? (runtimeMissing
        ? 'none'
        : backend === 'standalone' || backend === 'cli'
          ? backend
          : state?.terminalLoginAvailable || state?.noBrowserLoginAvailable
            ? 'cli'
            : 'standalone')
  const useCliAddButtons = !runtimeMissing && effectiveBackend === 'cli'
    && (state?.terminalLoginAvailable === true || state?.noBrowserLoginAvailable === true)
  const locked = !state || busy || authInFlight || installingCli

  return (
    <div style={{ display: 'grid', gap: '12px' }}>
      {notice ? (
        <Notice kind={notice.kind}>
          <div className="dpui-row-between">
            <span>{notice.text}</span>
            {!state && notice.kind === 'error' ? (
              <Button onClick={() => { void refresh() }}>
                {t('accounts.retry')}
              </Button>
            ) : null}
          </div>
        </Notice>
      ) : null}

      {runtimeMissing ? (
        <Notice kind="busy">
          {t(
            backend === 'standalone'
              ? 'accounts.runtimeMissingStandalone'
              : backend === 'cli'
                ? 'accounts.runtimeMissingCli'
                : 'accounts.runtimeMissing',
          )}
        </Notice>
      ) : null}

      {!runtimeMissing && backend === 'auto' && state?.resolvedBackend && state.resolvedBackend !== 'none' ? (
        <span className="dpui-field-desc">
          {t(state.resolvedBackend === 'cli' ? 'accounts.autoResolvedCli' : 'accounts.autoResolvedStandalone')}
        </span>
      ) : null}

      {auth?.diagnosticLog?.length ? <details key={auth.startedAt ?? auth.accountId}>
        <summary>{t('accounts.loginJournal')}</summary>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{auth.diagnosticLog.join('\n')}</pre>
      </details> : null}

      <div className="dpui-row">
        <TextInput
          type="text"
          style={{ flex: '1 1 160px', width: 'auto' }}
          placeholder={t('accounts.newAliasPlaceholder')}
          value={newAlias}
          disabled={locked}
          onChange={(e) => setNewAlias(e.target.value)}
        />
        {useCliAddButtons ? (
          <>
            {state?.terminalLoginAvailable === true ? (
              <Button
                variant="primary"
                disabled={locked}
                onClick={() => {
                  const alias = newAlias.trim()
                  setNewAlias('')
                  setShowRtImport(false)
                  void runAction(() => api.startAccountLogin({ mode: 'add', terminal: true, ...(alias ? { alias } : {}) }), { mode: 'add', alias })
                }}
              >
                {t('accounts.addTerminalLogin')}
              </Button>
            ) : null}
            {state?.noBrowserLoginAvailable === true ? (
              <Button
                variant={state?.terminalLoginAvailable === true ? undefined : 'primary'}
                disabled={locked}
                onClick={() => {
                  const alias = newAlias.trim()
                  setNewAlias('')
                  setShowRtImport(false)
                  void runAction(() => api.startAccountLogin({ mode: 'add', noBrowser: true, ...(alias ? { alias } : {}) }), { mode: 'add', alias })
                }}
              >
                {t('accounts.addCliCodeLogin')}
              </Button>
            ) : null}
          </>
        ) : (
          <Button
            variant="primary"
            disabled={locked || runtimeMissing}
            onClick={() => {
              const alias = newAlias.trim()
              setNewAlias('')
              setShowRtImport(false)
              void runAction(() => api.startAccountLogin({ mode: 'add', ...(alias ? { alias } : {}) }), { mode: 'add', alias })
            }}
          >
            {t('accounts.addLogin')}
          </Button>
        )}
        <Button
          disabled={locked}
          onClick={() => setShowRtImport((open) => !open)}
        >
          {t('accounts.importRt')}
        </Button>
        {state ? (
          <CliInstallAction
            cliInstalled={state.cliInstalled}
            cliAutoInstallAvailable={state.cliAutoInstallAvailable}
            cliDownloadUrl={state.cliDownloadUrl}
            installing={installingCli}
            disabled={locked}
            onInstall={() => { void handleInstallCli() }}
            t={t}
          />
        ) : null}
      </div>

      {showRtImport && !authInFlight ? (
        <Card aria-label={t('accounts.importRtTitle')}>
          <div style={{ display: 'grid', gap: '8px' }}>
            <strong style={{ fontSize: '12px' }}>{t('accounts.importRtTitle')}</strong>
            <span className="dpui-field-desc">{t('accounts.importRtHint')}</span>
            <div className="dpui-row">
              <TextInput
                type="password"
                autoComplete="off"
                style={{ flex: '1 1 220px', width: 'auto' }}
                placeholder={t('accounts.importRtPlaceholder')}
                value={refreshTokenInput}
                disabled={busy}
                onChange={(e) => setRefreshTokenInput(e.target.value)}
              />
              <Button
                variant="primary"
                disabled={!refreshTokenInput.trim() || busy || authInFlight}
                onClick={() => {
                  const alias = newAlias.trim()
                  const rt = refreshTokenInput.trim()
                  void runAction(async () => {
                    const next = await api.importAccountRefreshToken({
                      mode: 'add',
                      ...(alias ? { alias } : {}),
                      refreshToken: rt,
                    })
                    if (aliveRef.current) {
                      setNewAlias('')
                      setRefreshTokenInput('')
                      setShowRtImport(false)
                    }
                    return next
                  }, { mode: 'add', alias })
                }}
              >
                {t('accounts.importRtSubmit')}
              </Button>
              <Button
                disabled={busy}
                onClick={() => {
                  setRefreshTokenInput('')
                  setShowRtImport(false)
                }}
              >
                {t('accounts.importRtCancel')}
              </Button>
            </div>
          </div>
        </Card>
      ) : null}

      {authInFlight ? (
        <Card aria-label={t('accounts.authInProgress')}>
          <div className="dpui-row-between">
            <div>
              {login.current ? <strong>{loginLabel(login.current, t)}</strong> : null}
              <div>{auth?.message ? localize(auth.message) : t('accounts.waitingAuth')}</div>
            </div>
            <Button disabled={busy} onClick={() => { void runAction(() => api.cancelAccountLogin()) }}>
              {t('accounts.cancelLogin')}
            </Button>
          </div>
          {auth?.authUrl ? (
            <div style={{ display: 'grid', gap: '8px' }}>
              <div className="dpui-row">
                <Button onClick={() => copyAuthUrl(auth.authUrl!)}>
                  {copiedState === 'copied'
                    ? t('accounts.copied')
                    : copiedState === 'failed'
                      ? t('accounts.copyFailed')
                      : t('accounts.copyAuthUrl')}
                </Button>
                <a href={auth.authUrl} target="_blank" rel="noreferrer noopener" style={{ fontSize: '12px' }}>
                  {t('accounts.openAuthPage')}
                </a>
              </div>
              <CodeBlock>{auth.authUrl}</CodeBlock>
              {auth.manualCallback !== false && <div className="dpui-row">
                <TextInput
                  type="text"
                  style={{ flex: '1 1 200px', width: 'auto' }}
                  placeholder={isCliCodeFlow ? t('accounts.cliCodePlaceholder') : t('accounts.callbackPlaceholder')}
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                />
                <Button
                  variant="primary"
                  disabled={!callbackUrl.trim() || busy}
                  onClick={() => {
                    const raw = callbackUrl.trim()
                    void runAction(async () => {
                      const next = await api.submitAccountCallback(raw)
                      if (aliveRef.current) setCallbackUrl('')
                      return next
                    })
                  }}
                >
                  {isCliCodeFlow ? t('accounts.submitCliCode') : t('accounts.submitCallback')}
                </Button>
              </div>}
            </div>
          ) : null}
        </Card>
      ) : null}

      <div style={{ display: 'grid', gap: '10px' }}>
        {state && !accounts.length ? <span className="dpui-field-desc">{t('accounts.empty')}</span> : null}
        {accounts.map((account) => (
          <Card key={account.id} as="article" active={account.active}>
            <div className="dpui-row-between">
              <div className="dpui-row">
                <strong>{accountLabel(account, t)}</strong>
                {account.email ? <span className="dpui-muted">{account.email}</span> : null}
                {account.active ? <Tag tone="ok">{t('accounts.activeTag')}</Tag> : null}
                <Tag>{account.ready ? t('accounts.readyTag') : t('accounts.notReadyTag')}</Tag>
              </div>
              <div className="dpui-row">
                {!account.active ? (
                  <Button
                    variant="primary"
                    disabled={locked || !account.ready}
                    onClick={() => { void runAction(() => api.activateAccount(account.id), 'account') }}
                  >
                    {t('accounts.useAccount')}
                  </Button>
                ) : null}
                {effectiveBackend === 'standalone' && <Button
                  disabled={locked || runtimeMissing}
                  aria-label={`${t('accounts.relogin')}: ${targetLabel(account, accounts, t)}`}
                  onClick={() => {
                    const target = { mode: 'relogin' as const, id: account.id }
                    void runAction(() => api.startAccountLogin(target), { ...target, alias: targetLabel(account, accounts, t) })
                  }}
                >
                  {t('accounts.relogin')}
                </Button>}
                {effectiveBackend === 'cli' && state?.terminalLoginAvailable === true && <Button
                  disabled={locked}
                  aria-label={`${t('accounts.terminalLogin')}: ${targetLabel(account, accounts, t)}`}
                  onClick={() => {
                    const target = { mode: 'relogin' as const, id: account.id }
                    void runAction(() => api.startAccountLogin({ ...target, terminal: true }), { ...target, alias: targetLabel(account, accounts, t) })
                  }}
                >{t('accounts.terminalLogin')}</Button>}
                {effectiveBackend === 'cli' && state?.noBrowserLoginAvailable === true && <Button
                  disabled={locked}
                  aria-label={`${t('accounts.cliCodeLogin')}: ${targetLabel(account, accounts, t)}`}
                  onClick={() => {
                    const target = { mode: 'relogin' as const, id: account.id }
                    void runAction(() => api.startAccountLogin({ ...target, noBrowser: true }), { ...target, alias: targetLabel(account, accounts, t) })
                  }}
                >{t('accounts.cliCodeLogin')}</Button>}
                <ConfirmButton
                  label={t('accounts.delete')}
                  confirmLabel={t('accounts.confirmDelete')}
                  disabled={locked}
                  onConfirm={() => { void runAction(() => api.removeAccount(account.id), 'account') }}
                />
              </div>
            </div>
            <AccountQuotaBlock api={api} account={account} active={active} refreshVersion={quotaVersions[account.id] ?? 0} t={t} localize={localize} />
          </Card>
        ))}
      </div>
    </div>
  )
}
