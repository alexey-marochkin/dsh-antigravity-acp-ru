import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
/** Web Client：由父作用域挂载 Remote，子作用域在命名空间就绪后注册 UI。 */
import {
  type DshComposerSlotProps,
  type DshModelMenuOptionsSlotProps,
  type DshModelMenuPaneSlotProps,
  type DshSettingsPageProps,
  type DshSettingsSectionIconProps,
  registerComposerDockSlot,
  registerComposerQuotaSlot,
  registerModelMenuOptionSlot,
  registerModelMenuPaneSlot,
  registerProviderSettings,
} from 'dsh-provider-ui'
import React from 'react'
import { startConflictRetry } from '../shared/retry.js'
import { PACKAGE_NAME, type QuotaPillPlacement } from '../shared/rpc-contract.js'
import { useBundleChanging } from './hooks.js'
import { registerClientLocales, resolveProviderUiMessages } from './i18n.js'
import { AgYModelMenuOption, AgYModelMenuPane, MODEL_MENU_PANE_KEY } from './model-menu.js'
import { AgYQuotaPill } from './quota-view.js'
import { createAntigravityClientApi, mountAntigravityRemote } from './remote.js'
import { AntigravitySettingsCard } from './settings/SettingsCard.js'

/** 插件管理页只在当前用户具备权限时提供导航。可选服务的增删由 Cordis 子作用域负责。 */
function observeService<K extends 'pluginNavigation' | 'pluginChanges'>(ctx: Context, name: K) {
  let current: Context[K] | undefined
  const listeners = new Set<() => void>()
  function update(value: Context[K] | undefined) {
    current = value
    for (const listener of listeners) listener()
  }
  ctx.inject([name], (scope) => {
    scope.effect(() => {
      update(scope.get(name))
      return () => update(undefined)
    })
  })
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const snapshot = () => current
  return { subscribe, snapshot }
}

const CLIENT_MOUNT_RETRY_MS = 100
const CLIENT_MOUNT_RETRY_LIMIT = 50

function AntigravityNavIcon({ size }: DshSettingsSectionIconProps) {
  return (
    <svg width={size} height={size} viewBox="4 4 28 28" fill="currentColor" aria-hidden="true">
      <path d="M15.6 8.4Q18 4 20.4 8.4L29.5 25.6Q30.3 27.3 28.3 26.8C23.9 25.6 21.3 22.8 18 16.1C14.7 22.8 12.1 25.6 7.7 26.8Q5.7 27.3 6.5 25.6Z" />
      <path d="M18 21.2Q19 24.1 22 25.2Q19 26.3 18 29.2Q17 26.3 14 25.2Q17 24.1 18 21.2Z" />
    </svg>
  )
}

type Navigation = ReturnType<typeof observeService<'pluginNavigation'>>
function useOpenSettings({ subscribe, snapshot }: Navigation) {
  const navigation = React.useSyncExternalStore(subscribe, snapshot, snapshot)
  return React.useMemo(
    () =>
      navigation
        ? () => {
            navigation.openBundle(PACKAGE_NAME)
          }
        : undefined,
    [navigation],
  )
}
function ConnectedQuotaPill({
  navigation,
  changes,
  ...props
}: React.ComponentProps<typeof AgYQuotaPill> & {
  navigation: Navigation
  changes: ReturnType<typeof observeService<'pluginChanges'>>
}) {
  const service = React.useSyncExternalStore(changes.subscribe, changes.snapshot, changes.snapshot)
  return (
    <AgYQuotaPill
      {...props}
      paused={useBundleChanging(service, PACKAGE_NAME)}
      onOpenSettings={useOpenSettings(navigation)}
    />
  )
}
// В DSH у слота сессии доступен useSession. Для субагента не запрашиваем даже каталог.
function QuotaSlot({
  slot,
  storeFor,
  ...props
}: React.ComponentProps<typeof ConnectedQuotaPill> & {
  slot: DshComposerSlotProps & { useSession?: (select: (session: { subagent?: unknown }) => boolean) => boolean }
  storeFor: (id: SessionId) => React.ComponentProps<typeof AgYQuotaPill>['store']
}) {
  if (slot.useSession?.((session) => Boolean(session.subagent))) return null
  return <ConnectedQuotaPill {...props} store={slot.sessionId ? storeFor(slot.sessionId as SessionId) : undefined} />
}

function ConnectedModelMenuPane({
  navigation,
  ...props
}: React.ComponentProps<typeof AgYModelMenuPane> & { navigation: Navigation }) {
  return <AgYModelMenuPane {...props} onOpenSettings={useOpenSettings(navigation)} />
}

const clientPlugin = {
  name: PACKAGE_NAME,
  inject: ['slots', 'remote', 'remote:settings', 'theme', 'uiResponsive', 'locale'],
  apply(ctx: Context): void {
    ctx.effect(
      () =>
        startConflictRetry({
          intervalMs: CLIENT_MOUNT_RETRY_MS,
          maxAttempts: CLIENT_MOUNT_RETRY_LIMIT,
          attempt: () => mountAntigravityRemote(ctx),
          release: (unmount) => unmount(),
          onFatal: (error) => {
            console.error(`[${PACKAGE_NAME}] remote 客户端挂载失败:`, error)
          },
        }),
      'antigravity-acp: mount remote',
    )

    ctx.inject(['remote:antigravity'], registerUi)
  },
}

function registerUi(ctx: Context): void {
  const locale = ctx.get('locale')
  const api = createAntigravityClientApi(ctx['remote:antigravity'], locale)
  const settingsRemote = ctx.remote
  const navigation = observeService(ctx, 'pluginNavigation')
  const changes = observeService(ctx, 'pluginChanges')
  ctx.effect(() => registerClientLocales(locale), 'antigravity-acp: locales')
  ctx.effect(() => api.startEventStream(), 'antigravity-acp: watch host events')

  function boundSettingsPage(props: DshSettingsPageProps) {
    const form = 'form' in props ? props.form : undefined
    return <AntigravitySettingsCard remote={settingsRemote} form={form} api={api} locale={locale} />
  }
  boundSettingsPage.displayName = 'AntigravityBoundSettingsPage'

  ctx.effect(
    () =>
      registerProviderSettings(
        ctx,
        {
          id: 'antigravity-acp',
          order: 42,
          label: () => 'Antigravity ACP',
          icon: AntigravityNavIcon,
          bundleKey: PACKAGE_NAME,
          messages: () => resolveProviderUiMessages(locale),
        },
        boundSettingsPage,
      ),
    'antigravity-acp: settings slots',
  )

  ctx.inject(['slots', 'modelDirectories'], (scope) => {
    // dsh-provider-ui передаёт портал, тему и размеры документа в оба слота одной сессии.
    const renderQuotaPill = (props: DshComposerSlotProps, slotPlacement: QuotaPillPlacement) => {
      return (
        <QuotaSlot
          slot={props}
          storeFor={(id) => scope.modelDirectories.directoryFor(id).store}
          slotPlacement={slotPlacement}
          api={api}
          remote={settingsRemote}
          locale={locale}
          changes={changes}
          navigation={navigation}
        />
      )
    }
    scope.effect(
      () =>
        registerComposerQuotaSlot(
          scope,
          {
            id: 'antigravity-quota',
            order: 1002,
            messages: () => resolveProviderUiMessages(locale),
          },
          (props) => renderQuotaPill(props, 'input-right'),
        ),
      'antigravity-acp: composer quota slot',
    )
    scope.effect(
      () =>
        registerComposerDockSlot(
          scope,
          {
            id: 'antigravity-quota-dock',
            order: 1002,
            messages: () => resolveProviderUiMessages(locale),
          },
          (props) => renderQuotaPill(props, 'composer-dock'),
        ),
      'antigravity-acp: dock quota slot',
    )

    const renderModelMenuOption = (props: DshModelMenuOptionsSlotProps) => {
      const sessionId = props.sessionId
      const store = sessionId ? scope.modelDirectories.directoryFor(sessionId as SessionId).store : undefined
      return <AgYModelMenuOption openPane={props.openPane} store={store} api={api} locale={locale} />
    }
    renderModelMenuOption.displayName = 'AntigravityBoundModelMenuOption'

    scope.effect(
      () =>
        registerModelMenuOptionSlot(
          scope,
          {
            id: 'antigravity-account-quota',
            order: 100,
            messages: () => resolveProviderUiMessages(locale),
          },
          renderModelMenuOption,
        ),
      'antigravity-acp: model menu option slot',
    )

    const renderModelMenuPane = (props: DshModelMenuPaneSlotProps) => (
      <ConnectedModelMenuPane
        locked={props.locked}
        reportFailure={props.reportFailure}
        api={api}
        locale={locale}
        navigation={navigation}
      />
    )
    renderModelMenuPane.displayName = 'AntigravityBoundModelMenuPane'

    scope.effect(
      () =>
        registerModelMenuPaneSlot(
          scope,
          {
            key: MODEL_MENU_PANE_KEY,
            messages: () => resolveProviderUiMessages(locale),
          },
          renderModelMenuPane,
        ),
      'antigravity-acp: model menu pane slot',
    )
  })
}

export default clientPlugin
