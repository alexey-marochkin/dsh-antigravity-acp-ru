import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AccountsManager } from '../src/accounts/manager.js'
import { resolveAccountsDir } from '../src/accounts/paths.js'
import { saveAccountsFile } from '../src/accounts/store.js'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import { DEFAULT_ACP_SERVER_VERSION, versionCachePaths } from '../src/runtime/binary.js'
import { AntigravityRemoteService, registerAntigravityRemote } from '../src/remote/service.js'
import { ROUTE_FINGERPRINT_VERSION, outputHash, prefixHash, routeBaseFingerprint, routeFingerprint } from '../src/session/session-reuse.js'
import { readSessionMap, writeSessionMap } from '../src/session/session-store.js'
import { apply } from '../src/index.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Config } from '../src/settings.js'
import { ANTIGRAVITY_REMOTE_INVOCATIONS, PACKAGE_NAME, REMOTE_SERVICE_NAME } from '../src/shared/rpc-contract.js'
import {
  createRealProxiedFetch,
  REAL_CLI_TOKEN_ACCOUNTS,
  REAL_TESTS_ENABLED,
} from './helpers/real-env.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('AntigravityRemoteService & plugin composition root', () => {
  it('сверяет доступность терминала на хосте перед каждым запуском и передаёт флаг менеджеру (add и relogin)', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-terminal-rpc-')); dirs.push(baseDir)
    const accounts = new AccountsManager({ baseDir })
    const start = vi.spyOn(accounts, 'startLogin').mockResolvedValue({ snapshot: accounts.snapshot(), message: 'ok' })
    let enabled = false
    const service = new AntigravityRemoteService(new Context(), { accounts, listModels: vi.fn(), installCli: vi.fn(), isTerminalLoginAvailable: () => enabled })
    const reloginRequest = { mode: 'relogin' as const, id: 'existing', terminal: true }
    const addRequest = { mode: 'add' as const, alias: 'CLI', terminal: true }
    try {
      expect((await service.listAccounts()).terminalLoginAvailable).toBe(false)
      enabled = true
      expect((await service.startAccountLogin(reloginRequest)).terminalLoginAvailable).toBe(true)
      expect((await service.startAccountLogin(addRequest)).terminalLoginAvailable).toBe(true)
      expect(start).toHaveBeenNthCalledWith(1, reloginRequest)
      expect(start).toHaveBeenNthCalledWith(2, addRequest)
      enabled = false
      await expect(service.startAccountLogin(reloginRequest)).rejects.toThrow('недоступен')
      await expect(service.startAccountLogin(addRequest)).rejects.toThrow('недоступен')
      await expect(service.startAccountLogin({ mode: 'relogin', terminal: true })).rejects.toThrow(TypeError)
      await expect(service.startAccountLogin({ ...reloginRequest, terminal: 'true' as unknown as boolean })).rejects.toThrow(TypeError)
      expect(start).toHaveBeenCalledTimes(2)
    } finally { await accounts.dispose() }
  })

  it('сверяет доступность входа по коду CLI (noBrowser) для add/relogin и запрещает несовместимые флаги', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-nobrowser-rpc-')); dirs.push(baseDir)
    const accounts = new AccountsManager({ baseDir })
    const start = vi.spyOn(accounts, 'startLogin').mockResolvedValue({ snapshot: accounts.snapshot(), message: 'ok' })
    let enabled = false
    const service = new AntigravityRemoteService(new Context(), { accounts, listModels: vi.fn(), installCli: vi.fn(), isNoBrowserLoginAvailable: () => enabled })
    const reloginRequest = { mode: 'relogin' as const, id: 'existing', noBrowser: true }
    const addRequest = { mode: 'add' as const, alias: 'CLI Code', noBrowser: true }
    try {
      expect((await service.listAccounts()).noBrowserLoginAvailable).toBe(false)
      enabled = true
      expect((await service.startAccountLogin(reloginRequest)).noBrowserLoginAvailable).toBe(true)
      expect((await service.startAccountLogin(addRequest)).noBrowserLoginAvailable).toBe(true)
      expect(start).toHaveBeenNthCalledWith(1, reloginRequest)
      expect(start).toHaveBeenNthCalledWith(2, addRequest)
      enabled = false
      await expect(service.startAccountLogin(reloginRequest)).rejects.toThrow('недоступен')
      await expect(service.startAccountLogin(addRequest)).rejects.toThrow('недоступен')
      await expect(service.startAccountLogin({ mode: 'relogin', noBrowser: true })).rejects.toThrow(TypeError)
      await expect(service.startAccountLogin({ ...reloginRequest, terminal: true })).rejects.toThrow(TypeError)
      await expect(service.startAccountLogin({ ...reloginRequest, noBrowser: 'true' as unknown as boolean })).rejects.toThrow(TypeError)
      expect(start).toHaveBeenCalledTimes(2)
    } finally { await accounts.dispose() }
  })

  it('не запускает ACP, не читает авторизацию и не запрашивает квоту без профиля', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-empty-'))
    dirs.push(baseDir)
    const accounts = new AccountsManager({ baseDir })
    const spawn = vi.fn(), fetchImpl = vi.fn(), readFileImpl = vi.fn(), prepareCredentials = vi.fn()
    const runtime = new AcpRuntimeManager({ resolveAccount: () => accounts.active(), readConfig: () => ({}),
      subprocess: { spawn } as unknown as Context['subprocess'], prepareCredentials })
    const svc = new AntigravityRemoteService(new Context(), { accounts, listModels: vi.fn(), installCli: vi.fn(),
      deps: { fetchImpl, readFileImpl }, isCliInstalled: vi.fn() })
    try {
      expect(await svc.listAccounts()).toMatchObject({ accounts: [], activeAccountId: '' })
      for (const request of [undefined, { accountId: 'primary' }, { accountId: 'missing' }]) {
        expect((await svc.readQuota(request)).error?.code).toBe('token-missing')
      }
      await expect(runtime.getLink({})).rejects.toMatchObject({ code: 'AGY_ACCOUNT_REQUIRED' })
      for (const fn of [spawn, fetchImpl, readFileImpl, prepareCredentials]) expect(fn).not.toHaveBeenCalled()
    } finally { await runtime.dispose(); await accounts.dispose() }
  })

  it('читает HTTP-квоту выбранной карточки и не вызывает даже старый CLI resolver', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-http-scope-'))
    dirs.push(baseDir)
    saveAccountsFile(baseDir, { version: 1, activeAccountId: 'cardA', accounts: ['cardA', 'cardB'].map(id => ({
      id, alias: id, dir: join(baseDir, id), createdAt: 1,
    })) })
    const accounts = new AccountsManager({ baseDir })
    const legacy = { cliQuotaEnabled: () => true, resolveCli: vi.fn() }
    const readFileImpl = vi.fn(async (_file: string) => JSON.stringify({ token: 'fixture', expiry: '2099-01-01T00:00:00Z' }))
    const fetchImpl = vi.fn<typeof fetch>(async url => Response.json(String(url).endsWith(':loadCodeAssist')
      ? { cloudaicompanionProject: 'fixture' } : { groups: [] }))
    const svc = new AntigravityRemoteService(new Context(), { accounts, listModels: vi.fn(), installCli: vi.fn(),
      deps: { fetchImpl, readFileImpl }, ...legacy })
    try {
      for (const force of [false, false, true]) {
        expect(await svc.readQuota({ accountId: 'cardB', force })).toMatchObject({ status: 'ok', credits: { status: 'unavailable' } })
      }
      expect(fetchImpl).toHaveBeenCalledTimes(4)
      for (const [file] of readFileImpl.mock.calls) expect(file).toContain(join(baseDir, 'cardB'))
      expect(legacy.resolveCli).not.toHaveBeenCalled()
      expect(accounts.active()?.id).toBe('cardA')
    } finally { await accounts.dispose() }
  })

  it('при переключении аккаунта сбрасывает кэш предыдущей карточки, сохраняя свежий кэш новой', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-cache-switch-'))
    dirs.push(baseDir)
    saveAccountsFile(baseDir, {
      version: 1,
      activeAccountId: 'cardA',
      accounts: ['cardA', 'cardB'].map((id) => ({ id, alias: id, dir: join(baseDir, id), createdAt: 1 })),
    })
    const accounts = new AccountsManager({ baseDir })
    const readFileImpl = vi.fn(async () => JSON.stringify({ token: 'fixture', expiry: '2099-01-01T00:00:00Z' }))
    const fetchImpl = vi.fn<typeof fetch>(async (url) => Response.json(
      String(url).endsWith(':loadCodeAssist') ? { cloudaicompanionProject: 'fixture' } : { groups: [] },
    ))
    const svc = new AntigravityRemoteService(new Context(), {
      accounts,
      listModels: vi.fn(),
      installCli: vi.fn(),
      deps: { fetchImpl, readFileImpl },
    })
    try {
      await svc.readQuota({ accountId: 'cardA' })
      await svc.readQuota({ accountId: 'cardB' })
      expect(fetchImpl).toHaveBeenCalledTimes(4)

      accounts.activate('cardB')

      // Кэш нового активного аккаунта cardB сохранён (0 новых HTTP-запросов).
      await svc.readQuota({ accountId: 'cardB' })
      expect(fetchImpl).toHaveBeenCalledTimes(4)

      // Кэш прежнего аккаунта cardA инвалидирован (+2 HTTP-запроса: loadCodeAssist + retrieveUserQuotaSummary).
      await svc.readQuota({ accountId: 'cardA' })
      expect(fetchImpl).toHaveBeenCalledTimes(6)
    } finally {
      await accounts.dispose()
    }
  })

  it('сообщает о недостающих методах до регистрации моделей', () => {
    const ctx = { llm: {}, subprocess: { spawn: true } } as unknown as Context
    expect(() => apply(ctx)).toThrow(/llm\.registerAdapter.*subprocess\.spawn/)
  })

  it('сохраняет текстовые модели при изменении API вложений и настроек', async () => {
    const cleanup: Array<() => unknown> = []
    const registerAdapter = vi.fn((_ids: string[], _adapter: { listModels(id: string): Promise<unknown> }) => vi.fn())
    const ctx = {
      llm: { registerAdapter }, subprocess: { spawn: vi.fn() }, attachments: {},
      get: () => ({}), on: vi.fn(), plugin: vi.fn(), logger: { warn: vi.fn() },
      inject: (deps: string[], fn: (scope: unknown) => void) => {
        if (deps.includes('attachments') || deps.includes('settings')) fn(ctx)
      },
      effect: (fn: () => Generator<() => unknown>) => cleanup.push(...fn()),
    } as unknown as Context
    try {
      apply(ctx)
      const adapter = registerAdapter.mock.calls[0]![1]
      expect(await adapter.listModels('antigravity-acp')).toBeInstanceOf(Array)
      expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('attachments.readImage'))
      expect(ctx.logger.warn).toHaveBeenCalledWith(expect.stringContaining('settings.configure'))
    } finally {
      for (const release of cleanup.reverse()) await release()
    }
  })

  it('registers host Typert contribution and wires apply() cleanly', async () => {
    const registeredContributions: unknown[] = []
    const cleanups: Array<() => void | Promise<void>> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const registerAdapter = vi.fn(() => vi.fn())
    const emit = vi.fn()

    const ctx = {
      subprocess: { spawn: vi.fn() },
      llm: { registerAdapter },
      logger: { info: vi.fn(), warn: vi.fn() },
      emit,
      get: (name: string) => name === 'typert'
        ? { register: (c: unknown) => { registeredContributions.push(c); return () => {} } }
        : name === 'settings'
          ? { configure: vi.fn(() => () => {}) }
          : undefined,
      on: (event: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
      },
      inject: (_deps: string[], fn: (scope: unknown) => void) => {
        if (_deps.includes('typert') || _deps.includes('settings')) fn(ctx)
      },
      plugin: vi.fn(),
      fiber: {},
      effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
        const res = cb()
        if (typeof res === 'function') cleanups.push(res)
        else cleanups.push(...res)
      },
    } as unknown as Context

    registerAntigravityRemote(ctx)
    expect(registeredContributions).toHaveLength(1)
    expect(registeredContributions[0]).toMatchObject({
      package: PACKAGE_NAME,
      face: 'host',
      invocations: ANTIGRAVITY_REMOTE_INVOCATIONS,
    })

    const parsed = Config({ hiddenModels: [] })
    apply(ctx, parsed)
    expect(registerAdapter).toHaveBeenCalledWith(['antigravity-acp'], expect.anything())

    for (const fn of listeners.get('loader/volatile-update') ?? []) {
      fn([['hiddenModels']])
      fn([['proxyUrl']])
      fn([['idleRecycleMs']])
    }
    expect(emit).toHaveBeenCalledWith('llm/models-updated', 'antigravity-acp')

    for (const release of cleanups.reverse()) await release()
    expect(REMOTE_SERVICE_NAME).toBe('antigravity')
  })

  it('preserves persisted sessions.json mapping on session/disposed and plugin teardown (restart resume)', async () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'agy-dsh-home-'))
    dirs.push(dshHome)
    const cacheDir = join(dshHome, 'cache', 'antigravity-acp')
    const msg = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const entry = {
      sessionId: 'acp-sess-restart',
      cwd: '/work',
      sentCount: 1,
      sentHash: prefixHash([msg]),
      outputHash: outputHash([{ type: 'text', text: 'ok' }]),
      route: routeFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeBase: routeBaseFingerprint({ provider: 'antigravity-acp', model: 'gemini-4-neon', system: 'sys' }),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      updatedAt: Date.now(),
    }
    expect(await writeSessionMap(cacheDir, { 'session-34d91994::chat': entry })).toBe(true)

    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
    try {
      const cleanups: Array<() => void | Promise<void>> = []
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
      const ctx = {
        subprocess: { spawn: vi.fn() },
        llm: { registerAdapter: vi.fn(() => vi.fn()) },
        logger: { info: vi.fn(), warn: vi.fn() },
        emit: vi.fn(),
        get: (name: string) => name === 'typert'
          ? { register: () => () => {} }
          : name === 'settings'
            ? { configure: vi.fn(() => () => {}) }
            : undefined,
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
        },
        inject: (_deps: string[], fn: (scope: unknown) => void) => {
          if (_deps.includes('typert') || _deps.includes('settings')) fn(ctx)
        },
        plugin: vi.fn(),
        fiber: {},
        effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
          const res = cb()
          if (typeof res === 'function') cleanups.push(res)
          else cleanups.push(...res)
        },
      } as unknown as Context

      apply(ctx, Config({ hiddenModels: [] }))

      // 模拟 DSH 关闭/重启或 live→cold 切换时对活会话派发 session/disposed，随后插件完整卸载
      for (const fn of listeners.get('session/disposed') ?? []) fn({ id: 'session-34d91994' })
      for (const release of cleanups.reverse()) await release()

      // 重启后 sessions.json 中的映射必须完好保留，不能被 session/disposed 清空
      const persisted = await readSessionMap(cacheDir)
      expect(persisted['session-34d91994::chat']).toMatchObject({
        sessionId: 'acp-sess-restart',
        cwd: '/work',
        sentCount: 1,
        sentHash: entry.sentHash,
        route: entry.route,
      })
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })

  it('в режиме auto определяет установленный вариант ACP (cli / standalone / none) и отражает его в listAccounts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-auto-apply-'))
    dirs.push(root)
    const dshHome = join(root, 'dsh-home')
    const acpHome = join(root, 'acp-home')
    const cliBin = join(root, 'cli-bin', process.platform === 'win32' ? 'agy.exe' : 'agy')
    mkdirSync(join(root, 'cli-bin'), { recursive: true })
    writeFileSync(cliBin, '#!/bin/sh\n')

    const prevDshHome = process.env.DSH_HOME
    const prevAcpHome = process.env.AGY_ACP_HOME
    const prevAcpBin = process.env.AGY_ACP_BIN
    const prevCliBin = process.env.AGY_CLI_BIN
    const prevPath = process.env.PATH
    process.env.DSH_HOME = dshHome
    process.env.AGY_ACP_HOME = acpHome
    delete process.env.AGY_ACP_BIN
    delete process.env.AGY_CLI_BIN
    process.env.PATH = ''

    const cleanups: Array<() => void | Promise<void>> = []
    let serviceOpts: ConstructorParameters<typeof AntigravityRemoteService>[1] | undefined
    const ctx = {
      subprocess: { spawn: vi.fn() },
      llm: { registerAdapter: vi.fn(() => vi.fn()) },
      logger: { info: vi.fn(), warn: vi.fn() },
      emit: vi.fn(),
      get: (name: string) => name === 'typert'
        ? { register: () => () => {} }
        : name === 'settings'
          ? { configure: vi.fn(() => () => {}) }
          : undefined,
      on: vi.fn(),
      inject: (_deps: string[], fn: (scope: unknown) => void) => {
        if (_deps.includes('typert') || _deps.includes('settings')) fn(ctx)
      },
      plugin: (_svc: unknown, opts: ConstructorParameters<typeof AntigravityRemoteService>[1]) => {
        serviceOpts = opts
      },
      fiber: {},
      effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
        const res = cb()
        if (typeof res === 'function') cleanups.push(res)
        else cleanups.push(...res)
      },
    } as unknown as Context

    const expectedTerminal = process.platform === 'win32' && process.env.SESSIONNAME?.toLowerCase() !== 'services'
    try {
      apply(ctx, Config({ hiddenModels: [], acpBackend: 'auto', agyCliPath: cliBin }))
      const service = new AntigravityRemoteService(new Context(), serviceOpts!)

      // 1. Отдельный сервер отсутствует, есть только agy CLI -> resolvedBackend='cli'
      expect(await service.listAccounts()).toMatchObject({
        resolvedBackend: 'cli',
        runtimeAvailable: true,
        noBrowserLoginAvailable: true,
        terminalLoginAvailable: expectedTerminal,
      })

      // 2. Появляется кэш отдельного сервера -> auto выбирает 'standalone' и отключает CLI-вход
      const { extractDir } = versionCachePaths(acpHome, DEFAULT_ACP_SERVER_VERSION)
      mkdirSync(extractDir, { recursive: true })
      writeFileSync(join(extractDir, process.platform === 'win32' ? 'agy_acp_server.exe' : 'agy_acp_server.par'), 'stub')
      expect(await service.listAccounts()).toMatchObject({
        resolvedBackend: 'standalone',
        runtimeAvailable: true,
        noBrowserLoginAvailable: false,
        terminalLoginAvailable: false,
      })

      // 3. Оба рантайма отсутствуют -> resolvedBackend='none', runtimeAvailable=false
      rmSync(extractDir, { recursive: true, force: true })
      rmSync(cliBin, { force: true })
      expect(await service.listAccounts()).toMatchObject({
        resolvedBackend: 'none',
        runtimeAvailable: false,
        noBrowserLoginAvailable: false,
        terminalLoginAvailable: false,
      })
    } finally {
      for (const release of cleanups.reverse()) await release()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      if (prevAcpHome === undefined) delete process.env.AGY_ACP_HOME
      else process.env.AGY_ACP_HOME = prevAcpHome
      if (prevAcpBin === undefined) delete process.env.AGY_ACP_BIN
      else process.env.AGY_ACP_BIN = prevAcpBin
      if (prevCliBin === undefined) delete process.env.AGY_CLI_BIN
      else process.env.AGY_CLI_BIN = prevCliBin
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  })

  it.skipIf(!REAL_TESTS_ENABLED || REAL_CLI_TOKEN_ACCOUNTS.length === 0)(
    'читает и кеширует реальную HTTP-квоту без CLI', async () => {
      const accounts = new AccountsManager({ baseDir: resolveAccountsDir() })
      const realAccount = accounts.resolve(REAL_CLI_TOKEN_ACCOUNTS[0]!.id)!
      const realFetch = createRealProxiedFetch()
      const svc = new AntigravityRemoteService(new Context(), { accounts, deps: { fetchImpl: realFetch },
        listModels: vi.fn(), installCli: vi.fn() })
      const readForAccount = () => svc.readQuota({ model: 'gemini-4-neon', accountId: realAccount.id })
      try {
        const ok1 = await readForAccount()
        expect(ok1.status, `真实 HTTP 额度读取失败: ${ok1.error?.message ?? ''}`).toBe('ok')
        expect(ok1.requestedModel).toBe('gemini-4-neon')
        expect(ok1.groups.length).toBeGreaterThan(0)
        expect(ok1.credits?.error?.code).toBe('cli-disabled')

        const ok2 = await readForAccount()
        expect(ok2.status).toBe('ok')
        expect(ok2.updatedAt).toBe(ok1.updatedAt) // 命中内存缓存

      } finally {
        await accounts.dispose()
        await realFetch.close()
      }
    },
    120_000,
  )
})
