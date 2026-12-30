/**
 * Antigravity ACP 设置页（`SettingsPage` + `SettingsTabs` + `useOptimisticSettings`）。
 *
 * 自动感知 `useUi().embedded`，在设置侧栏（`section`）与插件管理配置页（`embedded`）双槽位下
 * 渲染原生的 DSH 视觉层级、乐观即时保存与只读态保护。
 */

import { type DshConfigPageForm, Notice, SettingsPage, SettingsTabs, Stack, UiProvider, useUi } from 'dsh-provider-ui'
import React from 'react'
import { errorMessage } from '../../shared/guards.js'
import { useAntigravitySettings } from '../hooks.js'
import {
  buildProviderUiMessages,
  type ClientLocaleServiceLike,
  useClientLocaleTag,
  useClientTranslator,
} from '../i18n.js'
import type { AntigravityClientApi, SettingsRemote } from '../remote.js'
import { AccountsTab } from './AccountsTab.js'
import { AdvancedTab } from './AdvancedTab.js'
import { ModelsTab } from './ModelsTab.js'

export function AntigravitySettingsCard({
  remote,
  form,
  api,
  locale,
}: {
  remote: SettingsRemote | undefined
  form?: DshConfigPageForm<Record<string, unknown>>
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const localeTag = useClientLocaleTag(locale)
  const uiMessages = React.useMemo(() => buildProviderUiMessages(t), [t])
  const ui = useUi()
  const [tab, setTab] = React.useState<'account' | 'models' | 'advanced'>('account')
  const {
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
  } = useAntigravitySettings(remote, api, t, form)

  const readOnly = settingsLoaded && !writable
  const hiddenSaveError = settings.errorOf('hiddenModels') ? errorMessage(settings.errorOf('hiddenModels')) : null

  return (
    <UiProvider locale={localeTag} messages={uiMessages}>
      <SettingsPage
        className="antigravity-settings-card"
        variant={ui.embedded ? 'embedded' : 'section'}
        title={ui.embedded ? undefined : t('settings.pageTitle')}
      >
        <SettingsTabs
          value={tab}
          onChange={setTab}
          ariaLabel={t('settings.tablist')}
          tabs={[
            {
              id: 'account',
              label: t('settings.tab.account'),
              keepMounted: true,
              content: (
                <AccountsTab
                  api={api}
                  active={tab === 'account'}
                  modelQuotaMode={settings.value.modelQuotaMode}
                  t={t}
                />
              ),
            },
            {
              id: 'models',
              label: t('settings.tab.models'),
              keepMounted: true,
              content: (
                <Stack gap="10px">
                  {settingsError ? <Notice kind="error">{settingsError}</Notice> : null}
                  {modelsError ? (
                    <Notice
                      kind={models.length ? 'warn' : 'error'}
                      role="alert"
                      dismissible
                      onDismiss={clearModelsError}
                    >
                      {modelsError}
                      {models.length ? ` ${t('models.cached')}` : null}
                    </Notice>
                  ) : null}
                  {readOnly ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
                  <ModelsTab
                    models={models}
                    hiddenModels={settings.value.hiddenModels}
                    disabled={!writable}
                    noAccount={noAccount}
                    loading={loadingModels}
                    refreshing={refreshingModels}
                    saveError={hiddenSaveError}
                    onRetrySave={() => {
                      void settings.retry('hiddenModels')
                    }}
                    onDismissSaveError={() => {
                      settings.clearError('hiddenModels')
                    }}
                    onGoToAccounts={() => {
                      setTab('account')
                    }}
                    onToggle={toggleModel}
                    onBatchToggle={batchToggleModels}
                    onRefresh={() => {
                      void loadModels(true)
                    }}
                    t={t}
                  />
                </Stack>
              ),
            },
            {
              id: 'advanced',
              label: t('settings.tab.advanced'),
              keepMounted: true,
              content: (
                <Stack gap="12px">
                  {settingsError ? <Notice kind="error">{settingsError}</Notice> : null}
                  {readOnly ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
                  <AdvancedTab settings={settings} disabled={!writable} api={api} active={tab === 'advanced'} t={t} />
                </Stack>
              ),
            },
          ]}
        />
      </SettingsPage>
    </UiProvider>
  )
}
