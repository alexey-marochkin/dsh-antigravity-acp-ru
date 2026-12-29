/**
 * DSH 模型选择器扩展：`conversation.input.model.options` + `conversation.input.model.pane`。
 *
 * - 根菜单入口仅在当前会话选中 `antigravity-acp` 时渲染，直接返回 `MenuItem`（零包裹 DOM、自动挂载样式并设置 `data-model-menu-pane`）；
 * - 根菜单仅同步读取客户端已缓存的额度快照，绝不在每次打开模型菜单时触发额外 RPC；
 * - 钻入子面板后按需拉取账号列表并订阅 `watchEvents` 与 SWR 额度，支持一键切换账号、手动刷新额度、空态快捷跳转设置与宿主 toast 错误提示。
 */
import {
  type DshModelMenuOptionsSlotProps,
  type DshModelMenuPaneSlotProps,
  EmptyState,
  MenuDivider,
  MenuGroup,
  MenuItem,
  MenuRadioItem,
  Notice,
  Row,
  Stack,
  Tag,
  Text,
  type TextTone,
  UiProvider,
} from 'dsh-provider-ui'
import React from 'react'
import { errorMessage } from '../shared/guards.js'
import { type AccountsResult, type AccountView, PROVIDER_ID, type QuotaSnapshot } from '../shared/rpc-contract.js'
import { ActionButton } from './ActionButton.js'
import { mergeQuotaUpdate, subscribeQuotaReset, useQuotaSnapshot } from './hooks.js'
import {
  buildProviderUiMessages,
  type ClientLocaleServiceLike,
  useClientLocaleTag,
  useClientTranslator,
} from './i18n.js'
import {
  displayAccountAlias,
  type ModelDirectoryStoreLike,
  QuotaDetails,
  summarizeModelQuota,
  useSelectedModel,
} from './quota-view.js'
import type { AntigravityClientApi } from './remote.js'

export const MODEL_MENU_PANE_KEY = 'antigravity-account-quota' as const

function useCachedQuotaSnapshot(api: AntigravityClientApi, active: boolean): QuotaSnapshot | null {
  const [data, setData] = React.useState<QuotaSnapshot | null>(() => api.getCachedCurrentQuota())

  React.useEffect(() => {
    if (!active) return
    setData(api.getCachedCurrentQuota())
    const offQuota = api.subscribeCurrentQuota((next) => {
      setData((prev) => mergeQuotaUpdate(prev, next))
    })
    const offReset = subscribeQuotaReset(api, () => {
      setData(api.getCachedCurrentQuota())
    })
    return () => {
      offQuota()
      offReset()
    }
  }, [api, active])

  return data
}

function summaryValueTone(tone: ReturnType<typeof summarizeModelQuota>['tone']): TextTone {
  if (tone === 'error') return 'error'
  if (tone === 'warn') return 'warn'
  return 'subtle'
}

export function AgYModelMenuOption({
  openPane,
  store,
  api,
  locale,
}: Pick<DshModelMenuOptionsSlotProps, 'openPane'> & {
  store?: ModelDirectoryStoreLike
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const { provider, model } = useSelectedModel(store)
  const isAcp = provider === PROVIDER_ID
  const cachedQuota = useCachedQuotaSnapshot(api, isAcp)

  if (!isAcp) return null

  let summaryText = ''
  let summaryTone: TextTone = 'subtle'
  if (cachedQuota && cachedQuota.groups.length > 0) {
    const summary = summarizeModelQuota(cachedQuota, model, t)
    if (summary.group) {
      summaryText = summary.stale ? `${summary.value} · ${t('ui.stale')}` : summary.value
      summaryTone = summaryValueTone(summary.tone)
    }
  }

  return (
    <MenuItem
      paneKey={MODEL_MENU_PANE_KEY}
      className="antigravity-model-menu-option"
      label={t('modelMenu.optionLabel')}
      value={
        summaryText ? (
          <Text as="span" size="xs" tone={summaryTone}>
            {summaryText}
          </Text>
        ) : undefined
      }
      onClick={() => {
        openPane({ key: MODEL_MENU_PANE_KEY, title: t('modelMenu.paneTitle') })
      }}
    />
  )
}

export function AgYModelMenuPane({
  locked,
  reportFailure,
  api,
  locale,
  onOpenSettings,
}: Pick<DshModelMenuPaneSlotProps, 'locked' | 'reportFailure'> & {
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
  onOpenSettings?: () => void
}) {
  const t = useClientTranslator(locale)
  const localeTag = useClientLocaleTag(locale)
  const uiMessages = React.useMemo(() => buildProviderUiMessages(t), [t])
  const [accountsState, setAccountsState] = React.useState<AccountsResult | null>(null)
  const [loadingAccounts, setLoadingAccounts] = React.useState(true)
  const [accountsError, setAccountsError] = React.useState<string | null>(null)
  const [switchingId, setSwitchingId] = React.useState<string | null>(null)
  const aliveRef = React.useRef(true)
  const reqSeqRef = React.useRef(0)
  const initialFocusDoneRef = React.useRef(false)
  const initialFocusBtnRef = React.useRef<HTMLButtonElement | null>(null)

  const {
    data: quota,
    refreshing,
    refresh,
  } = useQuotaSnapshot({
    api,
    enabled: true,
  })

  const loadAccounts = React.useCallback(async () => {
    const seq = ++reqSeqRef.current
    try {
      const next = await api.listAccounts()
      if (!aliveRef.current || seq !== reqSeqRef.current) return
      setAccountsState(next)
      setAccountsError(null)
    } catch (error) {
      if (!aliveRef.current || seq !== reqSeqRef.current) return
      setAccountsError(errorMessage(error))
    } finally {
      if (aliveRef.current && seq === reqSeqRef.current) {
        setLoadingAccounts(false)
      }
    }
  }, [api])

  React.useEffect(() => {
    aliveRef.current = true
    void loadAccounts()
    const offEvents = api.subscribeHostEvents((event) => {
      if (event.kind === 'accounts-changed' || event.kind === 'auth-changed') {
        void loadAccounts()
      }
    })
    return () => {
      aliveRef.current = false
      reqSeqRef.current += 1
      offEvents()
    }
  }, [api, loadAccounts])

  const handleSwitch = async ({ id: accountId, active: isActive, ready }: AccountView) => {
    if (!ready || isActive || locked || switchingId !== null) return
    setSwitchingId(accountId)
    setAccountsError(null)
    try {
      const next = await api.activateAccount(accountId)
      if (!aliveRef.current) return
      reqSeqRef.current += 1
      setAccountsState(next)
      api.notifyAccountChanged({ invalidate: false })
    } catch (error) {
      const message = errorMessage(error)
      if (aliveRef.current) setAccountsError(message)
      reportFailure(message)
    } finally {
      if (aliveRef.current) setSwitchingId(null)
    }
  }

  const accounts = accountsState?.accounts ?? []
  const autoFocusId = accounts.find((a) => a.active && a.ready)?.id ?? accounts.find((a) => a.ready)?.id

  React.useEffect(() => {
    if (locked || initialFocusDoneRef.current || loadingAccounts) return
    if (!autoFocusId && !onOpenSettings && refreshing) return
    const target = initialFocusBtnRef.current
    if (!target || target.disabled) return
    initialFocusDoneRef.current = true
    target.focus()
  }, [locked, loadingAccounts, autoFocusId, onOpenSettings, refreshing])

  return (
    <UiProvider locale={localeTag} messages={uiMessages}>
      <div
        className="antigravity-model-menu-pane"
        style={{ padding: '4px 6px', minWidth: '240px', boxSizing: 'border-box' }}
      >
        <Stack gap="6px">
          <MenuGroup label={t('modelMenu.accountsTitle')}>
            {accountsError ? <Notice kind="error">{accountsError}</Notice> : null}
            {loadingAccounts && accounts.length === 0 ? (
              <div style={{ padding: '4px 8px' }}>
                <Text size="xs" tone="muted">
                  {t('modelMenu.accountsLoading')}
                </Text>
              </div>
            ) : accounts.length === 0 ? (
              <EmptyState
                surface="plain"
                align="start"
                compact
                title={t('accounts.emptyTitle')}
                description={t('modelMenu.accountsEmpty')}
                action={
                  onOpenSettings ? (
                    <ActionButton
                      ref={initialFocusBtnRef}
                      role="menuitem"
                      icon="settings"
                      label={t('ui.settings')}
                      onClick={onOpenSettings}
                    />
                  ) : undefined
                }
              />
            ) : (
              accounts.map((account) => {
                const isSwitching = switchingId === account.id
                const subtitle =
                  account.authKind === 'gateway'
                    ? account.gatewayHost && account.alias !== `Gateway (${account.gatewayHost})`
                      ? account.gatewayHost
                      : undefined
                    : account.email && account.email !== account.alias
                      ? account.email
                      : undefined
                const trailing = !account.ready ? (
                  <Tag>{t('accounts.notReadyTag')}</Tag>
                ) : account.authKind === 'gateway' ? (
                  <Tag tone="brand">{t('accounts.gatewayTag')}</Tag>
                ) : undefined
                return (
                  <MenuRadioItem
                    key={account.id}
                    ref={account.id === autoFocusId ? initialFocusBtnRef : undefined}
                    checked={account.active}
                    loading={isSwitching}
                    disabled={!account.ready || locked || switchingId !== null}
                    className="antigravity-model-menu-account"
                    label={displayAccountAlias(account.alias, t)}
                    description={subtitle}
                    trailing={trailing}
                    onClick={() => {
                      void handleSwitch(account)
                    }}
                  />
                )
              })
            )}
            {onOpenSettings && accounts.some((row) => !row.ready) ? (
              <MenuItem
                ref={!autoFocusId ? initialFocusBtnRef : undefined}
                label={t('accounts.relogin')}
                description={t('models.goToAccounts')}
                onClick={onOpenSettings}
              />
            ) : null}
          </MenuGroup>

          <MenuDivider />

          <Stack gap="6px" style={{ padding: '2px 8px 4px' }}>
            <Row between wrap={false}>
              <Stack gap="0px">
                <Text size="xs" weight="medium" tone="subtle">
                  {t('modelMenu.quotaTitle')}
                </Text>
                {quota?.plan ? (
                  <Text size="xs" tone="caption" truncate>
                    {`${t('accounts.planPrefix')}${quota.plan}`}
                  </Text>
                ) : null}
              </Stack>
              <ActionButton
                ref={!autoFocusId && !onOpenSettings ? initialFocusBtnRef : undefined}
                role="menuitem"
                icon="refresh"
                label={refreshing ? t('accounts.refreshing') : t('quota.refresh')}
                variant="subtle"
                loading={refreshing}
                disabled={refreshing}
                onClick={() => {
                  void refresh(true)
                }}
              />
            </Row>
            <QuotaDetails data={quota} t={t} />
          </Stack>
        </Stack>
      </div>
    </UiProvider>
  )
}
