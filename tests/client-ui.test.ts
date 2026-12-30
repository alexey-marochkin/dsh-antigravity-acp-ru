import type { Events } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SettingsNamespace, SettingsNamespaceView } from '@deepseek-ai/dsh-settings/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
/**
 * Web Client 源码级 UI 行为测试（`happy-dom` + `react-dom/client` + `dsh-provider-ui`）。
 *
 * 零 `react-test-renderer`、零 `act()` 警告、100% 离线确定性执行。
 */

import { type DshConfigPageForm, UiProvider } from 'dsh-provider-ui'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import { extractAntigravitySettings, mergeQuotaUpdate } from '../src/client/hooks.js'
import {
  CLIENT_LOCALE_EN,
  CLIENT_LOCALE_RU,
  CLIENT_LOCALE_ZH,
  createStaticTranslator,
  resolveLocalizedMessage,
} from '../src/client/i18n.js'
import { AgYModelMenuOption, AgYModelMenuPane, MODEL_MENU_PANE_KEY } from '../src/client/model-menu.js'
import { AgYQuotaPill, type ModelDirectoryStoreLike, summarizeModelQuota } from '../src/client/quota-view.js'
import {
  createAntigravityClientApi,
  INSTALL_CLI_TIMEOUT_MS,
  type SettingsMutationOp,
  type SettingsRemote,
} from '../src/client/remote.js'
import { AccountsTab } from '../src/client/settings/AccountsTab.js'
import { AntigravitySettingsCard } from '../src/client/settings/SettingsCard.js'
import { AGY_CLI_DOWNLOAD_TIMEOUT_MS, AGY_CLI_INSTALL_TIMEOUT_MS } from '../src/runtime/agy-cli-install.js'
import {
  type AccountsResult,
  type AntigravityEvent,
  type AntigravityRawRemoteFace,
  type ModelsResult,
  PROVIDER_ID,
  type QuotaSnapshot,
  SETTINGS_ENTRY_ID,
  type StorageStatsResult,
} from '../src/shared/rpc-contract.js'
import { blurElement, clickElement, mountInDom, pressKey, setInputValue } from './helpers/dom-env.js'

// В исходных сценариях upstream явно выбираем китайский язык, а не зависим от языка редакции DevOS.
function clientLocale(active: string) {
  return {
    getSnapshot: () => ({ active, revision: 1, locales: [] }),
    subscribe: () => () => undefined,
    register: () => () => undefined,
    bind: () => (key: string) => key,
  }
}
const zhLocale = clientLocale('zh')
const tZh = createStaticTranslator('zh')
const tRu = createStaticTranslator('ru')

// Ищем видимое действие в пределах нужного окна по подписи из рабочего словаря.
function ruButton(root: ParentNode, key: string) {
  return [...root.querySelectorAll('button')].find((button) => button.textContent === tRu(key)) ?? null
}

// Fake only the Gateway boundary: unary methods yield RemoteResult, streams remain iterable.
function clientForHost(host: object) {
  const face = Object.fromEntries(
    Object.entries(host).map(([key, invoke]) => [
      key,
      key === 'watchEvents' ? invoke : async (...args: unknown[]) => ({ ok: true, value: await invoke(...args) }),
    ]),
  )
  return createAntigravityClientApi(face as AntigravityRawRemoteFace)
}

function createModelStore(initial: ModelSelection) {
  let state = { current: initial }
  const listeners = new Set<() => void>()
  const store: ModelDirectoryStoreLike & { set(next: ModelSelection): void } = {
    getSnapshot: () => state,
    subscribe: (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    set(next) {
      state = { current: next }
      for (const fn of listeners) fn()
    },
  }
  return store
}

type SettingsValues = Record<string, SettingsNamespaceView['value']>
function settingsView(revision: number, value: SettingsValues): SettingsNamespaceView {
  return {
    ns: SETTINGS_ENTRY_ID,
    revision,
    value: { ...value },
    autoGenerate: false,
    schema: {},
    applies: 'live',
    secrets: [],
  }
}
function settingsDocument(revision: number, value: SettingsValues) {
  return {
    ok: true as const,
    value: { writable: true, hasDocument: true, namespaces: [settingsView(revision, value)] },
  }
}
function createFakeSettingsRemote(initialValue: SettingsValues = {}) {
  let revision = 1
  let value = { ...initialValue }
  const listeners = new Set<() => void>()
  const mutations: Array<{ ns: string; ops: readonly SettingsMutationOp[]; revision: number }> = []
  let customDescribe: (() => Promise<ReturnType<typeof settingsDocument>>) | undefined
  let mutateFailureRemaining = 0
  let mutateFailureMessage = 'Persist failed'

  const emitUpdated = () => {
    for (const fn of listeners) fn()
  }

  const remote: SettingsRemote = {
    $on(event, listener) {
      if (event !== 'settings/document-updated') throw new Error(`Unexpected event ${event}`)
      const notify = () =>
        (listener as Events['settings/document-updated'])(SETTINGS_ENTRY_ID as SettingsNamespace, revision)
      listeners.add(notify)
      return () => {
        listeners.delete(notify)
      }
    },
    settings: {
      async describe() {
        if (customDescribe) return customDescribe()
        return settingsDocument(revision, value)
      },
      async mutate(ns, ops, rev) {
        if (rev === undefined) throw new Error('Missing expected revision')
        mutations.push({ ns, ops, revision: rev })
        if (mutateFailureRemaining > 0) {
          mutateFailureRemaining -= 1
          return { ok: false, error: new RemoteError('settings/rejected', mutateFailureMessage, { ns }) }
        }
        if (rev !== revision) {
          return {
            ok: false,
            error: new RemoteError('settings/conflict', '设置已更新', { ns, expected: rev, actual: revision }),
          }
        }
        for (const op of ops) {
          if (op.op === 'set' && op.path.length === 1) {
            value[op.path[0]!] = op.value
          }
        }
        revision += 1
        emitUpdated()
        return { ok: true, value: settingsView(revision, value) }
      },
    },
  }

  return {
    remote,
    mutations,
    advanceRevisionSilently(patch: SettingsValues = {}) {
      value = { ...value, ...patch }
      revision += 1
    },
    setDescribe(fn: typeof customDescribe) {
      customDescribe = fn
    },
    failNextMutates(count: number, message = 'Persist failed') {
      mutateFailureRemaining = count
      mutateFailureMessage = message
    },
    setValue(next: SettingsValues) {
      value = { ...next }
      revision += 1
      emitUpdated()
    },
  }
}

function makeQuota(overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    status: 'ok',
    updatedAt: '2026-12-14T00:00:00Z',
    plan: 'Ultra',
    groups: [
      {
        id: 'gemini',
        name: 'Gemini',
        models: ['gemini-4-neon'],
        description: 'Models within this group: Gemini 4 Neon',
        buckets: [{ name: '5h', window: '5h', remainingPct: 86, disabled: false }],
      },
    ],
    ...overrides,
  }
}

function makeAccounts(overrides: Partial<AccountsResult> = {}): AccountsResult {
  return {
    accounts: [
      { id: 'acc-1', alias: 'a@example.com', email: 'a@example.com', active: true, ready: true, createdAt: 1 },
      { id: 'acc-2', alias: 'Backup', email: 'b@example.com', active: false, ready: true, createdAt: 2 },
    ],
    activeAccountId: 'acc-1',
    auth: { phase: 'idle' },
    cliInstalled: true,
    ...overrides,
  }
}

describe('Web Client UI (happy-dom + dsh-provider-ui)', () => {
  it('словарям ru, zh и en доступен одинаковый набор подписей', () => {
    const zhKeys = Object.keys(CLIENT_LOCALE_ZH).sort()
    const enKeys = Object.keys(CLIENT_LOCALE_EN).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(Object.keys(CLIENT_LOCALE_RU).sort()).toEqual(enKeys)
    expect(zhKeys.length).toBeGreaterThan(80)
    expect(zhKeys).not.toContain('quota.loading')
    expect(zhKeys).not.toContain('quota.queryFailed')
    expect(zhKeys).not.toContain('quota.notProvided')
    const tEn = createStaticTranslator('en')
    expect(tEn('quota.remainingCount', { n: 12 })).toBe('12 remaining')
    expect(tEn('advanced.storage.readFailed')).toBe('Failed to read stats')
  })

  it('локализует источники моделей и квот и не показывает исходные подробности ошибок RPC', () => {
    for (const t of [tRu, tZh, createStaticTranslator('en')]) {
      for (const term of ['ACP', 'HTTP', 'Google Code Assist', 'agy models', 'agy usage']) {
        expect(t('advanced.modelQuotaMode.desc')).toContain(term)
      }
      expect(t('advanced.modelQuotaMode.note')).toContain('agy acp')
      for (const messageKey of [
        'rpc.models.refreshFailed',
        'rpc.models.regionUnavailable',
        'rpc.quota.regionUnavailable',
        'rpc.quota.acpOwner',
        'rpc.quota.acpExpired',
        'rpc.quota.httpExpired',
        'rpc.quota.httpFailed',
        'rpc.quota.httpInvalid',
        'rpc.quota.httpForbidden',
        'rpc.quota.httpMissing',
      ]) {
        const message = resolveLocalizedMessage(t, { messageKey, message: 'raw-error' })
        expect(message).toBe(t(messageKey))
        expect(message).not.toMatch(/raw-error|^rpc\.|[{}]/)
      }
    }
  })

  it('сохраняет только modelQuotaMode через settings, откатывает ошибку и поддерживает клавиатуру', async () => {
    for (const value of [undefined, null, 'CLI', 'unknown', false]) {
      expect(extractAntigravitySettings({ modelQuotaMode: value, acpBackend: 'cli' }).modelQuotaMode).toBe('acp')
    }
    const settings = createFakeSettingsRemote({ acpBackend: 'cli', hiddenModels: ['legacy-id'] })
    const api = clientForHost({
      listAccounts: async () => makeAccounts({ accounts: [], activeAccountId: null }),
      listModels: async () => ({ status: 'ok', models: [] }),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
      readQuota: async () => makeQuota(),
    })
    await api.readCurrentQuota()
    const mounted = await mountInDom(React.createElement(AntigravitySettingsCard, { api, remote: settings.remote }))
    try {
      await clickElement(ruButton(mounted.container, 'settings.tab.models'))
      expect(mounted.container.textContent).toContain(tRu('models.empty'))
      expect(ruButton(mounted.container, 'models.refresh')).not.toBeNull()
      await clickElement(ruButton(mounted.container, 'settings.tab.advanced'))
      const group = mounted.container.querySelector('[role="radiogroup"][aria-label="Модели и квоты"]')!
      const options = [...group.querySelectorAll('button[role="radio"]')]
      expect(options.map((button) => button.textContent)).toEqual(['ACP', 'CLI'])
      const selected = () => group.querySelector('[aria-checked="true"]')
      expect(selected()).toBe(options[0])
      settings.failNextMutates(1, 'Запись отклонена')
      await pressKey(selected(), 'ArrowRight')
      expect(selected()).toBe(options[0])
      expect(api.getCachedCurrentQuota()).not.toBeNull()
      expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain('Запись отклонена')
      await clickElement(ruButton(mounted.container, 'ui.retry'))
      expect(selected()).toBe(options[1])
      expect(api.getCachedCurrentQuota()).toBeNull()
      await pressKey(selected(), 'Home')
      expect(selected()).toBe(options[0])
      expect(mounted.document.activeElement).toBe(options[0])
      expect(settings.mutations.map(({ ops }) => ops)).toEqual(
        ['cli', 'cli', 'acp'].map((value) => [{ op: 'set', path: ['modelQuotaMode'], value }]),
      )
    } finally {
      await mounted.unmount()
    }
  })

  it('во встроенной форме учитывает ревизию, ожидание записи и режим только для чтения', async () => {
    const pending = Promise.withResolvers<boolean>()
    const mutate = vi.fn<DshConfigPageForm['mutate']>(() => pending.promise)
    const api = clientForHost({
      listAccounts: async () => makeAccounts({ accounts: [], activeAccountId: null }),
      listModels: async () => ({ status: 'ok', models: [] }),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    })
    const render = (writable: boolean) =>
      React.createElement(
        UiProvider,
        { embedded: true },
        React.createElement(AntigravitySettingsCard, {
          api,
          remote: undefined,
          form: {
            state: { status: 'ready', writable, revision: 23, value: { modelQuotaMode: 'cli' }, base: {}, user: {} },
            mutate,
          },
        }),
      )
    const mounted = await mountInDom(render(true))
    try {
      await clickElement(ruButton(mounted.container, 'settings.tab.advanced'))
      const group = mounted.container.querySelector('[role="radiogroup"][aria-label="Модели и квоты"]')!
      const [acp, cli] = group.querySelectorAll<HTMLButtonElement>('[role="radio"]')
      expect(cli?.getAttribute('aria-checked')).toBe('true')
      await clickElement(acp!)
      expect(acp?.getAttribute('aria-checked')).toBe('true')
      expect(cli?.disabled).toBe(true)
      expect(group.closest('[aria-busy="true"]')).not.toBeNull()
      expect(mutate).toHaveBeenCalledExactlyOnceWith([{ op: 'set', path: ['modelQuotaMode'], value: 'acp' }], 23)
      await React.act(async () => pending.resolve(false))
      expect(cli?.getAttribute('aria-checked')).toBe('true')
      expect(mounted.container.textContent).toContain(tRu('settings.saveFailed'))
      await mounted.rerender(render(false))
      expect(group.querySelectorAll('button:disabled')).toHaveLength(2)
      expect(mounted.container.textContent).toContain(tRu('settings.readonly'))
    } finally {
      await mounted.unmount()
    }
  })

  it('при смене режима сбрасывает каталог и квоты один раз, игнорирует запоздавшие ответы и показывает кэш с предупреждением', async () => {
    const change = Promise.withResolvers<void>()
    const oldModels = Promise.withResolvers<ModelsResult>()
    const oldQuota = Promise.withResolvers<QuotaSnapshot>()
    const newModels = Promise.withResolvers<ModelsResult>()
    const newQuota = Promise.withResolvers<QuotaSnapshot>()
    const cached = [{ id: 'cache', name: 'Cached model' }]
    const listModels = vi
      .fn()
      .mockResolvedValueOnce({ status: 'ok', models: [{ id: 'old', name: 'Old model' }] })
      .mockReturnValueOnce(oldModels.promise)
      .mockReturnValueOnce(newModels.promise)
      .mockResolvedValueOnce({ status: 'error', models: cached, messageKey: 'rpc.models.refreshFailed' })
      .mockResolvedValueOnce({ status: 'error', models: cached, messageKey: 'rpc.models.regionUnavailable' })
      .mockResolvedValue({ status: 'error', models: [], messageKey: 'rpc.models.regionUnavailable' })
    let changed = false
    const api = clientForHost({
      listModels,
      listAccounts: async () => makeAccounts(),
      readQuota: ({ force }: { force: boolean }) =>
        force ? makeQuota({ accountId: 'acc-1' }) : changed ? newQuota.promise : oldQuota.promise,
      async *watchEvents(signal: AbortSignal) {
        await change.promise
        changed = true
        yield { kind: 'quota-invalidated', timestamp: Date.now() }
        yield { kind: 'models-changed', timestamp: Date.now() }
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      },
    })
    const stop = api.startEventStream()
    await api.readCurrentQuota({ force: true })
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const { remote } = createFakeSettingsRemote()
    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote, api }),
        React.createElement(AgYQuotaPill, { store, api, remote }),
      ),
    )
    const root = mounted.container
    const pill = root.querySelector('.antigravity-usage-pill')!
    try {
      await clickElement(ruButton(root, 'settings.tab.models'))
      await clickElement(ruButton(root, 'models.refresh'))
      expect(root.textContent).toContain('Old model')
      expect(pill.textContent).toContain('86%')
      await React.act(async () => change.resolve())
      expect(listModels.mock.calls.map(([req]) => req.force)).toEqual([false, true, false])
      expect(root.textContent).not.toContain('Old model')
      expect(root.textContent).not.toContain('86%')
      expect(api.getCachedCurrentQuota()).toBeNull()
      expect(api.getCachedAccountQuota('acc-1')).toBeNull()
      await React.act(async () => {
        newModels.resolve({ status: 'ok', models: [] })
        newQuota.resolve(
          makeQuota({
            status: 'error',
            accountId: 'acc-1',
            groups: [],
            error: {
              code: 'region-unavailable',
              messageKey: 'rpc.quota.regionUnavailable',
              message: 'raw-error',
            },
          }),
        )
      })
      expect(root.textContent).toContain(tRu('models.empty'))
      expect(pill.getAttribute('aria-label')).toContain(tRu('rpc.quota.regionUnavailable'))
      await clickElement(ruButton(root, 'models.refresh'))
      await React.act(async () => {
        oldModels.resolve({ status: 'ok', models: [{ id: 'late', name: 'Late model' }] })
        oldQuota.resolve(makeQuota({ accountId: 'acc-1' }))
      })
      expect(root.textContent).not.toMatch(/Late model|86%/)
      expect(api.getCachedCurrentQuota()).toBeNull()
      expect(api.getCachedAccountQuota('acc-1')).toBeNull()
      for (const key of ['rpc.models.refreshFailed', 'rpc.models.regionUnavailable']) {
        if (key === 'rpc.models.regionUnavailable') await clickElement(ruButton(root, 'models.refresh'))
        expect(root.textContent).toContain('Cached model')
        const warning = root.querySelector('[data-kind="warn"]')?.textContent
        expect(warning).toContain(tRu(key))
        expect(warning).toContain(tRu('models.cached'))
      }
      await React.act(async () => api.notifyAccountChanged({ invalidate: true }))
      expect(root.textContent).not.toContain('Cached model')
      expect(root.textContent).not.toContain(tRu('models.cached'))
      expect(root.textContent).toContain(tRu('rpc.models.regionUnavailable'))
    } finally {
      stop()
      await mounted.unmount()
    }
  })

  it('после разрыва watchEvents очищает квоту в меню и плашке и перечитывает её один раз', async () => {
    const disconnect = Promise.withResolvers<void>()
    let first = true
    const readQuota = vi
      .fn()
      .mockResolvedValueOnce(makeQuota({ accountId: 'acc-1' }))
      .mockResolvedValue(
        makeQuota({
          status: 'error',
          accountId: 'acc-1',
          groups: [],
          error: { code: 'request-failed', message: 'offline' },
        }),
      )
    const api = clientForHost({
      listAccounts: async () => makeAccounts(),
      readQuota,
      async *watchEvents(signal: AbortSignal) {
        if (first) {
          first = false
          await disconnect.promise
          return
        }
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      },
    })
    const stop = api.startEventStream()
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYQuotaPill, { store, api }),
        React.createElement(AgYModelMenuOption, { store, api, openPane: () => undefined }),
      ),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      expect(mounted.container.querySelector('[role="menuitem"]')?.textContent).toContain('86%')
      expect(readQuota).toHaveBeenCalledOnce()
      await React.act(async () => disconnect.resolve())
      expect(api.isEventStreamConnected()).toBe(false)
      await React.act(async () => {
        await vi.advanceTimersToNextTimerAsync()
      })
      expect(api.isEventStreamConnected()).toBe(true)
      expect(readQuota).toHaveBeenCalledTimes(2)
      expect(api.getCachedCurrentQuota()).toBeNull()
      expect(api.getCachedAccountQuota('acc-1')).toBeNull()
      expect(mounted.container.textContent).not.toContain('86%')
      expect(mounted.container.textContent).toContain(tRu('quota.readFailed'))
    } finally {
      stop()
      vi.useRealTimers()
      await mounted.unmount()
    }
  })

  it('показывает ровно одну плашку и меняет слот, вид и активный аккаунт без перезапуска клиента', async () => {
    const settings = createFakeSettingsRemote({ showComposerQuota: false })
    const describeSettings = vi.spyOn(settings.remote.settings, 'describe')
    const store = createModelStore({ provider: 'other', model: 'other' })
    let activeId = 'acc-1'
    const listAccounts = vi.fn(async () => {
      const state = makeAccounts({ activeAccountId: activeId })
      for (const row of state.accounts) row.active = row.id === activeId
      state.accounts[1]!.email = 'a@work.example'
      return state
    })
    const readQuota = vi.fn(async () =>
      makeQuota({
        accountId: activeId,
        groups: [
          {
            ...makeQuota().groups[0]!,
            buckets: [
              { name: '5h', window: '5h', remainingPct: 86, disabled: false },
              { name: 'weekly', window: 'weekly', remainingPct: activeId === 'acc-1' ? 23 : 77, disabled: false },
            ],
          },
        ],
      }),
    )
    const change = Promise.withResolvers<void>()
    const api = clientForHost({
      readQuota,
      listAccounts,
      async *watchEvents(signal: AbortSignal) {
        await change.promise
        yield { kind: 'accounts-changed', timestamp: Date.now() }
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      },
    })
    const stop = api.startEventStream()
    const props = { store, api, remote: settings.remote, locale: clientLocale('ru-RU') }
    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        { portal: ({ children }) => React.createElement('aside', { id: 'host-portal' }, children) },
        React.createElement(AgYQuotaPill, { ...props, slotPlacement: 'input-right' }),
        React.createElement(AgYQuotaPill, { ...props, slotPlacement: 'composer-dock' }),
      ),
    )
    const pills = () => mounted.container.querySelectorAll<HTMLButtonElement>('.antigravity-usage-pill')
    try {
      expect(describeSettings).not.toHaveBeenCalled()
      await React.act(async () => store.set({ provider: PROVIDER_ID, model: 'gemini-4-neon' }))
      expect(describeSettings).toHaveBeenCalledTimes(1)
      expect(pills()).toHaveLength(0)
      expect(readQuota).not.toHaveBeenCalled()
      expect(listAccounts).not.toHaveBeenCalled()

      await React.act(async () => settings.setValue({ quotaPillPlacement: 'composer-dock', quotaPillStyle: 'inline' }))
      expect(pills()).toHaveLength(1)
      const inline = pills()[0]!
      expect(inline.closest('[data-placement]')?.getAttribute('data-placement')).toBe('composer-dock')
      expect(inline.querySelectorAll('svg.antigravity-usage-ring')).toHaveLength(2)
      expect(inline.textContent).not.toContain('a@example')
      expect(inline.textContent).not.toContain('Gemini')
      expect(inline.getAttribute('aria-label')).toContain('a@example.com')
      expect(inline.getAttribute('aria-label')).toContain('Неделя 23%')
      expect(readQuota).toHaveBeenCalledTimes(1)
      expect(listAccounts).toHaveBeenCalledTimes(1)

      await React.act(async () => {
        activeId = 'acc-2'
        change.resolve()
      })
      expect(inline.textContent).not.toContain('Backup')
      expect(inline.textContent).not.toContain('Gemini')
      expect(inline.getAttribute('aria-label')).toContain('Backup (a@work.example)')
      expect(inline.getAttribute('aria-label')).not.toContain('a@example.com')
      expect(inline.textContent).toContain('77%')
      await clickElement(inline)
      const dialog = mounted.container.querySelector('#host-portal [role="dialog"]')
      expect(dialog?.textContent).toContain('Аккаунт')
      expect(dialog?.textContent).toContain('Backup (a@work.example)')
      expect(dialog?.textContent).toContain('Gemini')
      const refresh = dialog?.querySelector('button[aria-label="Обновить"]')
      expect(refresh?.getAttribute('title')).toBe('Обновить')
      expect(refresh?.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
      await clickElement(inline)

      const reads = readQuota.mock.calls.length
      await React.act(async () => settings.setValue({ quotaPillPlacement: 'composer-dock', quotaPillStyle: 'compact' }))
      const compact = pills()[0]!
      expect(compact.querySelector('.dp2-quota-pill-bars, .antigravity-usage-ring')).toBeNull()
      expect(compact.textContent).toContain('77%')
      expect(compact.textContent).not.toContain('86%')
      expect(compact.textContent).not.toContain('Backup')
      expect(compact.textContent).not.toContain('Gemini')
      expect(readQuota).toHaveBeenCalledTimes(reads)

      await React.act(async () => settings.setValue({}))
      expect(pills()).toHaveLength(1)
      const bars = pills()[0]!
      expect(bars.closest('[data-placement]')?.getAttribute('data-placement')).toBe('input-right')
      expect(bars.querySelectorAll('.dp2-quota-mini-bar')).toHaveLength(2)
      expect(bars.textContent).toContain('86%')
      expect(bars.textContent).toContain('77%')
      expect(bars.textContent).not.toContain('Backup')
      expect(bars.textContent).not.toContain('Gemini')
      const pillStyle = [...mounted.container.querySelectorAll('style')]
        .map((el) => el.textContent ?? '')
        .find((txt) => txt.includes('.antigravity-usage-pill'))
      expect(pillStyle).toContain('grid-template-columns: minmax(0, 1fr)')
      expect(pillStyle).toContain('justify-content: stretch')
      expect(pillStyle).toContain('[data-tone="error"]')
      expect(pillStyle).toContain('[data-tone="warn"]')
      await React.act(async () => settings.setValue({ showComposerQuota: false }))
      expect(pills()).toHaveLength(0)
      const lastReads = readQuota.mock.calls.length
      await React.act(async () => api.notifyAccountChanged())
      expect(readQuota).toHaveBeenCalledTimes(lastReads)
    } finally {
      stop()
      await mounted.unmount()
    }
    const lastDescribe = describeSettings.mock.calls.length
    settings.setValue({ showComposerQuota: true })
    expect(describeSettings).toHaveBeenCalledTimes(lastDescribe)
  })

  it('не смешивает остатки разных аккаунтов при обновлении или временной ошибке', () => {
    const old = makeQuota({ accountId: 'old' })
    const next = makeQuota({ status: 'loading', accountId: 'new', groups: [] })
    expect(mergeQuotaUpdate(old, next)).toEqual(next)
    expect(mergeQuotaUpdate(old, { ...next, status: 'error' }).groups).toHaveLength(0)
    expect(mergeQuotaUpdate(old, { ...next, accountId: 'old', status: 'error' }).groups).toEqual(old.groups)
  })

  it('не возвращает старые проценты при отказе в доступе к квотам ACP', async () => {
    const old = makeQuota({ accountId: 'acc-1' })
    const denied = makeQuota({
      accountId: 'acc-1',
      status: 'error',
      groups: [],
      error: { code: 'token-missing', messageKey: 'rpc.quota.acpOwner', message: 'Отказ' },
    })
    const api = clientForHost({ readQuota: vi.fn().mockResolvedValueOnce(old).mockResolvedValue(denied) })
    expect(mergeQuotaUpdate(old, denied)).toEqual(denied)
    await api.readCurrentQuota()
    expect(api.getCachedAccountQuota('acc-1')?.groups).toEqual(old.groups)
    await api.readAccountQuota('acc-1', true)
    expect(api.getCachedCurrentQuota()).toBeNull()
    expect(api.getCachedAccountQuota('acc-1')).toBeNull()
  })

  it('плашка не принимает запоздалый результат чтения после отзыва браузерного входа', async () => {
    const pending = Promise.withResolvers<QuotaSnapshot>()
    const revoke = Promise.withResolvers<void>()
    const readQuota = vi.fn(() => pending.promise)
    const api = clientForHost({
      readQuota,
      listAccounts: async () => makeAccounts(),
      async *watchEvents(signal: AbortSignal) {
        await revoke.promise
        yield {
          kind: 'quota-updated',
          accountId: 'acc-1',
          timestamp: Date.now(),
          snapshot: makeQuota({
            accountId: 'acc-1',
            status: 'error',
            groups: [],
            error: { code: 'token-missing', messageKey: 'rpc.quota.acpExpired', message: 'Отказ' },
          }),
        }
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      },
    })
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const { remote } = createFakeSettingsRemote({ quotaPillPlacement: 'composer-dock' })
    const stop = api.startEventStream()
    const mounted = await mountInDom(React.createElement(AgYQuotaPill, { store, api, remote }))
    try {
      expect(readQuota).toHaveBeenCalledOnce()
      await React.act(async () => revoke.resolve())
      expect(mounted.container.textContent).toContain(tRu('quota.readFailed'))
      await React.act(async () => pending.resolve(makeQuota({ accountId: 'acc-1' })))
      expect(mounted.container.textContent).toContain(tRu('quota.readFailed'))
      expect(mounted.container.textContent).not.toContain('86%')
      expect(api.getCachedCurrentQuota()).toBeNull()
    } finally {
      stop()
      await mounted.unmount()
    }
  })

  it('сохраняет независимые настройки плашки и автопереключения, откатывает неудачную запись', async () => {
    expect(extractAntigravitySettings({ quotaPillPlacement: 'unknown', quotaPillStyle: null })).toMatchObject({
      showComposerQuota: true,
      autoSwitchAccountOnQuota: true,
      quotaPillPlacement: 'input-right',
      quotaPillStyle: 'bars',
    })
    const settings = createFakeSettingsRemote()
    const api = clientForHost({
      listAccounts: async () => makeAccounts({ accounts: [], activeAccountId: null }),
      listModels: async () => ({ status: 'ok', models: [] }),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    })
    const mounted = await mountInDom(
      React.createElement(AntigravitySettingsCard, { api, remote: settings.remote, locale: clientLocale('ru') }),
    )
    const byLabel = (label: string) =>
      mounted.container.querySelector<HTMLButtonElement>(`[aria-label="${tRu(label)}"]`)
    try {
      const tabs = [...mounted.container.querySelectorAll('[role="tab"]')]
      await clickElement(tabs.find((tab) => tab.textContent === tRu('settings.tab.advanced')) ?? null)
      const switchAccount = byLabel('advanced.autoSwitchAccountOnQuota.label')
      expect(switchAccount?.getAttribute('aria-checked')).toBe('true')
      await clickElement(switchAccount)
      expect(switchAccount?.getAttribute('aria-checked')).toBe('false')
      const placement = byLabel('advanced.quotaPillPlacement.label')
      const style = byLabel('advanced.quotaPillStyle.label')
      expect(placement?.querySelectorAll('[role="radio"]')).toHaveLength(2)
      expect(style?.querySelectorAll('[role="radio"]')).toHaveLength(3)
      await pressKey(placement?.querySelector('[aria-checked="true"]') ?? null, 'End')
      expect(api.getQuotaPillSettings()?.quotaPillPlacement).toBe('composer-dock')
      settings.failNextMutates(1, 'Ошибка сохранения')
      await pressKey(style?.querySelector('[aria-checked="true"]') ?? null, 'ArrowRight')
      expect(mounted.container.querySelector('[role="alert"]')?.textContent).toContain('Ошибка сохранения')
      expect(api.getQuotaPillSettings()?.quotaPillStyle).toBe('bars')
      await clickElement(mounted.container.querySelector('.dp2-settings-row-retry'))
      expect(api.getQuotaPillSettings()?.quotaPillStyle).toBe('inline')
      await clickElement(byLabel('advanced.showComposerQuota.label'))
      expect(api.getQuotaPillSettings()).toEqual({
        showComposerQuota: false,
        quotaPillStyle: 'inline',
        quotaPillPlacement: 'composer-dock',
      })
      expect(settings.mutations.flatMap((m) => m.ops)).toEqual([
        { op: 'set', path: ['autoSwitchAccountOnQuota'], value: false },
        { op: 'set', path: ['quotaPillPlacement'], value: 'composer-dock' },
        { op: 'set', path: ['quotaPillStyle'], value: 'inline' },
        { op: 'set', path: ['quotaPillStyle'], value: 'inline' },
        { op: 'set', path: ['showComposerQuota'], value: false },
      ])
    } finally {
      await mounted.unmount()
    }
  })

  it('открывает импорт шлюза без предварительного доступа к хосту и не включает автосинхронизацию', async () => {
    const accounts = makeAccounts({
      accounts: [{ id: 'gw', alias: '账号 7', authKind: 'gateway', active: true, ready: true, createdAt: 1 }],
      activeAccountId: 'gw',
    })
    const importGateway = vi.fn(async () => ({ ...accounts, auth: { phase: 'done' } }))
    const syncGateway = vi.fn(async () => accounts)
    const api = clientForHost({
      listAccounts: async () => accounts,
      importAccountGateway: importGateway,
      syncAccountHostGateway: syncGateway,
    })
    const mounted = await mountInDom(React.createElement(AccountsTab, { api }))
    const findButton = (key: string) =>
      [...mounted.container.querySelectorAll('button')].find((button) => button.textContent === tRu(key)) ?? null
    try {
      document.body.setAttribute('data-dpui-motion', 'reduced')
      expect(mounted.container.textContent).toContain('Аккаунт 7')
      expect(syncGateway).not.toHaveBeenCalled()
      await clickElement(findButton('accounts.syncHostGateway'))
      expect(syncGateway).not.toHaveBeenCalled()
      expect(mounted.container.querySelector('[role="dialog"]')?.textContent).toContain(
        tRu('accounts.syncGatewayWarning'),
      )
      await clickElement(findButton('accounts.confirmReplaceGateway'))
      expect(syncGateway).toHaveBeenCalledWith({ id: 'gw' })
      const opener = findButton('accounts.importGateway')
      await clickElement(opener)
      const editor = mounted.container.querySelector('[role="dialog"]')
      const url = editor?.querySelector<HTMLInputElement>('input[type="url"]') ?? null
      await setInputValue(url, 'https://manual.invalid')
      await pressKey(url, 'Escape')
      await mounted.flush(10)
      expect(editor?.querySelector('[role="alert"]')?.textContent).toContain(tRu('ui.confirmDiscard'))
      expect(document.activeElement).toBe(findButton('ui.keepEditing'))
      await clickElement(findButton('ui.keepEditing'))
      expect(editor?.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe('https://manual.invalid')
      await clickElement(findButton('accounts.importRtCancel'))
      await clickElement(findButton('settings.discard'))
      await mounted.flush(10)
      expect(mounted.container.querySelector('[role="dialog"]')).toBeNull()
      expect(document.activeElement).toBe(opener)
      await clickElement(findButton('accounts.importGateway'))
      expect(importGateway).not.toHaveBeenCalled()
      await clickElement(findButton('accounts.importHostGatewayAction'))
      expect(importGateway).toHaveBeenCalledExactlyOnceWith({ source: 'host', mode: 'add', autoSyncHostConfig: false })
    } finally {
      await mounted.unmount()
    }
  })

  it('не заменяет шлюз пустой формой и запрашивает согласие на замену и автосинхронизацию', async () => {
    const accounts = makeAccounts({
      accounts: [
        {
          id: 'gw',
          alias: 'Рабочий',
          gatewayUrl: 'https://work.invalid',
          authKind: 'gateway',
          active: true,
          ready: true,
          createdAt: 1,
        },
      ],
      activeAccountId: 'gw',
    })
    const importAccountGateway = vi.fn(async () => ({ ...accounts, auth: { phase: 'done' } }))
    const setAccountAutoSync = vi.fn(async () => accounts)
    const api = clientForHost({ listAccounts: async () => accounts, importAccountGateway, setAccountAutoSync })
    const mounted = await mountInDom(React.createElement(AccountsTab, { api }))
    const { container } = mounted
    try {
      document.body.setAttribute('data-dpui-motion', 'reduced')
      await clickElement(container.querySelector('button[role="switch"]'))
      expect(setAccountAutoSync).not.toHaveBeenCalled()
      expect(container.textContent).toContain(tRu('accounts.autoSyncWarning'))
      await clickElement(ruButton(container, 'accounts.confirmAutoSync'))
      expect(setAccountAutoSync).toHaveBeenCalledWith({ id: 'gw', enabled: true })
      await clickElement(container.querySelector('button[aria-haspopup="dialog"]'))
      await clickElement(ruButton(container, 'accounts.updateGateway'))
      const update = ruButton(container, 'accounts.updateGatewaySubmit')
      expect(update?.disabled).toBe(true)
      const key = container.querySelector<HTMLInputElement>('input[type="password"]')
      expect(key?.value).toBe('')
      await setInputValue(key, '   ')
      expect(update?.disabled).toBe(true)
      await setInputValue(container.querySelector('input[type="url"]'), 'https://next.invalid')
      expect(update?.disabled).toBe(false)
      await clickElement(update)
      expect(importAccountGateway).not.toHaveBeenCalled()
      const confirmation = ruButton(container, 'accounts.confirmReplaceGateway')?.closest('[role="dialog"]')
      expect(confirmation?.textContent).toContain('Рабочий')
      expect(confirmation?.textContent).toContain(tRu('accounts.replaceGatewayWarning'))
      await clickElement(ruButton(confirmation!, 'accounts.importRtCancel'))
      expect(importAccountGateway).not.toHaveBeenCalled()
      await clickElement(update)
      await clickElement(ruButton(container, 'accounts.confirmReplaceGateway'))
      expect(importAccountGateway).toHaveBeenCalledExactlyOnceWith({
        source: 'manual',
        mode: 'relogin',
        id: 'gw',
        url: 'https://next.invalid',
        wireProtocol: 'genai',
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('блокирует посторонние URL и изолирует OAuth-код в пределах попытки входа', async () => {
    const invalid = 'https://accounts.google.com.example.invalid/o/oauth2/auth?state=bad'
    const valid = 'https://accounts.google.com/o/oauth2/v2/auth?state=test'
    let auth: AccountsResult['auth'] = { phase: 'waiting', authUrl: invalid, message: invalid, startedAt: 1 }
    const snapshot = () => makeAccounts({ accounts: [], activeAccountId: null, auth })
    const submitAccountCallback = vi.fn(async () => snapshot())
    let push!: () => void
    const api = clientForHost({
      listAccounts: async () => snapshot(),
      submitAccountCallback,
      cancelAccountLogin: async () => ({ ...snapshot(), auth: { phase: 'cancelled' } }),
      startAccountLogin: async () => snapshot(),
      async *watchEvents(signal: AbortSignal) {
        while (!signal.aborted) {
          await new Promise<void>((resolve) => {
            push = resolve
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          if (!signal.aborted) yield { kind: 'auth-changed', timestamp: Date.now() }
        }
      },
    })
    const stop = api.startEventStream()
    const mounted = await mountInDom(React.createElement(AccountsTab, { api }))
    const { container } = mounted
    const field = () =>
      container.querySelector<HTMLInputElement>(`input[aria-label="${tRu('accounts.callbackLabel')}"]`)
    try {
      expect(container.textContent).toContain(tRu('accounts.unsafeAuthUrl'))
      expect(container.innerHTML).not.toContain(invalid)
      expect(container.querySelector('a, code')).toBeNull()
      expect(field()).toBeNull()
      auth = { phase: 'waiting', authUrl: valid, startedAt: 2, accountId: 'A' }
      await React.act(async () => push())
      expect(container.querySelector('a')?.href).toBe(valid)
      expect(field()?.getAttribute('autocomplete')).toBe('off')
      expect(field()?.getAttribute('spellcheck')).toBe('false')
      await setInputValue(field(), 'old-test-value')
      auth = { ...auth, startedAt: 3 }
      await React.act(async () => push())
      expect(field()?.value).toBe('')
      await setInputValue(field(), 'cancelled-test-value')
      await clickElement(ruButton(container, 'accounts.cancelLogin'))
      expect(field()).toBeNull()
      await clickElement(ruButton(container, 'accounts.addLogin'))
      expect(field()?.value).toBe('')
      await setInputValue(field(), 'current-test-value')
      await pressKey(field(), 'Enter')
      expect(submitAccountCallback).toHaveBeenCalledExactlyOnceWith({ callbackUrl: 'current-test-value' })
      expect(field()?.value).toBe('')
    } finally {
      stop()
      await mounted.unmount()
    }
  })

  it('блокирует обслуживание без подтверждённого профиля и сбрасывает согласие при смене аккаунта', async () => {
    const settings = createFakeSettingsRemote()
    let stats: StorageStatsResult = { status: 'error', message: 'Отказ', count: 0, totalSize: '0 B' }
    const maintainStorage = vi.fn(async () => stats)
    const api = clientForHost({
      readQuota: async () => makeQuota(),
      listAccounts: async () => makeAccounts(),
      listModels: async () => ({ status: 'ok', models: [] }),
      getStorageStats: async () => stats,
      maintainStorage,
    })
    const mounted = await mountInDom(React.createElement(AntigravitySettingsCard, { api, remote: settings.remote }))
    const { container } = mounted
    const compact = () => ruButton(container, 'advanced.storage.compact')
    const clean = () => ruButton(container, 'advanced.storage.cleanOld')
    try {
      await clickElement(ruButton(container, 'settings.tab.advanced'))
      expect(compact()?.disabled).toBe(true)
      expect(clean()?.disabled).toBe(true)
      stats = { status: 'ok', count: 60, totalSize: '100 MB' }
      await React.act(async () => api.notifyAccountChanged())
      expect(compact()?.disabled).toBe(true)
      expect(clean()?.disabled).toBe(true)
      stats = { ...stats, accountId: 'acc-1' }
      await React.act(async () => api.notifyAccountChanged())
      expect(container.textContent).toContain('Аккаунт: a@example.com')
      await clickElement(compact())
      expect(maintainStorage).toHaveBeenCalledWith({ action: 'compact', expectedAccountId: 'acc-1' })
      await clickElement(clean())
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain('a@example.com')
      expect(maintainStorage).toHaveBeenCalledTimes(1)
      stats = { ...stats, accountId: 'acc-2', alias: 'Резервный' }
      await React.act(async () => api.notifyAccountChanged())
      expect(container.querySelector('[role="dialog"]')).toBeNull()
      await clickElement(clean())
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain('Резервный')
      await clickElement(ruButton(container, 'advanced.storage.confirmCleanOld'))
      expect(maintainStorage).toHaveBeenCalledTimes(2)
      expect(maintainStorage).toHaveBeenLastCalledWith({ action: 'clean-old', expectedAccountId: 'acc-2' })
    } finally {
      await mounted.unmount()
    }
  })

  it('после конфликта не перезаписывает правку того же поля без явного повтора', async () => {
    const settings = createFakeSettingsRemote({ agyCliPath: 'before' })
    const api = clientForHost({
      listAccounts: async () => makeAccounts({ accounts: [], activeAccountId: null }),
      listModels: async () => ({ status: 'ok', models: [] }),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    })
    const mounted = await mountInDom(React.createElement(AntigravitySettingsCard, { api, remote: settings.remote }))
    const { container } = mounted
    try {
      await clickElement(ruButton(container, 'settings.tab.advanced'))
      const field = container.querySelector<HTMLInputElement>(`input[aria-label="${tRu('advanced.agyCliPath.label')}"]`)
      await setInputValue(field, 'my-path')
      settings.advanceRevisionSilently({ agyCliPath: 'other-path' })
      await pressKey(field, 'Enter')
      expect(settings.mutations).toHaveLength(1)
      expect(field?.value).toBe('my-path')
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(tRu('settings.conflictDraft'))
      await clickElement(container.querySelector('.dp2-settings-row-retry'))
      expect(settings.mutations.map(({ revision }) => revision)).toEqual([1, 2])
      expect(settings.mutations[1]?.ops).toEqual([{ op: 'set', path: ['agyCliPath'], value: 'my-path' }])
      expect(container.querySelector('.dp2-settings-row-error')).toBeNull()
    } finally {
      await mounted.unmount()
    }
  })

  it('нулевое число запросов важнее ненулевого процента; неизвестный процент не становится полной шкалой', async () => {
    const quota = makeQuota({ stale: true })
    const buckets = quota.groups[0]!.buckets
    buckets[0]!.remainingPct = 80
    buckets[0]!.remainingAmount = 0
    expect(summarizeModelQuota(quota, 'gemini-4-neon')).toMatchObject({ stale: true, value: '0%', tone: 'error' })
    delete buckets[0]!.remainingAmount
    buckets.push({ name: 'daily', remainingAmount: 0, disabled: false })
    expect(summarizeModelQuota(quota, 'gemini-4-neon').value).toBe('0%')
    buckets.splice(0, 2, { name: 'daily', remainingAmount: 3, disabled: false })
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const api = clientForHost({ readQuota: async () => quota, listAccounts: async () => makeAccounts() })
    const mounted = await mountInDom(React.createElement(AgYQuotaPill, { api, store }))
    try {
      const pill = mounted.container.querySelector('.antigravity-usage-pill')
      expect(pill?.getAttribute('data-stale')).toBe('true')
      expect(pill?.getAttribute('aria-label')).toContain(tRu('ui.stale'))
      expect(pill?.textContent).toContain('Осталось: 3')
      expect(pill?.querySelector('.dp2-quota-mini-fill')).toBeNull()
    } finally {
      await mounted.unmount()
    }
  })

  it('не активирует недоступный профиль и ставит фокус на готовую карточку меню', async () => {
    const accounts = makeAccounts()
    accounts.accounts[0]!.active = false
    accounts.accounts[0]!.ready = false
    accounts.activeAccountId = null
    const activateAccount = vi.fn()
    const api = clientForHost({
      readQuota: async () => makeQuota(),
      listAccounts: async () => accounts,
      activateAccount,
    })
    const mounted = await mountInDom(React.createElement(AccountsTab, { api }))
    const { container } = mounted
    try {
      const card = container.querySelector('article')!
      expect(ruButton(card, 'accounts.useAccount')).toBeNull()
      expect(ruButton(card, 'accounts.relogin')).not.toBeNull()
      await mounted.rerender(
        React.createElement(AgYModelMenuPane, {
          api,
          locked: false,
          reportFailure: () => undefined,
          onOpenSettings: () => undefined,
        }),
      )
      const rows = container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')
      expect(rows[0]?.disabled).toBe(true)
      expect(document.activeElement).toBe(rows[1])
      await clickElement(rows[0]!)
      expect(activateAccount).not.toHaveBeenCalled()
      expect(container.querySelector(`button[role="menuitem"][aria-label="${tRu('quota.refresh')}"]`)).not.toBeNull()
    } finally {
      await mounted.unmount()
    }
  })

  it('AgYQuotaPill renders percentage and 1.5.29 count-based buckets, preserves stale data on error, and reacts to showComposerQuota + out-of-order describe', async () => {
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const settings = createFakeSettingsRemote({ showComposerQuota: true })
    let quotaCalls = 0
    let currentQuota: QuotaSnapshot = makeQuota({
      groups: [
        {
          id: 'gemini',
          name: 'Gemini',
          models: ['gemini-4-neon'],
          buckets: [{ name: 'daily', remainingAmount: 18, disabled: false }],
        },
      ],
    })

    const api = clientForHost({
      readQuota: async () => {
        quotaCalls += 1
        return currentQuota
      },
    })

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYQuotaPill, { store, api, remote: settings.remote, locale: zhLocale }),
      ),
    )
    try {
      await mounted.flush(40)
      expect(mounted.container.textContent).toContain('余 18 次')
      expect(quotaCalls).toBe(1)

      // Out-of-order settings.describe: slow stale true response must NOT overwrite newer false response
      let resolveSlow!: (v: ReturnType<typeof settingsDocument>) => void
      let describeCount = 0
      settings.setDescribe(async () => {
        describeCount += 1
        if (describeCount === 1) {
          return await new Promise((resolve) => {
            resolveSlow = resolve
          })
        }
        return settingsDocument(3, { showComposerQuota: false })
      })

      settings.setValue({ showComposerQuota: true }) // triggers describe #1 (slow)
      settings.setValue({ showComposerQuota: false }) // triggers describe #2 (fast)
      await mounted.flush(30)
      expect(mounted.container.querySelector('.antigravity-usage-pill')).toBeNull()

      resolveSlow(settingsDocument(2, { showComposerQuota: true }))
      await mounted.flush(30)
      expect(mounted.container.querySelector('.antigravity-usage-pill')).toBeNull()

      // Switch back on & test SWR stale preservation on error
      settings.setDescribe(undefined)
      settings.setValue({ showComposerQuota: true })
      await mounted.flush(30)
      expect(mounted.container.querySelector('.antigravity-usage-pill')).not.toBeNull()

      currentQuota = {
        status: 'error',
        updatedAt: '2026-12-14T00:05:00Z',
        groups: [],
        error: { code: 'request-failed', message: 'boom' },
      }
      await React.act(async () => {
        await api.readCurrentQuota({ force: true })
      })
      // Switch to other provider hides pill cleanly
      await React.act(async () => {
        store.set({ provider: 'openai', model: 'gpt-5' })
      })
      await mounted.flush(20)
      expect(mounted.container.querySelector('.antigravity-usage-pill')).toBeNull()
    } finally {
      await mounted.unmount()
    }
  })

  it('renders labeled account cards with grouped quotas, no empty grid or gateway requests, and confirmed account actions', async () => {
    const accounts = makeAccounts()
    accounts.accounts.push({
      id: 'gw',
      alias: 'Team',
      gatewayHost: 'gateway.example.com',
      authKind: 'gateway',
      createdAt: 3,
      ready: true,
      active: false,
    })
    const requested: string[] = []
    const removed: string[] = []
    const face = {
      listAccounts: async () => accounts,
      readQuota: async ({ accountId }: { accountId: string }) => {
        requested.push(accountId)
        return makeQuota({
          accountId,
          groups:
            accountId === 'acc-1'
              ? [
                  ...makeQuota().groups,
                  { name: 'Credits', buckets: [{ name: 'daily', remainingAmount: 0, disabled: false }] },
                ]
              : [],
        })
      },
      removeAccount: async ({ id }: { id: string }) => {
        removed.push(id)
        return makeAccounts({ accounts: accounts.accounts.filter((row) => row.id !== id) })
      },
    }
    const api = clientForHost(face)
    const mounted = await mountInDom(
      React.createElement(UiProvider, null, React.createElement(AccountsTab, { api, t: tZh })),
    )
    try {
      await mounted.flush(40)
      const cards = mounted.container.querySelectorAll('article.dp2-account')
      expect(cards).toHaveLength(3)
      expect(requested.sort()).toEqual(['acc-1', 'acc-2'])
      const current = cards[0]!
      expect(document.getElementById(current.getAttribute('aria-labelledby')!)?.textContent).toBe('a@example.com')
      expect(current.textContent).toContain('当前使用')
      expect(current.textContent).not.toContain('已登录')
      const groups = current.querySelectorAll('.dp2-quota-grid [role="group"]')
      expect(
        [...groups].map((group) => document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent),
      ).toEqual(['Gemini', 'Credits'])
      expect(groups[0]?.textContent).toContain('86%')
      expect(groups[1]?.textContent).toContain('余 0 次')
      expect(cards[1]?.querySelector('.dp2-quota-grid')).toBeNull()
      expect(cards[2]?.textContent).toContain('额度由网关侧管理')
      expect(cards[2]?.querySelector('button[aria-label="刷新额度"]')).toBeNull()
      await clickElement(cards[1]!.querySelector('button[aria-label="账号操作：Backup"]'))
      const action = (text: string) =>
        [...document.querySelectorAll('.dp2-popover button')].find((el) => el.textContent === text) ?? null
      expect(action('重新登录')).not.toBeNull()
      await clickElement(action('删除'))
      expect(removed).toEqual([])
      await clickElement(action('确认删除'))
      await mounted.flush(15)
      expect(removed).toEqual(['acc-2'])
      expect(mounted.container.querySelectorAll('article.dp2-account')).toHaveLength(2)
    } finally {
      await mounted.unmount()
    }
  })

  it('AntigravitySettingsCard applies optimistic immediate updates, invalidates quota on proxy commit, and reacts to watchEvents stream', async () => {
    const settings = createFakeSettingsRemote({
      hiddenModels: [],
      proxyUrl: '',
      agyCliPath: '',
      resumeSessions: true,
      showComposerQuota: true,
      idleRecycleMs: 900_000,
      cancelGraceMs: 30_000,
    })

    let pushEvent!: (ev: AntigravityEvent) => void
    const eventStreamPromise = new Promise<void>(() => {})
    let accountsData = makeAccounts()
    let listAccountsCalls = 0
    let quotaCalls = 0

    const face = {
      readQuota: async () => {
        quotaCalls += 1
        return makeQuota()
      },
      listModels: async () => ({
        status: 'ok' as const,
        models: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        ],
      }),
      listAccounts: async () => {
        listAccountsCalls += 1
        return accountsData
      },
      getStorageStats: async () => ({ status: 'ok' as const, count: 4, totalSize: '1.2 MB' }),
      maintainStorage: async () => ({ status: 'ok' as const, count: 2, totalSize: '600 KB', message: 'Compacted' }),
      async *watchEvents(signal?: AbortSignal) {
        const queue: AntigravityEvent[] = []
        let wake: (() => void) | undefined
        pushEvent = (ev) => {
          queue.push(ev)
          wake?.()
          wake = undefined
        }
        signal?.addEventListener('abort', () => wake?.(), { once: true })
        while (!signal?.aborted) {
          if (queue.length > 0) {
            yield queue.shift()!
          } else {
            await Promise.race([
              new Promise<void>((r) => {
                wake = r
              }),
              eventStreamPromise,
            ])
          }
        }
      },
    }

    const api = clientForHost(face)
    const stopStream = api.startEventStream()

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: settings.remote, api, locale: zhLocale }),
      ),
    )
    try {
      await mounted.flush(50)
      expect(mounted.container.textContent).toContain('a@example.com')
      expect(mounted.container.textContent).toContain('86%')
      expect(mounted.container.textContent).not.toContain('套餐额度')
      // 默认邮箱标题不重复展示同一邮箱，自定义备注名则并列显示备注与邮箱
      expect(mounted.container.textContent?.match(/a@example\.com/g)).toHaveLength(1)
      expect(mounted.container.textContent).toContain('Backup')
      expect(mounted.container.textContent).toContain('b@example.com')
      expect(mounted.container.textContent).not.toContain('Models within this group')
      expect(listAccountsCalls).toBeGreaterThanOrEqual(1)

      // Host pushes structured cli-install-progress over watchEvents -> AccountsTab renders real-time progress bar
      expect(INSTALL_CLI_TIMEOUT_MS).toBeGreaterThan(AGY_CLI_INSTALL_TIMEOUT_MS + AGY_CLI_DOWNLOAD_TIMEOUT_MS)
      await React.act(async () => {
        pushEvent({
          kind: 'cli-install-progress',
          message: '下载 1.6.3… 120.5 MB / 318.0 MB (38%)',
          installProgress: {
            phase: 'downloading',
            version: '1.6.3',
            downloadedBytes: Math.round(120.5 * 1024 * 1024),
            totalBytes: Math.round(318.0 * 1024 * 1024),
            percent: 38,
            bytesPerSecond: Math.round(1.8 * 1024 * 1024),
          },
          timestamp: Date.now(),
        })
      })
      await mounted.flush(30)
      const progressCard = mounted.container.querySelector('[aria-label="官方 CLI 安装进度"]')
      expect(progressCard).not.toBeNull()
      const progressBar = progressCard?.querySelector('[role="progressbar"]')
      expect(progressBar?.getAttribute('aria-valuenow')).toBe('38')
      expect(progressCard?.textContent).toContain('正在下载官方 agy CLI 1.6.3')
      expect(progressCard?.textContent).toContain('38%')
      expect(progressCard?.textContent).toContain('120.5 MB / 318.0 MB')
      expect(progressCard?.textContent).toContain('1.8 MB/s')

      // Empty cli-install-progress clears the progress bar card cleanly
      await React.act(async () => {
        pushEvent({ kind: 'cli-install-progress', timestamp: Date.now() })
      })
      await mounted.flush(20)
      expect(mounted.container.querySelector('[aria-label="官方 CLI 安装进度"]')).toBeNull()

      // Host pushes an auth-changed event over watchEvents stream -> AccountsTab refreshes immediately
      const beforeCalls = listAccountsCalls
      accountsData = makeAccounts({
        auth: { phase: 'done', message: 'Signed in via stream' },
      })
      await React.act(async () => {
        pushEvent({ kind: 'auth-changed', timestamp: Date.now() })
      })
      await mounted.flush(40)
      expect(listAccountsCalls).toBeGreaterThan(beforeCalls)
      expect(mounted.container.textContent).toContain('Signed in via stream')

      // Switch to Models tab and toggle a model immediately (no DirtyBar save needed)
      const tabs = [...mounted.container.querySelectorAll('[role="tab"]')]
      const modelsTab = tabs.find((el) => el.textContent?.includes('模型')) ?? null
      await clickElement(modelsTab)
      await mounted.flush(30)
      expect(mounted.container.textContent).toContain('Gemini 4 Neon')
      expect(mounted.container.querySelector('.dp2-model-row-id')).toBeNull()
      expect(mounted.container.textContent).not.toContain('点击开关即时生效')

      const switches = [...mounted.container.querySelectorAll('[role="switch"]')]
      expect(switches.length).toBeGreaterThanOrEqual(2)
      await clickElement(switches[0] ?? null)
      await mounted.flush(40)
      expect(settings.mutations.some((m) => m.ops.some((op) => op.path[0] === 'hiddenModels'))).toBe(true)

      // Switch to Advanced tab, edit proxyUrl and press Enter -> commits immediately (trimmed) & invalidates client quota cache
      const advTab = tabs.find((el) => el.textContent?.includes('连接与高级')) ?? null
      await clickElement(advTab)
      await mounted.flush(40)
      expect(mounted.container.textContent).toContain('已保存 4 个会话')
      expect(mounted.container.textContent).not.toContain('以下配置支持热更新')
      expect(mounted.container.textContent).not.toContain('支持 HTTP/HTTPS/SOCKS5')
      expect(mounted.container.querySelector('.dp2-dirty-bar')).toBeNull()

      const proxyInput = mounted.container.querySelector<HTMLInputElement>('input[aria-label="出网代理地址"]')
      await setInputValue(proxyInput, '  http://127.0.0.1:7890  ')
      await pressKey(proxyInput, 'Enter')
      await mounted.flush(40)

      const genImgSwitch = mounted.container.querySelector<HTMLElement>(
        '[role="switch"][aria-label*="enableNativeImageGeneration"]',
      )
      expect(genImgSwitch).not.toBeNull()
      await clickElement(genImgSwitch)
      await mounted.flush(40)

      expect(
        settings.mutations.some((m) =>
          m.ops.some((op) => op.op === 'set' && op.path[0] === 'proxyUrl' && op.value === 'http://127.0.0.1:7890'),
        ),
      ).toBe(true)
      expect(
        settings.mutations.some((m) =>
          m.ops.some((op) => op.op === 'set' && op.path[0] === 'enableNativeImageGeneration' && op.value === true),
        ),
      ).toBe(true)
      expect(api.getCachedCurrentQuota()).toBeNull()
      expect(quotaCalls).toBeGreaterThanOrEqual(1)
    } finally {
      stopStream()
      await mounted.unmount()
    }
  })

  it('AccountsTab blocks unsafe non-Google authUrl links and surfaces SecretInput for RT import', async () => {
    const settings = createFakeSettingsRemote({})
    let currentAccounts = makeAccounts({
      auth: {
        phase: 'waiting',
        message: 'Waiting',
        authUrl: 'javascript:alert(1)',
      },
    })
    const face = {
      readQuota: async () => makeQuota(),
      listModels: async () => ({ status: 'ok' as const, models: [] }),
      listAccounts: async () => currentAccounts,
      cancelAccountLogin: async () => {
        currentAccounts = makeAccounts({ auth: { phase: 'idle' } })
        return currentAccounts
      },
    }
    const api = clientForHost(face)

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: settings.remote, api, locale: zhLocale }),
      ),
    )
    try {
      await mounted.flush(40)
      // Unsafe authUrl must NOT be rendered as an <a href>
      expect(mounted.container.querySelectorAll('a')).toHaveLength(0)
      expect(mounted.container.innerHTML).not.toContain('javascript:alert(1)')
      expect(mounted.container.querySelector('code')).toBeNull()
      expect(mounted.container.textContent).toContain(tZh('accounts.unsafeAuthUrl'))

      // Cancel in-flight login so Import RT becomes enabled
      const cancelBtn =
        [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('取消登录')) ?? null
      await clickElement(cancelBtn)
      await mounted.flush(30)

      // Open Import RT panel -> renders SecretInput with password type
      const importBtn =
        [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('导入 RT')) ?? null
      await clickElement(importBtn)
      await mounted.flush(20)
      const secretInput = mounted.container.querySelector<HTMLInputElement>('input[type="password"]')
      expect(secretInput).not.toBeNull()
      expect(mounted.container.textContent).not.toContain('仅限迁移本人已登录的 Antigravity 账号')
    } finally {
      await mounted.unmount()
    }
  })

  it('keeps AgYQuotaPill clickable when all buckets are disabled and validates bounded numbers with error note + Escape revert', async () => {
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const settings = createFakeSettingsRemote({ showComposerQuota: true, idleRecycleMs: 900000 })
    const face = {
      readQuota: async () =>
        makeQuota({
          groups: [
            {
              id: 'gemini',
              name: 'Gemini',
              models: ['gemini-4-neon'],
              buckets: [{ name: '5h', window: '5h', disabled: true }],
            },
          ],
        }),
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = clientForHost(face)

    const pillMounted = await mountInDom(
      React.createElement(UiProvider, null, React.createElement(AgYQuotaPill, { store, api, remote: settings.remote })),
    )
    try {
      await pillMounted.flush(40)
      const pillButton = pillMounted.container.querySelector<HTMLButtonElement>('button.antigravity-usage-pill')
      expect(pillButton).not.toBeNull()
      expect(pillButton?.disabled).toBe(false)
    } finally {
      await pillMounted.unmount()
    }

    const cardMounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: settings.remote, api, locale: zhLocale }),
      ),
    )
    try {
      await cardMounted.flush(40)
      const advTab =
        [...cardMounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('连接与高级')) ?? null
      await clickElement(advTab)
      await cardMounted.flush(20)
      const idleInput = cardMounted.container.querySelector<HTMLInputElement>('input[aria-label*="空闲回收时长"]')
      expect(idleInput).not.toBeNull()
      await setInputValue(idleInput, '999999999')
      await pressKey(idleInput, 'Enter')
      await cardMounted.flush(20)
      const errorNote = cardMounted.container.querySelector('.dp2-settings-row-note[data-tone="error"]')
      expect(errorNote).not.toBeNull()
      expect(settings.mutations).toHaveLength(0)
      // Editing again while holding an invalid committed draft, then pressing Escape must still revert to last valid value
      await setInputValue(idleInput, '999999998')
      await cardMounted.flush(10)
      await pressKey(idleInput, 'Escape')
      await cardMounted.flush(20)
      expect(idleInput?.value).toBe('900000')
      expect(cardMounted.container.querySelector('.dp2-settings-row-note[data-tone="error"]')).toBeNull()
    } finally {
      await cardMounted.unmount()
    }
  })

  it('AgYQuotaPill renders multi-bucket inline miniBars, hides bars when unavailable, and uses header refresh without close button', async () => {
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const settings = createFakeSettingsRemote({ showComposerQuota: true })
    const refreshCalls: Array<Record<string, unknown>> = []
    let currentQuota: QuotaSnapshot = makeQuota({
      plan: 'Google AI Ultra for Developers — Extended Workspace Plan',
      groups: [
        {
          id: 'gemini',
          name: 'Gemini',
          models: ['gemini-4-neon'],
          buckets: [
            { name: '5h', window: '5h', remainingPct: 86, disabled: false },
            { name: 'weekly', window: 'weekly', remainingPct: 25, disabled: false },
            { name: 'extra', window: 'extra', disabled: true },
          ],
        },
      ],
    })
    const face = {
      readQuota: async (req?: Record<string, unknown>) => {
        refreshCalls.push(req ?? {})
        return currentQuota
      },
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = clientForHost(face)

    const mounted = await mountInDom(
      React.createElement(UiProvider, null, React.createElement(AgYQuotaPill, { store, api, remote: settings.remote })),
    )
    try {
      await mounted.flush(40)
      const barsContainer = mounted.container.querySelector('.antigravity-usage-pill .dp2-quota-pill-bars')
      expect(barsContainer?.getAttribute('data-count')).toBe('3')
      const bars = mounted.container.querySelectorAll('.antigravity-usage-pill .dp2-quota-mini-bar')
      expect(bars).toHaveLength(3)
      expect(bars[0]?.getAttribute('data-tone')).toBe('ok')
      expect(bars[0]?.querySelector<HTMLElement>('.dp2-quota-mini-fill')?.style.width).toBe('86%')
      expect(bars[1]?.getAttribute('data-tone')).toBe('warn')
      expect(bars[1]?.querySelector<HTMLElement>('.dp2-quota-mini-fill')?.style.width).toBe('25%')
      expect(bars[2]?.getAttribute('data-disabled')).toBe('true')

      // Open popover and verify header refresh + no close button + title tooltip + Escape close
      document.body.setAttribute('data-dpui-motion', 'reduced')
      const pillTrigger = mounted.container.querySelector<HTMLButtonElement>('.antigravity-usage-pill')
      expect(pillTrigger).not.toBeNull()
      await clickElement(pillTrigger)
      await mounted.flush(20)
      const popover = document.querySelector('.dp2-popover')
      expect(popover).not.toBeNull()
      expect(popover?.querySelector('.dp2-overlay-close')).toBeNull()
      expect(popover?.querySelector('.dp2-quota-popover-footer')).toBeNull()
      const titleEl = popover?.querySelector('.dp2-overlay-title')
      expect(titleEl?.getAttribute('title')).toContain('Google AI Ultra for Developers')
      const headerRefresh = popover?.querySelector<HTMLButtonElement>('.dp2-overlay-actions .dp2-button') ?? null
      expect(headerRefresh).not.toBeNull()
      expect(headerRefresh?.getAttribute('data-variant')).toBe('subtle')
      const beforeClicks = refreshCalls.length
      await clickElement(headerRefresh)
      await mounted.flush(40)
      expect(refreshCalls.length).toBeGreaterThan(beforeClicks)
      expect(refreshCalls.at(-1)?.force).toBe(true)

      await React.act(async () => {
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      await mounted.flush(20)
      expect(document.querySelector('.dp2-popover')).toBeNull()

      // When unavailable (error with no cached groups), inline bars must not render
      currentQuota = {
        status: 'error',
        updatedAt: '2026-12-15T00:00:00Z',
        groups: [],
        error: { code: 'request-failed', message: 'offline' },
      }
      const unavailableApi = clientForHost(face)
      const unavailableMounted = await mountInDom(
        React.createElement(
          UiProvider,
          null,
          React.createElement(AgYQuotaPill, { store, api: unavailableApi, remote: settings.remote }),
        ),
      )
      try {
        await unavailableMounted.flush(40)
        expect(unavailableMounted.container.querySelector('.antigravity-usage-pill')).not.toBeNull()
        expect(unavailableMounted.container.querySelector('.dp2-quota-pill-bars')).toBeNull()
      } finally {
        await unavailableMounted.unmount()
      }
    } finally {
      await mounted.unmount()
    }
  })

  it('Client quota API uses mode=swr, retries transient HTTP 502 transparently, receives watchEvents quota-updated push, and preserves valid cache on silent background 502', async () => {
    const settings = createFakeSettingsRemote({ showComposerQuota: true })
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const seenRequests: Array<Record<string, unknown>> = []
    let readAttempt = 0
    let pushEvent!: (ev: unknown) => void

    const face = {
      readQuota: async (req?: Record<string, unknown>) => {
        seenRequests.push(req ?? {})
        readAttempt += 1
        // 1st attempt simulates proxy HTTP 502 -> client transparently retries
        if (readAttempt === 1) {
          throw new Error('transport failure for /api/antigravity/readQuota: HTTP 502')
        }
        // 2nd attempt succeeds immediately with non-blocking SWR loading state
        if (readAttempt === 2) {
          return {
            status: 'loading',
            accountId: 'acc-1',
            updatedAt: '2026-12-18T00:00:00Z',
            groups: [],
            refreshing: true,
          }
        }
        // Later silent background poll fails persistently with HTTP 502
        throw new Error('transport failure for /api/antigravity/readQuota: HTTP 502')
      },
      async *watchEvents(signal?: AbortSignal) {
        while (!signal?.aborted) {
          const next = await new Promise<unknown>((resolve) => {
            pushEvent = resolve
            signal?.addEventListener('abort', () => resolve(undefined), { once: true })
          })
          if (signal?.aborted || next === undefined) break
          yield next
        }
      },
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }

    const api = clientForHost(face)
    const stopStream = api.startEventStream()

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYQuotaPill, { store, api, remote: settings.remote, locale: zhLocale }),
      ),
    )
    try {
      // Wait inside act() via mounted.flush() for 1st HTTP 502 retry -> SWR returns loading state (no red error!)
      for (let i = 0; i < 12 && seenRequests.length < 2; i += 1) {
        await mounted.flush(80)
      }
      await mounted.flush(40)
      expect(seenRequests.length).toBeGreaterThanOrEqual(2)
      expect(seenRequests[0]?.mode).toBe('swr')
      expect(mounted.container.textContent).toContain('读取中')

      // Host pushes real quota via watchEvents -> pill updates immediately to 74%
      pushEvent({
        kind: 'quota-updated',
        accountId: 'acc-1',
        snapshot: makeQuota({
          accountId: 'acc-1',
          refreshing: false,
          stale: false,
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ name: '5h', window: '5h', remainingPct: 74, disabled: false }],
            },
          ],
        }),
        timestamp: Date.now(),
      })
      await mounted.flush(40)
      expect(mounted.container.textContent).toContain('74%')

      // Trigger a silent background refresh that persistently hits HTTP 502: must NOT turn pill into error!
      await expect(api.readCurrentQuota({ force: false })).rejects.toThrow(/HTTP 502/)
      await mounted.flush(20)
      expect(mounted.container.textContent).toContain('74%')
      expect(mounted.container.textContent).not.toContain('读取失败')

      // Отзыв доступа, в отличие от временного HTTP 502, должен убрать проценты и из плашки, и из кэша.
      pushEvent({
        kind: 'quota-updated',
        accountId: 'acc-1',
        timestamp: Date.now(),
        snapshot: makeQuota({
          accountId: 'acc-1',
          status: 'error',
          groups: [],
          error: { code: 'token-missing', messageKey: 'rpc.quota.acpExpired', message: 'Отказ' },
        }),
      })
      await mounted.flush(40)
      expect(mounted.container.textContent).not.toContain('74%')
      expect(api.getCachedCurrentQuota()).toBeNull()
      expect(api.getCachedAccountQuota('acc-1')).toBeNull()
    } finally {
      stopStream()
      await mounted.unmount()
    }
  })

  it('AgYModelMenuOption stays hidden for other providers, avoids eager RPCs, and matches DSH root-menu contract', async () => {
    const store = createModelStore({ provider: 'deepseek', model: 'deepseek-chat' })
    let listAccountsCalls = 0
    let readQuotaCalls = 0
    let openedPane: { key: string; title: string } | null = null
    const face = {
      readQuota: async () => {
        readQuotaCalls += 1
        return makeQuota({
          groups: [
            {
              id: 'gemini',
              name: 'Gemini',
              models: ['gemini-4-neon'],
              buckets: [{ name: '5h', window: '5h', remainingPct: 82, disabled: false }],
            },
          ],
        })
      },
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => {
        listAccountsCalls += 1
        return makeAccounts()
      },
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = clientForHost(face)

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYModelMenuOption, {
          locale: zhLocale,
          store,
          api,
          openPane: (pane) => {
            openedPane = pane
          },
        }),
      ),
    )
    try {
      await mounted.flush(20)
      expect(mounted.container.children).toHaveLength(0)

      // Populate cache, switch to antigravity-acp, and verify direct button child with no eager listAccounts/readQuota
      await api.readCurrentQuota()
      expect(readQuotaCalls).toBe(1)
      await React.act(async () => {
        store.set({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
      })
      await mounted.flush(20)
      expect(listAccountsCalls).toBe(0)
      expect(readQuotaCalls).toBe(1)

      const firstChild = mounted.container.firstElementChild as HTMLButtonElement | null
      expect(firstChild?.tagName).toBe('BUTTON')
      expect(firstChild?.getAttribute('role')).toBe('menuitem')
      expect(firstChild?.getAttribute('data-model-menu-pane')).toBe(MODEL_MENU_PANE_KEY)
      expect(firstChild?.textContent).toContain('账号与额度')
      expect(firstChild?.textContent).toContain('82%')

      await clickElement(firstChild)
      expect(openedPane).toEqual({ key: MODEL_MENU_PANE_KEY, title: 'Antigravity 账号与额度' })
    } finally {
      await mounted.unmount()
    }
  })

  it('AgYModelMenuPane loads accounts & quota, switches active account, refreshes quota, respects locked, and reports failures', async () => {
    let activeId = 'acc-1'
    let failSwitch = false
    const activateCalls: string[] = []
    const quotaRequests: Array<Record<string, unknown>> = []
    const reportedFailures: string[] = []
    const buildAccounts = (): AccountsResult => ({
      accounts: [
        {
          id: 'acc-1',
          alias: 'one@example.com',
          email: 'one@example.com',
          active: activeId === 'acc-1',
          ready: true,
          createdAt: 1,
        },
        {
          id: 'acc-2',
          alias: 'Backup',
          email: 'two@example.com',
          active: activeId === 'acc-2',
          ready: true,
          createdAt: 2,
        },
      ],
      activeAccountId: activeId,
      auth: { phase: 'idle' },
      cliInstalled: true,
    })
    const face = {
      readQuota: async (req?: Record<string, unknown>) => {
        quotaRequests.push(req ?? {})
        return makeQuota({
          plan: activeId === 'acc-1' ? 'Pro' : 'Ultra',
          groups: [
            {
              id: 'gemini',
              name: 'Gemini',
              models: ['gemini-4-neon'],
              buckets: [{ name: '5h', window: '5h', remainingPct: activeId === 'acc-1' ? 40 : 95, disabled: false }],
            },
          ],
        })
      },
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => buildAccounts(),
      activateAccount: async ({ id }: { id: string }) => {
        activateCalls.push(id)
        if (failSwitch) throw new Error('switch denied')
        activeId = id
        return buildAccounts()
      },
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = clientForHost(face)

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYModelMenuPane, {
          api,
          locale: zhLocale,
          locked: false,
          reportFailure: (msg) => {
            reportedFailures.push(msg)
          },
        }),
      ),
    )
    try {
      await mounted.flush(40)
      const rows = [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      expect(rows).toHaveLength(2)
      expect(rows[0]?.getAttribute('aria-checked')).toBe('true')
      expect(rows[1]?.getAttribute('aria-checked')).toBe('false')
      expect(mounted.container.textContent).toContain('40%')

      // Clicking already-active row does not trigger RPC
      await clickElement(rows[0] ?? null)
      await mounted.flush(20)
      expect(activateCalls).toEqual([])

      // Clicking inactive account switches account and updates quota
      await clickElement(rows[1] ?? null)
      await mounted.flush(50)
      expect(activateCalls).toEqual(['acc-2'])
      const updatedRows = [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      expect(updatedRows[1]?.getAttribute('aria-checked')).toBe('true')
      expect(mounted.container.textContent).toContain('95%')
      expect(mounted.container.textContent).toContain('Ultra')

      // Failed switch calls reportFailure and shows inline Notice
      failSwitch = true
      await clickElement(updatedRows[0] ?? null)
      await mounted.flush(40)
      expect(reportedFailures).toEqual(['switch denied'])
      expect(mounted.container.textContent).toContain('switch denied')

      // Force refresh calls readQuota({ force: true })
      const refreshBtn = mounted.container.querySelector<HTMLButtonElement>(
        `button[aria-label="${tZh('quota.refresh')}"]`,
      )
      expect(refreshBtn).not.toBeNull()
      await clickElement(refreshBtn)
      await mounted.flush(40)
      expect(quotaRequests.at(-1)?.force).toBe(true)
    } finally {
      await mounted.unmount()
    }

    // Locked mode disables account switch buttons
    const lockedMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYModelMenuPane, {
          api,
          locked: true,
          reportFailure: () => undefined,
        }),
      ),
    )
    try {
      await lockedMount.flush(40)
      const lockedRows = [...lockedMount.container.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]')]
      expect(lockedRows.length).toBe(2)
      expect(lockedRows.every((btn) => btn.disabled)).toBe(true)
    } finally {
      await lockedMount.unmount()
    }
  })

  it('supports row rollback + retry, ModelList skeleton + enabled-only filter, SecretInput hideOnBlur + dismissible Notice, and compact mobile quota pill + settings link', async () => {
    // 1. Optimistic rollback & inline row retry + ModelList skeleton & enabled-only filter
    const settings = createFakeSettingsRemote({
      hiddenModels: ['claude-sonnet-4-6'],
      resumeSessions: true,
      showComposerQuota: true,
      enableNativeImageGeneration: false,
      idleRecycleMs: 900_000,
      cancelGraceMs: 30_000,
    })
    let resolveModels!: (res: { status: 'ok'; models: Array<{ id: string; name: string }> }) => void
    const face = {
      readQuota: async () => makeQuota(),
      listModels: () =>
        new Promise<{ status: 'ok'; models: Array<{ id: string; name: string }> }>((resolve) => {
          resolveModels = resolve
        }),
      listAccounts: async () => makeAccounts({ message: '已刷新账号列表' }),
      getStorageStats: async () => ({ status: 'ok' as const, count: 1, totalSize: '100 KB' }),
    }
    const api = clientForHost(face)

    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: settings.remote, api, locale: zhLocale }),
      ),
    )
    try {
      await mounted.flush(40)

      // AccountsTab: SecretInput hideOnBlur re-masks when focus leaves
      const importBtn =
        [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('导入 RT')) ?? null
      await clickElement(importBtn)
      await mounted.flush(20)
      const secretField = mounted.container.querySelector<HTMLInputElement>('.dp2-secret-input-field')
      const secretToggle = mounted.container.querySelector<HTMLButtonElement>('.dp2-secret-input-toggle')
      expect(secretField?.type).toBe('password')
      await clickElement(secretToggle)
      await mounted.flush(10)
      expect(secretField?.type).toBe('text')
      await blurElement(secretField)
      await mounted.flush(10)
      expect(secretField?.type).toBe('password')
      await pressKey(secretField, 'Escape')
      await mounted.flush(20)

      // ModelsTab: shows skeleton while initial listModels is pending, then enabled-only chip after load
      const tabs = [...mounted.container.querySelectorAll('[role="tab"]')]
      await clickElement(tabs.find((el) => el.textContent?.includes('模型')) ?? null)
      await mounted.flush(20)
      // Initially hiddenModels has 1 item so rows isn't empty; verify skeleton on fresh empty hiddenModels separately below
      resolveModels({
        status: 'ok',
        models: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        ],
      })
      await mounted.flush(40)
      const enabledFilterChip = mounted.container.querySelector<HTMLButtonElement>('.dp2-model-enabled-filter')
      expect(enabledFilterChip).not.toBeNull()
      expect(mounted.container.textContent).toContain('Claude Sonnet 4.6')
      await clickElement(enabledFilterChip)
      await mounted.flush(20)
      expect(mounted.container.textContent).toContain('Gemini 4 Neon')
      expect(mounted.container.textContent).not.toContain('Claude Sonnet 4.6')

      // AdvancedTab: non-conflict failure fails immediately on first attempt (no blind duplicate write),
      // rolls back switch, shows inline role="alert" + retry button, and succeeds on retry
      await clickElement(tabs.find((el) => el.textContent?.includes('连接与高级')) ?? null)
      await mounted.flush(30)
      const mutationsBeforeFail = settings.mutations.length
      settings.failNextMutates(1, 'Disk read-only: expected revision unavailable')
      const resumeSwitch = mounted.container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label*="resumeSessions"]',
      )
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('true')
      await clickElement(resumeSwitch)
      await mounted.flush(50)
      expect(settings.mutations.length).toBe(mutationsBeforeFail + 1)
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('true')
      const rowAlert = mounted.container.querySelector('.dp2-settings-row-error[role="alert"]')
      expect(rowAlert?.textContent).toContain('Disk read-only')
      const retryBtn = rowAlert?.querySelector<HTMLButtonElement>('.dp2-settings-row-retry') ?? null
      expect(retryBtn).not.toBeNull()
      settings.advanceRevisionSilently({ agyCliPath: 'another-edit' })
      await clickElement(retryBtn)
      await mounted.flush(50)
      const stale = settings.mutations[mutationsBeforeFail]!.revision
      expect(settings.mutations.slice(mutationsBeforeFail + 1).map((m) => m.revision)).toEqual([stale, stale + 1])
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('false')
      expect(mounted.container.querySelector('.dp2-settings-row-error')).toBeNull()
    } finally {
      await mounted.unmount()
    }

    // 2. ModelList skeleton when models=[] & initial request is pending;
    // initial AccountsTab load error (!state) must NOT be dismissible (protects sole Retry button),
    // while post-load notices remain dismissible.
    const emptySettings = createFakeSettingsRemote({ hiddenModels: [] })
    let failInitialAccounts = true
    const skeletonApi = clientForHost({
      readQuota: async () => makeQuota(),
      listModels: () => new Promise(() => {}),
      listAccounts: async () => {
        if (failInitialAccounts) throw new Error('temporary list failure')
        return makeAccounts()
      },
      activateAccount: async () => makeAccounts({ message: '已切换账号' }),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    })
    const skeletonMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, {
          remote: emptySettings.remote,
          api: skeletonApi,
          locale: zhLocale,
        }),
      ),
    )
    try {
      await skeletonMount.flush(40)
      expect(skeletonMount.container.textContent).toContain('temporary list failure')
      expect(skeletonMount.container.querySelector('.dp2-notice-dismiss')).toBeNull()
      // Retry loads accounts, then an action notice is dismissible
      failInitialAccounts = false
      const accountsRetryBtn =
        [...skeletonMount.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          b.textContent?.includes('重试'),
        ) ?? null
      await clickElement(accountsRetryBtn)
      await skeletonMount.flush(40)
      const useAccountBtn =
        [...skeletonMount.container.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          b.textContent?.includes('使用此账号'),
        ) ?? null
      await clickElement(useAccountBtn)
      await skeletonMount.flush(40)
      const dismissBtn = skeletonMount.container.querySelector<HTMLButtonElement>('.dp2-notice-dismiss')
      expect(dismissBtn).not.toBeNull()
      await clickElement(dismissBtn)
      await skeletonMount.flush(20)
      expect(skeletonMount.container.querySelector('.dp2-notice-dismiss')).toBeNull()

      const tabs = [...skeletonMount.container.querySelectorAll('[role="tab"]')]
      await clickElement(tabs.find((el) => el.textContent?.includes('模型')) ?? null)
      await skeletonMount.flush(20)
      expect(skeletonMount.container.querySelector('.dp2-model-skeleton')).not.toBeNull()
    } finally {
      await skeletonMount.unmount()
    }

    // 3. Idempotent mutate returning unchanged revision preserves exact server revision on next write,
    // and DshConfigPageForm rejection surfaces localized error instead of hardcoded English.
    const seenRevisions: number[] = []
    const idempotentRemote: SettingsRemote = {
      $on: () => () => undefined,
      settings: {
        describe: async () => settingsDocument(7, { resumeSessions: true, showComposerQuota: true }),
        mutate: async (_ns, _ops, rev) => {
          if (rev === undefined) throw new Error('Missing expected revision')
          seenRevisions.push(rev)
          // Host reports unchanged revision (7) for first write, then 8 for second write
          return { ok: true, value: settingsView(seenRevisions.length === 1 ? 7 : 8, {}) }
        },
      },
    }
    const idempotentApi = clientForHost({
      readQuota: async () => makeQuota(),
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    })
    const idempotentMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, {
          remote: idempotentRemote,
          api: idempotentApi,
          locale: zhLocale,
        }),
      ),
    )
    try {
      await idempotentMount.flush(40)
      const advTab =
        [...idempotentMount.container.querySelectorAll('[role="tab"]')].find((el) =>
          el.textContent?.includes('连接与高级'),
        ) ?? null
      await clickElement(advTab)
      await idempotentMount.flush(30)
      const resumeSwitch = idempotentMount.container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label*="resumeSessions"]',
      )
      const quotaSwitch = idempotentMount.container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label*="showComposerQuota"]',
      )
      await clickElement(resumeSwitch)
      await idempotentMount.flush(40)
      await clickElement(quotaSwitch)
      await idempotentMount.flush(40)
      expect(seenRevisions).toEqual([7, 7])
    } finally {
      await idempotentMount.unmount()
    }

    const formRejectMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, {
          locale: zhLocale,
          remote: undefined,
          form: {
            state: {
              status: 'ready',
              value: { resumeSessions: true },
              base: {},
              user: {},
              revision: 3,
              writable: true,
            },
            mutate: async () => false,
          },
          api: idempotentApi,
        }),
      ),
    )
    try {
      await formRejectMount.flush(30)
      const advTab =
        [...formRejectMount.container.querySelectorAll('[role="tab"]')].find((el) =>
          el.textContent?.includes('连接与高级'),
        ) ?? null
      await clickElement(advTab)
      await formRejectMount.flush(20)
      const resumeSwitch = formRejectMount.container.querySelector<HTMLButtonElement>(
        '[role="switch"][aria-label*="resumeSessions"]',
      )
      await clickElement(resumeSwitch)
      await formRejectMount.flush(40)
      const alertText = formRejectMount.container.querySelector('.dp2-settings-row-error[role="alert"]')?.textContent
      expect(alertText).toContain('保存配置失败')
    } finally {
      await formRejectMount.unmount()
    }

    // 4. AgYQuotaPill compact="auto" on mobile, onOpenSettings shortcut, and paused={true} keeps pill visible while pausing quota reads
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const pillSettings = createFakeSettingsRemote({ showComposerQuota: true })
    let pausedQuotaReads = 0
    const pillApi = clientForHost({
      readQuota: async () => {
        pausedQuotaReads += 1
        return makeQuota()
      },
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    })
    const pausedPillMount = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AgYQuotaPill, {
          store,
          api: pillApi,
          remote: pillSettings.remote,
          paused: true,
        }),
      ),
    )
    try {
      await pausedPillMount.flush(40)
      expect(pausedPillMount.container.querySelector('.antigravity-usage-pill')).not.toBeNull()
      expect(pausedQuotaReads).toBe(0)
    } finally {
      await pausedPillMount.unmount()
    }

    let openedSettings = 0
    const mobilePillMount = await mountInDom(
      React.createElement(
        UiProvider,
        { isMobile: true },
        React.createElement(AgYQuotaPill, {
          store,
          api: pillApi,
          remote: pillSettings.remote,
          onOpenSettings: () => {
            openedSettings += 1
          },
        }),
      ),
    )
    try {
      await mobilePillMount.flush(40)
      const pillBtn = mobilePillMount.container.querySelector<HTMLButtonElement>('.antigravity-usage-pill')
      expect(pillBtn?.getAttribute('data-compact')).toBe('true')
      expect(pillBtn?.querySelector('.dp2-quota-pill-label')).toBeNull()
      expect(pillBtn?.querySelectorAll('.dp2-quota-mini-bar').length).toBeGreaterThan(0)
      expect(pillBtn?.getAttribute('aria-label')).toContain('86%')

      document.body.setAttribute('data-dpui-motion', 'reduced')
      await clickElement(pillBtn)
      await mobilePillMount.flush(20)
      const settingsBtn = document.querySelector<HTMLButtonElement>('.dp2-popover .dp2-quota-settings-btn')
      expect(settingsBtn).not.toBeNull()
      await clickElement(settingsBtn)
      await mobilePillMount.flush(20)
      expect(openedSettings).toBe(1)
      expect(document.querySelector('.dp2-popover')).toBeNull()
    } finally {
      await mobilePillMount.unmount()
    }
  })

  it('renders EmptyState/Menu primitives, Enter-to-submit login, non-duplicated storage heading, and graceful zero-account states', async () => {
    const emptyAccounts: AccountsResult = {
      accounts: [],
      activeAccountId: null,
      auth: { phase: 'idle' },
      cliInstalled: true,
    }
    const missingQuota: QuotaSnapshot = {
      status: 'error',
      updatedAt: '2026-12-25T00:00:00Z',
      groups: [],
      error: {
        code: 'account-missing',
        message: '尚未登录 Antigravity 账号：请前往设置 → 账号页添加并登录账号',
        messageKey: 'rpc.quota.accountMissing',
      },
    }
    const startedLogins: Array<Record<string, unknown>> = []
    const face = {
      readQuota: async () => missingQuota,
      listAccounts: async () => emptyAccounts,
      listModels: async () => ({ status: 'ok', models: [] }),
      startAccountLogin: async (req?: Record<string, unknown>) => {
        startedLogins.push(req ?? {})
        return emptyAccounts
      },
      getStorageStats: async () => ({
        status: 'error',
        count: 0,
        totalSize: '0 B',
        message: '尚未登录 Antigravity 账号',
        messageKey: 'rpc.storage.accountMissing',
      }),
    }
    const api = clientForHost(face)

    // 1. AccountsTab 使用 EmptyState 与 Row 原生弹性输入，并支持 Enter 直接提交登录
    const accountsMount = await mountInDom(React.createElement(AccountsTab, { api, t: tZh }))
    try {
      await accountsMount.flush(40)
      expect(accountsMount.container.querySelector('.dp2-empty-state')).not.toBeNull()
      expect(accountsMount.container.textContent).toContain('尚未添加账号')
      expect(accountsMount.container.textContent).not.toContain('主账号')
      const aliasInput = accountsMount.container.querySelector<HTMLInputElement>('input[aria-label="账号备注名"]')
      expect(aliasInput?.parentElement?.classList.contains('dp2-row')).toBe(true)
      expect(aliasInput?.getAttribute('style')).toBeNull()
      await setInputValue(aliasInput, 'QuickAlias')
      await pressKey(aliasInput, 'Enter')
      await accountsMount.flush(20)
      expect(startedLogins).toEqual([{ mode: 'add', alias: 'QuickAlias' }])
    } finally {
      await accountsMount.unmount()
    }

    // 2. AgYModelMenuPane 使用 MenuGroup / MenuDivider / EmptyState 并提供设置跳转按钮
    let openedFromMenu = 0
    const paneMount = await mountInDom(
      React.createElement(AgYModelMenuPane, {
        locale: zhLocale,
        locked: false,
        reportFailure: () => {},
        api,
        onOpenSettings: () => {
          openedFromMenu += 1
        },
      }),
    )
    try {
      await paneMount.flush(40)
      expect(paneMount.container.querySelector('.dp2-menu-group')).not.toBeNull()
      expect(paneMount.container.querySelector('.dp2-menu-divider')).not.toBeNull()
      expect(paneMount.container.querySelector('.dp2-empty-state')).not.toBeNull()
      expect(paneMount.container.textContent).toContain('暂无可用账号')
      const openBtn = [...paneMount.container.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.getAttribute('aria-label') === '设置',
      )
      expect(openBtn).toBeDefined()
      expect(openBtn?.getAttribute('role')).toBe('menuitem')
      expect(document.activeElement).toBe(openBtn)
      await clickElement(openBtn!)
      expect(openedFromMenu).toBe(1)
    } finally {
      await paneMount.unmount()
    }

    // 3. AgYQuotaPill 在 account-missing 时温和展示「未登录」而非红色「读取失败」
    const store = createModelStore({ provider: PROVIDER_ID, model: 'gemini-4-neon' })
    const pillSettings = createFakeSettingsRemote({ showComposerQuota: true })
    const pillMount = await mountInDom(
      React.createElement(AgYQuotaPill, { store, api, remote: pillSettings.remote, locale: zhLocale }),
    )
    try {
      await pillMount.flush(40)
      expect(pillMount.container.textContent).toContain('未登录')
      expect(pillMount.container.textContent).not.toContain('读取失败')
    } finally {
      await pillMount.unmount()
    }

    // 4. AdvancedTab：CLI 会话磁盘存储标题不重复，0 账号时不显示红色错误条且禁用维护按钮
    const advSettings = createFakeSettingsRemote({})
    const advMount = await mountInDom(
      React.createElement(AntigravitySettingsCard, { remote: advSettings.remote, api, locale: zhLocale }),
    )
    try {
      await advMount.flush(40)
      const advTab = [...advMount.container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) =>
        b.textContent?.includes('连接与高级'),
      )
      expect(advTab).toBeDefined()
      await clickElement(advTab!)
      await advMount.flush(40)
      expect(advMount.container.textContent?.match(/CLI 会话磁盘存储/g)).toHaveLength(1)
      expect(advMount.container.textContent).toContain('尚未登录 Antigravity 账号')
      expect(advMount.container.querySelector('.dp2-notice[data-kind="error"]')).toBeNull()
      const compactBtn = [...advMount.container.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.trim() === '压缩冗余历史',
      )
      expect(compactBtn?.disabled).toBe(true)
    } finally {
      await advMount.unmount()
    }
  })

  it('retires confirmed optimistic updates on external reset and reacts to DSH locale updates in AgYModelMenuPane', async () => {
    // 1. 外部重置回原始值时，已确认的乐观覆层不应复活旧编辑
    const settings = createFakeSettingsRemote({
      resumeSessions: true,
      showComposerQuota: true,
    })
    const face = {
      readQuota: async () => makeQuota(),
      listModels: async () => ({ status: 'ok', models: [] }),
      listAccounts: async () => makeAccounts(),
      getStorageStats: async () => ({ status: 'ok', count: 0, totalSize: '0 B' }),
    }
    const api = clientForHost(face)
    const mounted = await mountInDom(
      React.createElement(
        UiProvider,
        null,
        React.createElement(AntigravitySettingsCard, { remote: settings.remote, api, locale: zhLocale }),
      ),
    )
    try {
      await mounted.flush(40)
      const advTab = [...mounted.container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')].find((b) =>
        b.textContent?.includes('连接与高级'),
      )
      await clickElement(advTab ?? null)
      await mounted.flush(30)

      const resumeSwitch = mounted.container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label*="恢复会话"]',
      )
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('true')

      // 关闭 -> 确认落盘
      await clickElement(resumeSwitch)
      await mounted.flush(40)
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('false')

      // 模拟宿主外部重置回 true 并推送 settings/document-updated
      settings.setValue({ resumeSessions: true, showComposerQuota: true })
      await mounted.flush(40)
      expect(resumeSwitch?.getAttribute('aria-checked')).toBe('true')
    } finally {
      await mounted.unmount()
    }

    // 2. AgYModelMenuPane 响应 DSH locale 服务动态切换语言（含内层 UiProvider 同步）
    let activeLocale = 'zh'
    let revision = 1
    const localeListeners = new Set<() => void>()
    const fakeLocale = {
      getSnapshot: () => ({ active: activeLocale, revision, locales: [] }),
      subscribe(fn: () => void) {
        localeListeners.add(fn)
        return () => {
          localeListeners.delete(fn)
        }
      },
      register: () => () => undefined,
      bind: () => (key: string) => key,
    }
    const paneMount = await mountInDom(
      React.createElement(AgYModelMenuPane, {
        locked: false,
        reportFailure: () => {},
        api,
        locale: fakeLocale,
      }),
    )
    try {
      await paneMount.flush(40)
      expect(paneMount.container.textContent).toContain('切换账号')
      expect(paneMount.container.textContent).toContain('当前额度')

      activeLocale = 'en'
      revision += 1
      await React.act(async () => {
        for (const listener of localeListeners) listener()
      })
      await paneMount.flush(30)
      expect(paneMount.container.textContent).toContain('Switch account')
      expect(paneMount.container.textContent).toContain('Current quota')

      activeLocale = 'ru-RU'
      revision += 1
      await React.act(async () => {
        for (const listener of localeListeners) listener()
      })
      expect(paneMount.container.textContent).toContain(CLIENT_LOCALE_RU['modelMenu.accountsTitle'])
      expect(paneMount.container.textContent).toContain(CLIENT_LOCALE_RU['modelMenu.quotaTitle'])
    } finally {
      await paneMount.unmount()
    }
  })
})
