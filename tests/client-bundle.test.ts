/**
 * `dist/client.js` 打包产物契约与冒烟回归（零 `react-test-renderer`，基于 `happy-dom` + `react-dom/client`）。
 *
 * 验证：
 * 1. `dist/client.js` 注册到 `window.__ModuleLoader__.load`，不含任何 Node 原生模块导入；
 * 2. 客户端导出严格符合 DSH Typert Gateway 的 16 个方法 arity 与深层严格 codec 契约；
 * 3. `dsh-provider-ui@2` 双槽位注册（`settings.section`、`settings.section.icon`、`plugins.bundle.config`，
 *    严格校验 DSH RC `slots.register(options, component)` 签名）
 *    与 `conversation.input.right` 额度药丸自动桥接 `UiProvider`（portal/viewport/theme selector/mobile）及 DSH 0.4.0 `pluginNavigation`；
 * 4. 客户端 `$mount` 遇 HMR `already registered` 冲突自动退避重试，遇致命错误不崩溃。
 */
import { existsSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { Context } from '@deepseek-ai/cordis'
import React from 'react'
import * as ReactJsxRuntime from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { createStaticTranslator } from '../src/client/i18n.js'
import {
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  PACKAGE_NAME,
  PROVIDER_ID,
  SETTINGS_ENTRY_ID,
} from '../src/shared/rpc-contract.js'
import { clickElement, mountInDom } from './helpers/dom-env.js'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const BUNDLE_PATH = join(ROOT, 'dist', 'client.js')

interface RegisteredSlotEntry {
  slot: string
  component: React.ComponentType<Record<string, unknown>>
  options?: Record<string, unknown>
}

interface LoadedClientPlugin {
  name: string
  inject: string[]
  apply(ctx: unknown): void
}

function loadBuiltClientPlugin(): { id: string; plugin: LoadedClientPlugin; code: string } {
  expect(existsSync(BUNDLE_PATH), '请先运行 npm run build 生成 dist/client.js').toBe(true)
  const code = readFileSync(BUNDLE_PATH, 'utf8')
  let loadedId = ''
  let factory: ((req: (id: string) => unknown) => unknown) | undefined

  const sandbox: Record<string, unknown> = {
    window: {
      __ModuleLoader__: {
        load(entry: { id: string; factory: (req: (id: string) => unknown) => unknown }) {
          loadedId = entry.id
          factory = entry.factory
        },
      },
      get matchMedia() {
        return (globalThis.window as unknown as Record<string, unknown>)?.matchMedia
      },
      get getComputedStyle() {
        return (globalThis.window as unknown as Record<string, unknown>)?.getComputedStyle
      },
      get addEventListener() {
        return globalThis.window?.addEventListener?.bind(globalThis.window)
      },
      get removeEventListener() {
        return globalThis.window?.removeEventListener?.bind(globalThis.window)
      },
      get MutationObserver() {
        return globalThis.MutationObserver
      },
      get ResizeObserver() {
        return (globalThis as Record<string, unknown>).ResizeObserver
      },
    },
    get document() {
      return globalThis.document
    },
    get navigator() {
      return globalThis.navigator
    },
    get HTMLElement() {
      return globalThis.HTMLElement
    },
    get Element() {
      return (globalThis.window as unknown as Record<string, unknown>)?.Element
    },
    get Node() {
      return globalThis.Node
    },
    get ResizeObserver() {
      return (globalThis as Record<string, unknown>).ResizeObserver
    },
    get MutationObserver() {
      return globalThis.MutationObserver
    },
    get requestAnimationFrame() {
      return (cb: () => void) => setTimeout(cb, 0)
    },
    get cancelAnimationFrame() {
      return (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    Promise,
    AbortController,
  }
  vm.runInNewContext(code, sandbox, { filename: BUNDLE_PATH })
  if (!factory) throw new Error('dist/client.js did not invoke window.__ModuleLoader__.load')

  const requireShim = (id: string): unknown => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return ReactJsxRuntime
    if (id === 'react-dom') return ReactDOM
    if (id === 'react-dom/client') return ReactDOMClient
    throw new Error(`Unexpected external require in client bundle: ${id}`)
  }

  return { id: loadedId, plugin: factory(requireShim) as LoadedClientPlugin, code }
}

describe('dist/client.js bundle contract & dsh-provider-ui v2 smoke', () => {
  it('registers under package name, forbids Node builtins, and declares valid DSH client inject list', () => {
    const { id, plugin, code } = loadBuiltClientPlugin()
    expect(id).toBe(PACKAGE_NAME)
    expect(plugin.name).toBe(PACKAGE_NAME)
    expect(plugin.inject).toEqual(['slots', 'remote', 'remote:settings', 'theme', 'uiResponsive', 'locale'])
    expect(plugin.inject).not.toContain('remote.settings')
    expect(plugin.inject).not.toContain('remote:antigravity')
    expect(plugin.inject).not.toContain('remote.antigravity')
    expect(code.trimEnd().endsWith('//# sourceMappingURL=client.js.map')).toBe(true)

    const builtins = new Set(
      builtinModules.flatMap((name) => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`])),
    )
    for (const match of code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
      expect(builtins.has(match[1] ?? '')).toBe(false)
    }
  })

  it('binds UI to the real Cordis namespace lifetime without re-mounting the gateway', async () => {
    const { plugin } = loadBuiltClientPlugin()
    const root = new Context()
    const slots = new Set<object>()
    const unmount = vi.fn()
    const mount = vi.fn(async () => unmount)
    const streams: AbortSignal[] = []
    const face = {
      async *watchEvents(signal: AbortSignal) {
        streams.push(signal)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      },
    }
    try {
      root.provide('slots', {
        register(entry: object) {
          slots.add(entry)
          return () => {
            slots.delete(entry)
          }
        },
        inject(_name: string, apply: () => () => void) {
          return apply()
        },
      })
      root.provide('remote', { $mount: mount, settings: {} })
      for (const key of ['theme', 'uiResponsive', 'locale', 'modelDirectories', 'remote:settings'])
        root.provide(key, {})
      await root.plugin(plugin)
      await vi.waitFor(() => expect(mount).toHaveBeenCalledOnce())
      expect(slots.size).toBe(0)
      for (let cycle = 1; cycle <= 2; cycle++) {
        const release = root.provide('remote:antigravity', face)
        await vi.waitFor(() => {
          expect(slots.size).toBe(7)
          expect(streams).toHaveLength(cycle)
        })
        await release()
        await vi.waitFor(() => {
          expect(slots.size).toBe(0)
          expect(streams.at(-1)?.aborted).toBe(true)
        })
      }
      expect(mount).toHaveBeenCalledOnce()
    } finally {
      await root.fiber.dispose()
    }
    expect(unmount).toHaveBeenCalledOnce()
  })

  it('mounts all 16 strict Typert descriptors, registers dual-seat settings & composer slots, and renders in happy-dom', async () => {
    const { plugin } = loadBuiltClientPlugin()
    const slots: RegisteredSlotEntry[] = []
    const effects: Array<() => void | Promise<void>> = []
    const injectedDeps: string[][] = []
    let disposedSlots = 0
    let mountedSpec: { package: string; descriptors: unknown[] } | undefined

    const quotaSnapshot = {
      status: 'ok',
      updatedAt: '2026-12-14T00:00:00Z',
      plan: 'Pro',
      groups: [
        {
          id: 'gemini',
          name: 'Gemini',
          models: ['gemini-4-neon'],
          buckets: [{ name: '5h', window: '5h', remainingPct: 75, disabled: false }],
        },
      ],
    }

    const remoteFace = {
      readQuota: async () => quotaSnapshot,
      listModels: async () => ({ status: 'ok', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }),
      listAccounts: async () => ({
        accounts: [
          {
            id: 'acc_1',
            alias: 'alice@example.com',
            email: 'alice@example.com',
            active: true,
            ready: true,
            createdAt: 1,
          },
        ],
        activeAccountId: 'acc_1',
        auth: { phase: 'idle' },
        cliInstalled: true,
      }),
      getStorageStats: async () => ({ status: 'ok', count: 1, totalSize: '10 KB' }),
    }

    let openedBundle: string | null = null
    const services = new Map<string, unknown>()
    const subscriptions = new Map<string, () => unknown>()
    const ctx = {
      slots: {
        register(options: Record<string, unknown>, component: React.ComponentType<Record<string, unknown>>) {
          expect(typeof options).toBe('object')
          expect(typeof options.name).toBe('string')
          slots.push({ slot: String(options.name), component, options })
          return () => {
            disposedSlots += 1
          }
        },
        inject(_slot: string, fn: () => () => void) {
          return fn()
        },
      },
      modelDirectories: {
        directoryFor: (id: string) => {
          if (id === 'child') throw new Error('Плашка субагента не должна читать каталог')
          const snapshot = { current: { provider: PROVIDER_ID, model: 'gemini-4-neon' } }
          return {
            store: {
              getSnapshot: () => snapshot,
              subscribe: () => () => undefined,
            },
          }
        },
      },
      remote: {
        async $mount(spec: { package: string; descriptors: unknown[] }) {
          mountedSpec = spec
          return () => undefined
        },
        $on: () => () => undefined,
        settings: {
          describe: async () => ({
            ok: true,
            value: {
              writable: true,
              namespaces: [{ ns: SETTINGS_ENTRY_ID, revision: 1, value: { showComposerQuota: true } }],
            },
          }),
          mutate: async () => ({ ok: true, value: { revision: 2 } }),
        },
      },
      'remote:antigravity': Object.fromEntries(
        Object.entries(remoteFace).map(([key, invoke]) => [key, async () => ({ ok: true, value: await invoke() })]),
      ),
      get(name: string) {
        return services.get(name)
      },
      effect(fn: () => (() => void | Promise<void>) | void) {
        const cleanup = fn()
        if (typeof cleanup === 'function') effects.push(cleanup)
      },
      inject(deps: readonly string[], fn: (scope: unknown) => unknown) {
        injectedDeps.push([...deps])
        if (deps.length === 1) {
          subscriptions.set(deps[0]!, () => fn(ctx))
          return { dispose: () => subscriptions.delete(deps[0]!) }
        }
        const cleanup = fn(ctx)
        return {
          dispose: () => {
            if (typeof cleanup === 'function') cleanup()
          },
        }
      },
    }

    plugin.apply(ctx)
    await new Promise((r) => setTimeout(r, 30))

    expect(slots).toHaveLength(0)
    subscriptions.get('remote:antigravity')!()
    expect(mountedSpec?.package).toBe(PACKAGE_NAME)
    expect(mountedSpec?.descriptors).toHaveLength(ANTIGRAVITY_REMOTE_INVOCATIONS.length)
    expect(injectedDeps).toContainEqual(['slots', 'theme', 'uiResponsive'])

    const slotNames = slots.map((s) => s.slot)
    expect(slotNames).toContain('settings.section')
    expect(slotNames).toContain('settings.section.icon')
    expect(slotNames).toContain('plugins.bundle.config')
    expect(slotNames).toContain('conversation.input.right')
    expect(slotNames).toContain('conversation.composer.dock')
    expect(slotNames).toContain('conversation.input.model.options')
    expect(slotNames).toContain('conversation.input.model.pane')

    const SettingsComponent = slots.find((s) => s.slot === 'settings.section')!.component
    const BundleConfigComponent = slots.find((s) => s.slot === 'plugins.bundle.config')!.component
    const PillComponent = slots.find((s) => s.slot === 'conversation.input.right')!.component
    const IconComponent = slots.find((s) => s.slot === 'settings.section.icon')!.component
    const ModelOptionComponent = slots.find((s) => s.slot === 'conversation.input.model.options')!.component
    const ModelPaneComponent = slots.find((s) => s.slot === 'conversation.input.model.pane')!.component
    let openedPane: { key: string; title: string } | null = null

    let portalHookCalled = 0
    let viewportHookCalled = 0
    let themeSelectorCalled = 0
    let mobileHookCalled = 0
    const standardSlotProps = {
      useDocumentPortal: () => {
        portalHookCalled += 1
        return ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children)
      },
      useDocumentViewport: () => {
        viewportHookCalled += 1
        return { width: 1280, height: 800, left: 0, top: 0 }
      },
      useTheme: <S>(selector: (snapshot: { active: { colorScheme: 'light' | 'dark' } }) => S): S => {
        themeSelectorCalled += 1
        return selector({ active: { colorScheme: 'dark' } })
      },
      useMobile: () => {
        mobileHookCalled += 1
        return false
      },
      useMediaQuery: () => false,
    }

    const mounted = await mountInDom(
      React.createElement(
        'div',
        null,
        React.createElement(IconComponent, { size: 16, active: true }),
        React.createElement(PillComponent, { sessionId: 'sess-1', ...standardSlotProps }),
        React.createElement(PillComponent, {
          sessionId: 'child',
          ...standardSlotProps,
          useSession: (select: (session: { subagent: boolean }) => boolean) => select({ subagent: true }),
        }),
        React.createElement(SettingsComponent, { close: () => undefined, ...standardSlotProps }),
        React.createElement(BundleConfigComponent, { view: 'page', ...standardSlotProps }),
        React.createElement(BundleConfigComponent, { view: 'summary', ...standardSlotProps }),
        React.createElement(ModelOptionComponent, {
          sessionId: 'sess-1',
          locked: false,
          dismiss: () => undefined,
          reportFailure: () => undefined,
          openPane: (pane: { key: string; title: string }) => {
            openedPane = pane
          },
          ...standardSlotProps,
        }),
        React.createElement(ModelPaneComponent, {
          sessionId: 'sess-1',
          locked: false,
          dismiss: () => undefined,
          reportFailure: () => undefined,
          ...standardSlotProps,
        }),
      ),
    )
    try {
      await mounted.flush(60)
      expect(portalHookCalled).toBeGreaterThan(0)
      expect(viewportHookCalled).toBeGreaterThan(0)
      expect(themeSelectorCalled).toBeGreaterThan(0)
      expect(mobileHookCalled).toBeGreaterThan(0)
      expect(mounted.container.textContent).toContain('75%')
      expect(mounted.container.textContent).toContain('alice@example.com')
      expect(mounted.container.querySelector('svg')).not.toBeNull()
      // ComposerQuotaPill renders inline mini quota bars inside the pill trigger
      const miniBars = mounted.container.querySelectorAll('.antigravity-usage-pill .dp2-quota-mini-bar')
      expect(miniBars).toHaveLength(1)
      // ComposerQuotaPill uses showClose={false} + refreshPlacement="header" (subtle header refresh, no footer without pluginNavigation)
      const pillBtn = mounted.container.querySelector<HTMLButtonElement>('.antigravity-usage-pill')
      expect(pillBtn).not.toBeNull()
      await clickElement(pillBtn)
      await mounted.flush(20)
      expect(document.querySelector('.dp2-popover .dp2-overlay-close')).toBeNull()
      expect(document.querySelector('.dp2-popover .dp2-quota-popover-footer')).toBeNull()
      expect(
        document.querySelector('.dp2-popover .dp2-overlay-actions .dp2-button')?.getAttribute('data-variant'),
      ).toBe('subtle')
      // Cordis activates and withdraws plugin navigation when the peer permissions change.
      const effectIndex = effects.length
      services.set('pluginNavigation', {
        openBundle(pkg: string) {
          openedBundle = pkg
        },
      })
      await React.act(async () => {
        subscriptions.get('pluginNavigation')!()
      })
      await mounted.flush(20)
      const settingsShortcut = document.querySelector<HTMLButtonElement>('.dp2-popover .dp2-quota-settings-btn')
      expect(settingsShortcut).not.toBeNull()
      await clickElement(settingsShortcut)
      await mounted.flush(20)
      expect(openedBundle).toBe(PACKAGE_NAME)
      // When pluginNavigation is later disposed, shortcut disappears reactively
      services.delete('pluginNavigation')
      await React.act(async () => {
        await effects.splice(effectIndex, 1)[0]!()
      })
      await clickElement(pillBtn)
      await mounted.flush(20)
      expect(document.querySelector('.dp2-popover .dp2-quota-settings-btn')).toBeNull()
      await React.act(async () => {
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      })
      await mounted.flush(20)
      // Model menu option & pane contract smoke
      const menuOptionBtn = mounted.container.querySelector<HTMLButtonElement>(
        'button[role="menuitem"][data-model-menu-pane="antigravity-account-quota"]',
      )
      expect(menuOptionBtn).not.toBeNull()
      await clickElement(menuOptionBtn)
      expect(openedPane).toEqual({
        key: 'antigravity-account-quota',
        title: createStaticTranslator('ru')('modelMenu.paneTitle'),
      })
      expect(mounted.container.querySelector('.antigravity-model-menu-pane')).not.toBeNull()
      // SettingsPage uses <div role="heading" aria-level="2"> instead of <h2>
      expect(mounted.container.querySelector('[role="heading"][aria-level="2"]')).not.toBeNull()
      expect(mounted.container.querySelector('[data-variant="embedded"]')).not.toBeNull()
    } finally {
      await mounted.unmount()
      for (const cleanup of effects.reverse()) await cleanup()
    }
    expect(disposedSlots).toBe(7)
  })

  it('retries $mount when HMR previous instance still owns the package namespace', async () => {
    const { plugin } = loadBuiltClientPlugin()
    const effects: Array<() => void | Promise<void>> = []
    let attempts = 0
    let unmounted = 0

    const ctx = {
      slots: {
        register: () => () => undefined,
        inject: (_slot: string, fn: () => () => void) => fn(),
      },
      remote: {
        async $mount() {
          attempts += 1
          if (attempts === 1) throw new Error('client api: unary method antigravity.listAccounts is already mounted')
          if (attempts === 2) {
            throw new Error('client api: namespace "antigravity" conflicts with an existing Remote namespace')
          }
          return () => {
            unmounted += 1
          }
        },
        $on: () => () => undefined,
      },
      get: () => undefined,
      effect(fn: () => (() => void | Promise<void>) | void) {
        const cleanup = fn()
        if (typeof cleanup === 'function') effects.push(cleanup)
      },
      inject: () => ({ dispose: () => undefined }),
    }

    plugin.apply(ctx)
    await new Promise((r) => setTimeout(r, 320))
    expect(attempts).toBe(3)

    for (const cleanup of effects.reverse()) await cleanup()
    expect(unmounted).toBe(1)
  })
})
