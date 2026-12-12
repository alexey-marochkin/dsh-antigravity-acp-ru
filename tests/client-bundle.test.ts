/**
 * 端到端验证构建产物 `dist/client.js`：
 * - 静态断言零 Node 原生模块依赖、正确声明 `inject`、`remote.antigravity` 绝不进 `inject`；
 * - 按 DSH `@deepseek-ai/dsh-api-gateway` 的真实规则严格校验全部 9 个 RPC 方法的参数个数（arity）
 *   与输入/输出 strict codec；
 * - Вход проверяется на временном реестре. Сценарии карточек и квоты не зависят от рабочего профиля.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import { AccountsManager } from '../src/accounts/manager.js'
import { AntigravityRemoteService } from '../src/remote/service.js'
import type { AccountsResult, ReadQuotaRequest, StartLoginRequest } from '../src/shared/rpc-contract.js'
import { ANTIGRAVITY_REMOTE_INVOCATIONS, PACKAGE_NAME } from '../src/shared/rpc-contract.js'
import { createAntigravityClientApi } from '../src/client/remote.js'

const clientBundleSource = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface RegisteredSlot {
  row: { id: string; name: string; order: number; inject?: (...args: unknown[]) => Record<string, unknown> }
  component: React.ComponentType<Record<string, unknown>>
}

/**
 * 严格复刻 DSH `@deepseek-ai/dsh-api-gateway` 客户端代理的校验行为：
 * 1. `args.length === descriptor.parameters.length`（精确 arity）；
 * 2. 逐参数执行 `parameter.codec.create().parse(arg)`；
 * 3. 调用真实的 `AntigravityRemoteService` 方法；
 * 4. 执行 `descriptor.result.create().parse(result)` 并包装为 `{ ok: true, value }` 信封。
 */
function bindRealServiceWithGatewayValidation(
  descriptors: readonly InvocationDescriptor[],
  service: object,
): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const face: Record<string, (...args: unknown[]) => Promise<unknown>> = {}
  for (const descriptor of descriptors) {
    const endpoint = `${descriptor.namespace}/${descriptor.method}`
    const expected = descriptor.parameters.length
    face[descriptor.method] = async (...args: unknown[]) => {
      if (args.length !== expected) {
        throw new Error(`client api: ${endpoint} expected ${expected} argument(s), got ${args.length}`)
      }
      const validatedArgs = descriptor.parameters.map((param, idx) => {
        const value = args[idx]
        if (value === undefined && param.acceptsUndefined) return undefined
        if (param.codec.mode === 'strict') return param.codec.create().parse(value)
        return value
      })
      const target = (service as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[descriptor.method]
      if (typeof target !== 'function') throw new Error(`Host service missing method: ${endpoint}`)
      try {
        const rawResult = await target.apply(service, validatedArgs)
        const parsedResult = descriptor.result.mode === 'strict'
          ? descriptor.result.create().parse(rawResult)
          : rawResult
        return { ok: true, value: parsedResult }
      } catch (error) {
        return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } }
      }
    }
  }
  return face
}

function loadClientBundleWithService(service?: object, acpBackend: 'auto' | 'cli' | 'standalone' = 'auto') {
  let loaded: { id: string; factory: (req: (id: string) => unknown) => { name: string; inject: string[]; apply: (ctx: unknown) => void } } | undefined
  runInNewContext(clientBundleSource, {
    window: { __ModuleLoader__: { load: (v: unknown) => { loaded = v as typeof loaded } } },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  })
  if (!loaded) throw new Error('dist/client.js 未调用 window.__ModuleLoader__.load')

  const plugin = loaded.factory((id) => {
    if (id === 'react') return React
    throw new Error(`Unexpected require in client bundle: ${id}`)
  })

  const mountCalls: Array<{ package: string; descriptors: InvocationDescriptor[] }> = []
  const injectDecls: string[][] = [plugin.inject]
  const slots = new Map<string, RegisteredSlot>()
  const remoteListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let mountedFace: Record<string, (...args: unknown[]) => Promise<unknown>> | undefined

  const ctx = {
    get: (name: string) => (name === 'remote.antigravity' ? mountedFace : undefined),
    effect: (fn: () => unknown) => { fn() },
    inject: (deps: string[], fn: (scope: unknown) => void) => {
      injectDecls.push(deps)
      fn(ctx)
    },
    remote: {
      $mount: (spec: { package: string; descriptors: InvocationDescriptor[] }) => {
        mountCalls.push(spec)
        if (service) mountedFace = bindRealServiceWithGatewayValidation(spec.descriptors, service)
        return () => { mountedFace = undefined }
      },
      $on: (event: string, listener: (...args: unknown[]) => void) => {
        let set = remoteListeners.get(event)
        if (!set) {
          set = new Set()
          remoteListeners.set(event, set)
        }
        set.add(listener)
        return () => { set?.delete(listener) }
      },
      settings: {
        describe: async () => ({
          ok: true,
          value: { writable: true, namespaces: [{ ns: 'llm-antigravity-acp', revision: 1, value: { hiddenModels: [], acpBackend } }] },
        }),
        mutate: async () => ({ ok: true, value: {} }),
      },
      llm: { listProviders: async () => ({ ok: true, value: [{ id: 'antigravity-acp' }] }) },
    },
    slots: {
      inject: (_name: string, fn: () => () => void) => fn(),
      register: (row: RegisteredSlot['row'], component: RegisteredSlot['component']) => {
        slots.set(row.id, { row, component })
        return () => {}
      },
    },
    modelDirectories: {
      directoryFor: () => {
        const snap = { current: { provider: 'antigravity-acp', model: 'gemini-4-neon' } }
        return {
          store: {
            subscribe: () => () => {},
            getSnapshot: () => snap,
          },
        }
      },
    },
  }

  plugin.apply(ctx)
  const emitRemote = (event: string, ...args: unknown[]) => {
    for (const listener of remoteListeners.get(event) ?? []) listener(...args)
  }
  return { plugin, ctx, mountCalls, injectDecls, slots, getMountedFace: () => mountedFace, emitRemote }
}

describe('dist/client.js bundled TSX client', () => {
  it('contains zero Node builtins, mounts remote.antigravity once, and enforces inject rules', () => {
    expect(clientBundleSource).not.toMatch(/require\(["']node:/)
    expect(clientBundleSource).not.toMatch(/cliQuotaEnabled|agy models|agy -p \/usage|agy \/credits/)
    const { mountCalls, injectDecls, slots } = loadClientBundleWithService()

    expect(mountCalls).toHaveLength(1)
    expect(mountCalls[0]!.package).toBe(PACKAGE_NAME)
    expect(mountCalls[0]!.descriptors.map((d) => d.id)).toEqual(
      ANTIGRAVITY_REMOTE_INVOCATIONS.map((d) => d.id),
    )

    expect(injectDecls[0]).toEqual(expect.arrayContaining(['slots', 'remote', 'remote.settings', 'remote.llm']))
    expect(injectDecls.some((deps) => deps.includes('remote.antigravity'))).toBe(false)
    expect(slots.has('antigravity-acp')).toBe(true)
    expect(slots.has('antigravity-quota')).toBe(true)
  })

  it.each([true, false])('после callback показывает сохранённый аккаунт либо ошибку обмена (успех: %s)', async (success) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-oauth-ui-'))
    dirs.push(root)
    const opts = {
      baseDir: join(root, 'accounts'), loginPort: 0,
      resolveClient: () => ({ clientId: 'test-client', clientSecret: 'test-secret' }),
      fetchImpl: async (url: string | URL | Request) => {
        if (String(url).endsWith('/token')) return success
          ? Response.json({ access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600 })
          : Response.json({ error: 'invalid_grant' }, { status: 400 })
        if (String(url).endsWith('/userinfo')) return Response.json({ email: 'test@example.invalid' })
        throw new Error('Неожиданный адрес тестового запроса')
      },
    }
    const accounts = new AccountsManager(opts)
    const service = new AntigravityRemoteService(new Context(), {
      accounts, listModels: async () => ({ status: 'ok', models: [] }),
      deps: { fetchImpl: async () => Response.json({}, { status: 503 }) },
      installCli: async () => ({ installed: false, message: '' }),
    })
    let tree: TestRenderer.ReactTestRenderer | undefined
    try {
      const { slots, getMountedFace } = loadClientBundleWithService(service)
      const api = createAntigravityClientApi({ get: () => getMountedFace() })
      const start = await api.startAccountLogin({ mode: 'add', alias: 'Loopback-Test' })
      const auth = new URL(start.auth.authUrl!)
      const callback = new URL(auth.searchParams.get('redirect_uri')!)
      callback.searchParams.set('state', auth.searchParams.get('state')!)
      callback.searchParams.set('code', 'one-time-test-code')
      expect((await fetch(callback)).status).toBe(200)
      await vi.waitFor(() => expect(accounts.snapshot().auth.phase).toBe(success ? 'done' : 'failed'))
      const saved = await api.listAccounts()
      expect(saved.accounts.some(a => a.alias === 'Loopback-Test' && a.ready)).toBe(success)
      const reopened = new AccountsManager(opts)
      try { expect(reopened.snapshot().accounts.some(a => a.alias === 'Loopback-Test')).toBe(success) }
      finally { await reopened.dispose() }
      // Открываем вкладку уже после завершения обмена: её результат не должен зависеть от таймера опроса.
      const settings = slots.get('antigravity-acp')!
      const props = { ...settings.row.inject!(), locale: { getSnapshot: () => ({ active: 'ru' }) } }
      await act(async () => { tree = TestRenderer.create(React.createElement(settings.component, props)) })
      const rendered = JSON.stringify(tree!.toJSON())
      expect(rendered).toContain(success ? 'Loopback-Test' : 'Не удалось войти')
      expect(rendered).toContain(success ? 'Вход выполнен' : 'Сервер отклонил данные входа')
      expect(rendered).not.toContain('one-time-test-code')
    } finally {
      await act(async () => tree?.unmount())
      await accounts.dispose()
    }
  })

  it('поздний ответ каталога предыдущего аккаунта не заменяет модели текущего', async () => {
    let finish!: (value: unknown) => void
    const listModels = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue({ status: 'ok', models: [{ id: 'new-id', name: 'Current model' }] })
    const { slots } = loadClientBundleWithService({
      listModels, listAccounts: async () => ({ accounts: [], activeAccountId: '', auth: { phase: 'idle' }, cliInstalled: true }),
    })
    const slot = slots.get('antigravity-acp')!
    const props = { ...slot.row.inject!(), locale: { getSnapshot: () => ({ active: 'ru' }) } }
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => { tree = TestRenderer.create(React.createElement(slot.component, props)) })
      const api = (props as { api?: ReturnType<typeof createAntigravityClientApi> }).api!
      await act(async () => { api.notifyAccountChanged() })
      await act(async () => { finish({ status: 'ok', models: [{ id: 'old-id', name: 'Previous model' }] }) })
      const rendered = JSON.stringify(tree.toJSON())
      expect(rendered).toContain('Current model')
      expect(rendered).not.toContain('Previous model')
    } finally { await act(async () => tree?.unmount()) }
  })

  it.each([
    ['cli', true, true],
    ['cli', false, false],
    ['cli', undefined, false],
    ['auto', true, true],
  ] as const)('способ входа зависит от режима %s и доступности терминала %s', async (backend, available, expectTerminal) => {
    const testCard = { id: 'existing', alias: 'Профиль', active: true, ready: true, system: false, createdAt: 1 }
    const state: AccountsResult = { accounts: [testCard], activeAccountId: testCard.id, cliInstalled: true, auth: { phase: 'idle' },
      ...(available === undefined ? {} : { terminalLoginAvailable: available }) }
    const start = vi.fn(async (_: StartLoginRequest) => state)
    const { slots } = loadClientBundleWithService({ listAccounts: async () => state, startAccountLogin: start,
      listModels: async () => ({ status: 'ok', models: [] }), readQuota: async () => ({ status: 'ok', updatedAt: 'test', groups: [] }) }, backend)
    const slot = slots.get('antigravity-acp')!
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => { tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale: { getSnapshot: () => ({ active: 'ru' }) } })) })
      const button = tree.root.findAllByType('button').find(b => b.children.includes('Войти через терминал'))
      expect(Boolean(button)).toBe(expectTerminal)
      expect(tree.root.findAllByType('button').some(b => b.children.includes('Войти заново'))).toBe(false)
      if (button) {
        expect(start).not.toHaveBeenCalled()
        await act(async () => { button.props.onClick() })
        expect(start.mock.calls).toEqual([[{ mode: 'relogin', id: 'existing', terminal: true }]])
      }
    } finally { await act(async () => tree?.unmount()) }
  })

  it('режим cli с noBrowserLoginAvailable показывает «Войти по коду CLI» и форму ввода кода авторизации', async () => {
    const testCard = { id: 'existing', alias: 'Серверный профиль', active: true, ready: true, system: false, createdAt: 1 }
    const cliAuthUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=c&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=s1'
    let state: AccountsResult = {
      accounts: [testCard], activeAccountId: testCard.id, cliInstalled: true,
      terminalLoginAvailable: false, noBrowserLoginAvailable: true, auth: { phase: 'idle' },
    }
    const start = vi.fn(async (_: StartLoginRequest) => {
      state = { ...state, auth: { phase: 'waiting', mode: 'relogin', accountId: testCard.id, manualCallback: true, authUrl: cliAuthUrl, message: 'Вставьте код' } }
      return state
    })
    const submit = vi.fn(async (_: { callbackUrl: string }) => {
      state = { ...state, auth: { phase: 'exchanging', mode: 'relogin', accountId: testCard.id, message: 'Проверка CLI…' } }
      return state
    })
    const { slots } = loadClientBundleWithService({
      listAccounts: async () => state, startAccountLogin: start, submitAccountCallback: submit,
      listModels: async () => ({ status: 'ok', models: [] }), readQuota: async () => ({ status: 'ok', updatedAt: 'test', groups: [] }),
    }, 'cli')
    const slot = slots.get('antigravity-acp')!
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => { tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale: { getSnapshot: () => ({ active: 'ru' }) } })) })
      expect(tree.root.findAllByType('button').some(b => b.children.includes('Войти через терминал'))).toBe(false)
      const cliBtn = tree.root.findAllByType('button').find(b => b.children.includes('Войти по коду CLI'))!
      expect(cliBtn).toBeDefined()
      await act(async () => { cliBtn.props.onClick() })
      expect(start.mock.calls).toEqual([[{ mode: 'relogin', id: 'existing', noBrowser: true }]])
      const codeInput = tree.root.findAllByType('input').find(i => String(i.props.placeholder || '').includes('antigravity.google/oauth-callback'))!
      expect(codeInput).toBeDefined()
      await act(async () => { codeInput.props.onChange({ target: { value: '4/0CliCodeValue' } }) })
      const submitBtn = tree.root.findAllByType('button').find(b => b.children.includes('Подтвердить код'))!
      expect(submitBtn).toBeDefined()
      await act(async () => { submitBtn.props.onClick() })
      expect(submit.mock.calls).toEqual([[{ callbackUrl: '4/0CliCodeValue' }]])
      expect(JSON.stringify(tree.toJSON())).toContain('Проверка CLI…')
    } finally { await act(async () => tree?.unmount()) }
  })

  it.each([true, false])('повторный вход обновляет именно выбранную карточку (успех: %s)', async success => {
    vi.useFakeTimers()
    const testCard = { id: 'existing', alias: '账号 2', active: true, ready: true, system: false, createdAt: 1 }
    let state: AccountsResult = { accounts: [testCard], activeAccountId: testCard.id, cliInstalled: true, auth: { phase: 'idle' } }
    const start = vi.fn(async (_: StartLoginRequest) => {
      state = { ...state, auth: { phase: 'waiting', accountId: testCard.id } }
      return state
    })
    const quota = vi.fn(async (req: ReadQuotaRequest) => ({
      status: 'ok', updatedAt: 'test', groups: [], plan: req.force ? 'After' : 'Before',
    }))
    const { slots } = loadClientBundleWithService({
      listAccounts: async () => state, listModels: async () => ({ status: 'ok', models: [] }),
      startAccountLogin: start, readQuota: quota,
    }, 'standalone')
    const slot = slots.get('antigravity-acp')!
    const props = { ...slot.row.inject!(), locale: { getSnapshot: () => ({ active: 'ru' }) } }
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => { tree = TestRenderer.create(React.createElement(slot.component, props)) })
      const button = tree.root.findAllByType('button').find(b => b.children.includes('Войти заново'))!
      expect(button.props['aria-label']).toBe('Войти заново: Аккаунт 2')
      await act(async () => { button.props.onClick() })
      expect(start.mock.calls).toEqual([[{ mode: 'relogin', id: 'existing' }]])
      expect(JSON.stringify(tree.toJSON())).toContain('Повторный вход: Аккаунт 2')
      state = { ...state, auth: { accountId: testCard.id, phase: success ? 'done' : 'failed', message: success ? '登录成功；点「使用此账号」切换' : 'invalid_grant' } }
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
      expect(tree.root.findAllByType('article')).toHaveLength(1)
      const rendered = JSON.stringify(tree.toJSON())
      expect(rendered).toContain(success ? 'Повторный вход выполнен: Аккаунт 2' : 'Не удалось повторно войти в аккаунт «Аккаунт 2»: invalid_grant')
      expect(rendered).not.toContain('Чтобы переключиться')
      expect(rendered).toContain(success ? 'Этот аккаунт активен' : 'invalid_grant')
      expect(quota.mock.calls.filter(([req]) => req.force)).toEqual(success ? [[{ accountId: 'existing', force: true }]] : [])
      expect(rendered).toContain(success ? 'After' : 'Before')
    } finally {
      await act(async () => tree?.unmount())
      vi.useRealTimers()
    }
  })

  it('не советует выбирать карточку, если она активна, но вход не выполнен', async () => {
    const readQuota = vi.fn()
    const api = createAntigravityClientApi({ get: () => ({ readQuota, listAccounts: async () => ({
      accounts: [{ id: 'B', ready: false, system: false }], activeAccountId: 'B',
    }) }) })
    expect((await api.readCurrentQuota())?.error?.message).toContain('Войти заново')
    expect(readQuota).not.toHaveBeenCalled()
  })

  it.each([true, false])('пустой реестр или только старая системная запись: нет карточек и запросов квоты (%s)', async legacy => {
    const listAccounts = async () => ({
      accounts: legacy ? [{ id: 'primary', alias: 'Legacy system', system: true, ready: true, active: true, createdAt: 0 }] : [],
      activeAccountId: legacy ? 'primary' : '', auth: { phase: 'idle' }, cliInstalled: true,
    })
    const removeAccount = vi.fn()
    const readQuota = vi.fn()
    const { slots } = loadClientBundleWithService({ listAccounts, readQuota, removeAccount, listModels: async () => ({ status: 'ok', models: [] }) })
    const slot = slots.get('antigravity-acp')!
    const pill = slots.get('antigravity-quota')!
    const locale = { getSnapshot: () => ({ active: 'ru' }) }
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(React.Fragment, null,
          React.createElement(slot.component, { ...slot.row.inject!(), locale }),
          React.createElement(pill.component, { ...pill.row.inject!('test'), locale }),
        ))
      })
      expect(tree.root.findAllByType('article')).toHaveLength(0)
      const rendered = JSON.stringify(tree.toJSON())
      expect(rendered).toContain('Аккаунтов пока нет')
      expect(rendered).toContain('Нет активного аккаунта')
      expect(rendered).not.toContain('Legacy system')
      expect(readQuota).not.toHaveBeenCalled()
      expect(removeAccount).not.toHaveBeenCalled()
    } finally { await act(async () => tree?.unmount()) }
  })

  it('вкладка «Подключение и доп. настройки» позволяет переключить вариант запуска ACP и сохраняет acpBackend через settings.mutate', async () => {
    const loaded = loadClientBundleWithService({
      listAccounts: async () => ({ accounts: [], activeAccountId: '', auth: { phase: 'idle' }, cliInstalled: true }),
      listModels: async () => ({ status: 'ok', models: [] }),
    })
    const mutate = vi.fn(async () => ({ ok: true, value: {} }))
    loaded.ctx.remote.settings.mutate = mutate
    const slot = loaded.slots.get('antigravity-acp')!
    const locale = { getSnapshot: () => ({ active: 'ru' }) }
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale }))
      })
      const hasText = (node: TestRenderer.ReactTestInstance, text: string): boolean =>
        node.children.some(c => typeof c === 'string' ? c.includes(text) : hasText(c, text))

      const advTabBtn = tree.root.findAllByType('button').find(b => hasText(b, 'Подключение и доп. настройки'))!
      await act(async () => { advTabBtn.props.onClick() })

      const cliSegBtn = tree.root.findAllByType('button').find(b => hasText(b, 'Официальный CLI (agy acp)'))!
      await act(async () => { cliSegBtn.props.onClick() })

      const saveBtn = tree.root.findAllByType('button').find(b => hasText(b, 'Сохранить доп. настройки'))!
      await act(async () => { saveBtn.props.onClick() })

      expect(mutate).toHaveBeenCalledWith(
        'llm-antigravity-acp',
        [{ op: 'set', path: ['acpBackend'], value: 'cli' }],
        1,
      )
    } finally {
      await act(async () => tree?.unmount())
    }
  })

  it('на Windows без CLI и отдельного сервера показывает ссылку на скачивание на обеих вкладках и отключает браузерный вход', async () => {
    const startAccountLogin = vi.fn()
    const installCli = vi.fn()
    const loaded = loadClientBundleWithService({
      listAccounts: async () => ({
        accounts: [],
        activeAccountId: '',
        auth: { phase: 'idle' },
        cliInstalled: false,
        cliAutoInstallAvailable: false,
        cliDownloadUrl: 'https://antigravity.google/download/?os=windows',
        runtimeAvailable: false,
      }),
      listModels: async () => ({ status: 'ok', models: [] }),
      startAccountLogin,
      installCli,
    })
    const slot = loaded.slots.get('antigravity-acp')!
    const locale = { getSnapshot: () => ({ active: 'ru' }) }
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale }))
      })
      const hasText = (node: TestRenderer.ReactTestInstance, text: string): boolean =>
        node.children.some(c => typeof c === 'string' ? c.includes(text) : hasText(c, text))

      // Обе вкладки (Аккаунты и Модели) смонтированы — на обеих должна быть ссылка на Windows-установщик, а не кнопка автоустановки.
      const downloadLinks = tree.root.findAllByType('a').filter(a => a.props.href === 'https://antigravity.google/download/?os=windows')
      expect(downloadLinks).toHaveLength(2)
      expect(downloadLinks.every(a => hasText(a, 'Скачать официальный CLI'))).toBe(true)
      expect(tree.root.findAllByType('button').some(b => hasText(b, 'Установить официальный CLI'))).toBe(false)

      // Кнопка «Добавить аккаунт» отключена, браузерный вход не запускается.
      const addBtn = tree.root.findAllByType('button').find(b => hasText(b, 'Добавить аккаунт'))!
      expect(addBtn.props.disabled).toBe(true)
      expect(JSON.stringify(tree.toJSON())).toContain('Не найден ни официальный agy CLI, ни отдельный ACP-сервер')
      expect(startAccountLogin).not.toHaveBeenCalled()
      expect(installCli).not.toHaveBeenCalled()
    } finally {
      await act(async () => tree?.unmount())
    }
  })

  it('на Linux/macOS без CLI показывает кнопку автоустановки на обеих вкладках и устанавливает CLI с вкладки моделей', async () => {
    let installed = false
    const listModels = vi.fn(async () => ({ status: 'ok' as const, models: [] }))
    const installCli = vi.fn(async () => {
      installed = true
      return { installed: true, message: 'Установлен официальный CLI 1.5.28 (/home/user/.local/bin/agy)' }
    })
    const loaded = loadClientBundleWithService({
      listAccounts: async () => ({
        accounts: [],
        activeAccountId: '',
        auth: { phase: 'idle' },
        cliInstalled: installed,
        cliAutoInstallAvailable: true,
        cliDownloadUrl: 'https://antigravity.google/download/',
        runtimeAvailable: installed,
      }),
      listModels,
      installCli,
    })
    const slot = loaded.slots.get('antigravity-acp')!
    const locale = { getSnapshot: () => ({ active: 'ru' }) }
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale }))
      })
      const hasText = (node: TestRenderer.ReactTestInstance, text: string): boolean =>
        node.children.some(c => typeof c === 'string' ? c.includes(text) : hasText(c, text))

      const installButtons = tree.root.findAllByType('button').filter(b => hasText(b, 'Установить официальный CLI'))
      expect(installButtons).toHaveLength(2)
      expect(tree.root.findAllByType('a').some(a => hasText(a, 'Скачать официальный CLI'))).toBe(false)

      // Нажимаем кнопку автоустановки на вкладке «Модели» (вторая кнопка).
      await act(async () => { installButtons[1]!.props.onClick() })
      expect(installCli).toHaveBeenCalledTimes(1)
      expect(listModels).toHaveBeenCalledWith({ force: true })
      expect(tree.root.findAllByType('button').filter(b => hasText(b, 'Установить официальный CLI'))).toHaveLength(0)
    } finally {
      await act(async () => tree?.unmount())
    }
  })

  it('auto с resolvedBackend=cli (terminal + noBrowser) показывает кнопки добавления и входа через CLI и не показывает standalone', async () => {
    const testCard = { id: 'existing', alias: 'CLI Профиль', active: true, ready: true, system: false, createdAt: 1 }
    const state: AccountsResult = {
      accounts: [testCard],
      activeAccountId: testCard.id,
      cliInstalled: true,
      runtimeAvailable: true,
      resolvedBackend: 'cli',
      terminalLoginAvailable: true,
      noBrowserLoginAvailable: true,
      auth: { phase: 'idle' },
    }
    const start = vi.fn(async (_: StartLoginRequest) => state)
    const { slots } = loadClientBundleWithService({
      listAccounts: async () => state,
      startAccountLogin: start,
      listModels: async () => ({ status: 'ok', models: [] }),
      readQuota: async () => ({ status: 'ok', updatedAt: 'test', groups: [] }),
    }, 'auto')
    const slot = slots.get('antigravity-acp')!
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale: { getSnapshot: () => ({ active: 'ru' }) } }))
      })
      const btnText = (b: TestRenderer.ReactTestInstance) => b.children.filter((c): c is string => typeof c === 'string').join('')
      const findBtn = (label: string) => tree.root.findAllByType('button').find(b => btnText(b) === label)

      expect(JSON.stringify(tree.toJSON())).toContain('Автоматический режим: обнаружен официальный agy CLI')
      const addTermBtn = findBtn('Добавить через терминал')!
      const addCodeBtn = findBtn('Добавить по коду CLI')!
      expect(addTermBtn).toBeDefined()
      expect(addTermBtn.props['data-variant']).toBe('primary')
      expect(addCodeBtn).toBeDefined()
      expect(addCodeBtn.props['data-variant']).toBeUndefined()
      expect(findBtn('Войти через терминал')).toBeDefined()
      expect(findBtn('Войти по коду CLI')).toBeDefined()
      expect(findBtn('Добавить аккаунт')).toBeUndefined()
      expect(findBtn('Войти заново')).toBeUndefined()

      await act(async () => { addTermBtn.props.onClick() })
      await act(async () => { addCodeBtn.props.onClick() })
      expect(start.mock.calls).toEqual([
        [{ mode: 'add', terminal: true }],
        [{ mode: 'add', noBrowser: true }],
      ])
    } finally {
      await act(async () => tree?.unmount())
    }
  })

  it('auto с resolvedBackend=cli (только noBrowser) делает primary «Добавить по коду CLI» и скрывает терминал', async () => {
    const testCard = { id: 'existing', alias: 'Web Профиль', active: true, ready: true, system: false, createdAt: 1 }
    const state: AccountsResult = {
      accounts: [testCard],
      activeAccountId: testCard.id,
      cliInstalled: true,
      runtimeAvailable: true,
      resolvedBackend: 'cli',
      terminalLoginAvailable: false,
      noBrowserLoginAvailable: true,
      auth: { phase: 'idle' },
    }
    const { slots } = loadClientBundleWithService({
      listAccounts: async () => state,
      listModels: async () => ({ status: 'ok', models: [] }),
      readQuota: async () => ({ status: 'ok', updatedAt: 'test', groups: [] }),
    }, 'auto')
    const slot = slots.get('antigravity-acp')!
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale: { getSnapshot: () => ({ active: 'ru' }) } }))
      })
      const btnText = (b: TestRenderer.ReactTestInstance) => b.children.filter((c): c is string => typeof c === 'string').join('')
      const findBtn = (label: string) => tree.root.findAllByType('button').find(b => btnText(b) === label)

      const addCodeBtn = findBtn('Добавить по коду CLI')!
      expect(addCodeBtn).toBeDefined()
      expect(addCodeBtn.props['data-variant']).toBe('primary')
      expect(findBtn('Войти по коду CLI')).toBeDefined()
      expect(findBtn('Добавить через терминал')).toBeUndefined()
      expect(findBtn('Войти через терминал')).toBeUndefined()
      expect(findBtn('Добавить аккаунт')).toBeUndefined()
      expect(findBtn('Войти заново')).toBeUndefined()
    } finally {
      await act(async () => tree?.unmount())
    }
  })

  it('auto с resolvedBackend=standalone показывает браузерный вход и скрывает кнопки CLI', async () => {
    const testCard = { id: 'existing', alias: 'Standalone Профиль', active: true, ready: true, system: false, createdAt: 1 }
    const state: AccountsResult = {
      accounts: [testCard],
      activeAccountId: testCard.id,
      cliInstalled: false,
      runtimeAvailable: true,
      resolvedBackend: 'standalone',
      terminalLoginAvailable: false,
      noBrowserLoginAvailable: false,
      auth: { phase: 'idle' },
    }
    const { slots } = loadClientBundleWithService({
      listAccounts: async () => state,
      listModels: async () => ({ status: 'ok', models: [] }),
      readQuota: async () => ({ status: 'ok', updatedAt: 'test', groups: [] }),
    }, 'auto')
    const slot = slots.get('antigravity-acp')!
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale: { getSnapshot: () => ({ active: 'ru' }) } }))
      })
      const btnText = (b: TestRenderer.ReactTestInstance) => b.children.filter((c): c is string => typeof c === 'string').join('')
      const findBtn = (label: string) => tree.root.findAllByType('button').find(b => btnText(b) === label)

      expect(JSON.stringify(tree.toJSON())).toContain('Автоматический режим: обнаружен отдельный ACP-сервер')
      expect(findBtn('Добавить аккаунт')).toBeDefined()
      expect(findBtn('Войти заново')).toBeDefined()
      expect(findBtn('Добавить через терминал')).toBeUndefined()
      expect(findBtn('Добавить по коду CLI')).toBeUndefined()
      expect(findBtn('Войти через терминал')).toBeUndefined()
      expect(findBtn('Войти по коду CLI')).toBeUndefined()
    } finally {
      await act(async () => tree?.unmount())
    }
  })

  it.each([
    ['standalone', 'Отдельный ACP-сервер (agy_acp_server) не найден'],
    ['cli', 'Официальный agy CLI не найден'],
  ] as const)('режим %s без доступного бэкенда показывает адресное предупреждение и отключает добавление', async (backend, expectedNotice) => {
    const state: AccountsResult = {
      accounts: [],
      activeAccountId: '',
      auth: { phase: 'idle' },
      cliInstalled: false,
      runtimeAvailable: false,
      resolvedBackend: 'none',
    }
    const { slots } = loadClientBundleWithService({
      listAccounts: async () => state,
      listModels: async () => ({ status: 'ok', models: [] }),
    }, backend)
    const slot = slots.get('antigravity-acp')!
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale: { getSnapshot: () => ({ active: 'ru' }) } }))
      })
      const btnText = (b: TestRenderer.ReactTestInstance) => b.children.filter((c): c is string => typeof c === 'string').join('')
      const addBtn = tree.root.findAllByType('button').find(b => btnText(b) === 'Добавить аккаунт')!
      expect(addBtn.props.disabled).toBe(true)
      expect(JSON.stringify(tree.toJSON())).toContain(expectedNotice)
    } finally {
      await act(async () => tree?.unmount())
    }
  })

  it('плашка квоты лаконично показывает активный аккаунт, раскрывает его в поповере и обновляется при переключении на хосте', async () => {
    let activeId = 'acc_1'
    const accounts: AccountsResult['accounts'] = [
      { id: 'acc_1', alias: 'Аккаунт 1', email: 'alexey@gmail.com', system: false, active: true, ready: true, createdAt: 1 },
      { id: 'acc_2', alias: 'Рабочий', email: 'second@company.ru', system: false, active: false, ready: true, createdAt: 2 },
      { id: 'acc_3', alias: 'Аккаунт 3', email: 'alexey@work.ru', system: false, active: false, ready: true, createdAt: 3 },
      { id: 'acc_4', alias: 'Аккаунт 4', system: false, active: false, ready: true, createdAt: 4 },
    ]
    const readQuota = vi.fn(async (req: ReadQuotaRequest) => ({
      status: 'ok' as const,
      updatedAt: '2026-12-12T00:00:00Z',
      plan: req.accountId === 'acc_2' ? 'Pro' : 'Free',
      groups: [{
        name: 'Gemini Models',
        buckets: [{ name: '5h', window: '5h', remainingPct: req.accountId === 'acc_2' ? 91 : 12, disabled: false }],
      }],
    }))
    const listAccounts = vi.fn(async (): Promise<AccountsResult> => ({
      accounts: accounts.map((row) => ({ ...row, active: row.id === activeId })),
      activeAccountId: activeId,
      auth: { phase: 'idle' },
      cliInstalled: true,
    }))

    const loaded = loadClientBundleWithService({
      listAccounts,
      readQuota,
      listModels: async () => ({ status: 'ok', models: [] }),
    })
    const pill = loaded.slots.get('antigravity-quota')!
    const locale = { getSnapshot: () => ({ active: 'ru' }) }
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(pill.component, { ...pill.row.inject!('chat-1'), locale }))
      })
      const pillBtn = tree.root.findByType('button')
      expect(pillBtn.props.title).toContain('Аккаунт 1 (alexey@gmail.com)')
      // В закрытой плашке аккаунт не показывается — только группа и мелкий процент у каждой линейки.
      const closedBtnText = JSON.stringify((tree.toJSON() as { children?: unknown })?.children)
      expect(closedBtnText).not.toContain('alexey@gmail')
      expect(closedBtnText).toContain('Gemini Models')
      expect(closedBtnText).toContain('12%')

      // Событие другого провайдера игнорируется; событие от antigravity-acp без смены activeId не перезапрашивает квоту.
      const readsBeforeSame = readQuota.mock.calls.length
      await act(async () => { loaded.emitRemote('llm/models-updated', 'other-provider') })
      await act(async () => { loaded.emitRemote('llm/models-updated', 'antigravity-acp') })
      expect(readQuota).toHaveBeenCalledTimes(readsBeforeSame)

      // Переключение на номерной аккаунт без email -> обновляется title, кнопка остаётся без аккаунта.
      activeId = 'acc_4'
      await act(async () => { loaded.emitRemote('llm/models-updated', 'antigravity-acp') })
      const acc4Btn = tree.root.findByType('button')
      expect(acc4Btn.props.title).toContain('Аккаунт 4')
      expect(JSON.stringify((tree.toJSON() as { children?: unknown })?.children)).not.toContain('Акк. 4')

      // Автопереключение на аккаунт с пользовательской меткой -> live-обновление квоты, title и поповера.
      activeId = 'acc_2'
      await act(async () => { loaded.emitRemote('llm/models-updated', 'antigravity-acp') })
      const updatedBtn = tree.root.findByType('button')
      expect(updatedBtn.props.title).toContain('Рабочий (second@company.ru)')
      expect(JSON.stringify((tree.toJSON() as { children?: unknown })?.children)).not.toContain('Рабочий')
      expect(JSON.stringify((tree.toJSON() as { children?: unknown })?.children)).toContain('91%')

      // Открытие поповера показывает строку «Аккаунт» с полным идентификатором.
      await act(async () => { updatedBtn.props.onClick() })
      const popoverJson = JSON.stringify(tree.toJSON())
      expect(popoverJson).toContain('Аккаунт')
      expect(popoverJson).toContain('Рабочий (second@company.ru)')
    } finally {
      await act(async () => tree?.unmount())
    }
  })

  it('плашка квоты поддерживает смену расположения (input-right / composer-dock) и вида (bars / inline / compact)', async () => {
    let settingsValue = {
      hiddenModels: [] as never[],
      acpBackend: 'auto' as const,
      quotaPillPlacement: 'input-right' as 'input-right' | 'composer-dock',
      quotaPillStyle: 'bars' as 'bars' | 'inline' | 'compact',
    }
    const loaded = loadClientBundleWithService({
      listAccounts: async () => ({
        accounts: [{ id: 'acc_1', alias: 'Аккаунт 1', email: 'user@gmail.com', active: true, ready: true, system: false }],
        activeAccountId: 'acc_1',
        auth: { phase: 'idle' },
        cliInstalled: true,
      }),
      readQuota: async () => ({
        status: 'ok',
        updatedAt: '2026-12-12T00:00:00.000Z',
        plan: 'Google AI Pro',
        groups: [{
          name: 'Gemini Models',
          buckets: [
            { name: 'Weekly', window: 'weekly', remainingPct: 10, disabled: false },
            { name: '5h', window: '5h', remainingPct: 11, disabled: false },
          ],
        }],
      }),
      listModels: async () => ({ status: 'ok', models: [] }),
    })
    loaded.ctx.remote.settings.describe = vi.fn(async () => ({
      ok: true,
      value: {
        writable: true,
        namespaces: [{ ns: 'llm-antigravity-acp', revision: 1, value: settingsValue }],
      },
    }))
    const inputSlot = loaded.slots.get('antigravity-quota')!
    const dockSlot = loaded.slots.get('antigravity-quota-dock')!
    expect(dockSlot).toBeDefined()
    expect(dockSlot.row.name).toBe('conversation.composer.dock')

    const locale = { getSnapshot: () => ({ active: 'ru' }) }
    let inputTree!: TestRenderer.ReactTestRenderer
    let dockTree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        inputTree = TestRenderer.create(React.createElement(inputSlot.component, { ...inputSlot.row.inject!('chat-1'), locale }))
        dockTree = TestRenderer.create(React.createElement(dockSlot.component, { ...dockSlot.row.inject!('chat-1'), locale }))
      })
      // По умолчанию рендерится input-right в стиле bars с мелким % для каждой из двух линеек.
      expect(dockTree.toJSON()).toBeNull()
      const barsJson = JSON.stringify(inputTree.toJSON())
      expect(barsJson).toContain('"data-style":"bars"')
      expect(barsJson).toContain('10%')
      expect(barsJson).toContain('11%')

      // Переключаем в composer-dock + inline (как Kimi на картинке 2).
      settingsValue = { ...settingsValue, quotaPillPlacement: 'composer-dock', quotaPillStyle: 'inline' }
      await act(async () => { loaded.emitRemote('settings/document-updated', 'llm-antigravity-acp') })
      expect(inputTree.toJSON()).toBeNull()
      const inlineJson = JSON.stringify(dockTree.toJSON())
      expect(inlineJson).toContain('"data-style":"inline"')
      expect(inlineJson).toContain('Gemini')
      expect(inlineJson).toContain('Н')
      expect(inlineJson).toContain('10%')
      expect(inlineJson).toContain('5ч')
      expect(inlineJson).toContain('11%')

      // Переключаем в compact в нижней панели.
      settingsValue = { ...settingsValue, quotaPillPlacement: 'composer-dock', quotaPillStyle: 'compact' }
      await act(async () => { loaded.emitRemote('settings/document-updated', 'llm-antigravity-acp') })
      const compactJson = JSON.stringify(dockTree.toJSON())
      expect(compactJson).toContain('"data-style":"compact"')
      expect(compactJson).toContain('10%')
    } finally {
      await act(async () => {
        inputTree?.unmount()
        dockTree?.unmount()
      })
    }
  })

  it('вкладка «Подключение и доп. настройки» сохраняет отключение autoSwitchAccountOnQuota через settings.mutate', async () => {
    const loaded = loadClientBundleWithService({
      listAccounts: async () => ({ accounts: [], activeAccountId: '', auth: { phase: 'idle' }, cliInstalled: true }),
      listModels: async () => ({ status: 'ok', models: [] }),
    })
    const mutate = vi.fn(async () => ({ ok: true, value: {} }))
    loaded.ctx.remote.settings.mutate = mutate
    const slot = loaded.slots.get('antigravity-acp')!
    const locale = { getSnapshot: () => ({ active: 'ru' }) }
    let tree!: TestRenderer.ReactTestRenderer
    try {
      await act(async () => {
        tree = TestRenderer.create(React.createElement(slot.component, { ...slot.row.inject!(), locale }))
      })
      const hasText = (node: TestRenderer.ReactTestInstance, text: string): boolean =>
        node.children.some(c => typeof c === 'string' ? c.includes(text) : hasText(c, text))

      const advTabBtn = tree.root.findAllByType('button').find(b => hasText(b, 'Подключение и доп. настройки'))!
      await act(async () => { advTabBtn.props.onClick() })

      const switchBtn = tree.root.findAllByType('button').find(
        (b) => b.props.role === 'switch' && b.props['aria-label'] === 'Автопереключение аккаунта при исчерпании квоты',
      )!
      expect(switchBtn.props['aria-checked']).toBe(true)
      await act(async () => { switchBtn.props.onClick() })

      const saveBtn = tree.root.findAllByType('button').find(b => hasText(b, 'Сохранить доп. настройки'))!
      await act(async () => { saveBtn.props.onClick() })

      expect(mutate).toHaveBeenCalledWith(
        'llm-antigravity-acp',
        [{ op: 'set', path: ['autoSwitchAccountOnQuota'], value: false }],
        1,
      )
    } finally {
      await act(async () => tree?.unmount())
    }
  })
})
