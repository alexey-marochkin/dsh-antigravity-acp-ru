/**
 * Host `AntigravityRemoteService` 与插件装配根测试：零 mock fetch、零假模型。
 * 使用本机真实凭据、真实 Cloud Code Assist HTTP 端点与真实官方 `agy` CLI。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AccountsManager } from '../src/accounts/manager.js'
import { resolveAccountsDir } from '../src/accounts/paths.js'
import { saveAccountsFile } from '../src/accounts/store.js'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import { AntigravityRemoteService, registerAntigravityRemote } from '../src/remote/service.js'
import { createSubprocessCliRun, fetchAgyModels } from '../src/runtime/agy-cli.js'
import { resolveHttpsProxy } from '../src/runtime/proxy.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { ROUTE_FINGERPRINT_VERSION, outputHash, prefixHash, routeBaseFingerprint, routeFingerprint } from '../src/session/session-reuse.js'
import { readSessionMap, writeSessionMap } from '../src/session/session-store.js'
import { apply } from '../src/index.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Config } from '../src/settings.js'
import { ANTIGRAVITY_REMOTE_INVOCATIONS, PACKAGE_NAME, REMOTE_SERVICE_NAME } from '../src/shared/rpc-contract.js'
import {
  createRealProxiedFetch,
  createRealSubprocessRuntime,
  REAL_AGY_BIN,
  REAL_CLI_TOKEN_ACCOUNTS,
  REAL_TESTS_ENABLED,
} from './helpers/real-env.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('AntigravityRemoteService & plugin composition root', () => {
  it('не запускает ACP, не читает авторизацию и не запрашивает квоту без профиля', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-empty-'))
    dirs.push(baseDir)
    const accounts = new AccountsManager({ baseDir })
    const spawn = vi.fn(), fetchImpl = vi.fn(), readFileImpl = vi.fn(), prepareCredentials = vi.fn()
    const runtime = new AcpRuntimeManager({ resolveAccount: () => accounts.active(), readConfig: () => ({}),
      subprocess: { spawn } as unknown as Context['subprocess'], prepareCredentials })
    const svc = new AntigravityRemoteService(new Context(), { accounts, listModels: vi.fn(), installCli: vi.fn(),
      deps: { fetchImpl, readFileImpl }, resolveCli: vi.fn() })
    try {
      expect(await svc.listAccounts()).toMatchObject({ accounts: [], activeAccountId: '' })
      for (const request of [undefined, { accountId: 'primary' }, { accountId: 'missing' }]) {
        expect((await svc.readQuota(request)).error?.code).toBe('token-missing')
      }
      await expect(runtime.getLink({})).rejects.toMatchObject({ code: 'AGY_ACCOUNT_REQUIRED' })
      for (const fn of [spawn, fetchImpl, readFileImpl, prepareCredentials]) expect(fn).not.toHaveBeenCalled()
    } finally { await runtime.dispose(); await accounts.dispose() }
  })

  it('передаёт в запросы квоты и credits каталог запрошенной карточки, а не активной', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-cli-scope-'))
    dirs.push(baseDir)
    saveAccountsFile(baseDir, { version: 1, activeAccountId: 'cardA', accounts: ['cardA', 'cardB'].map(id => ({
      id, alias: id, dir: join(baseDir, id), createdAt: 1,
    })) })
    const accounts = new AccountsManager({ baseDir })
    const run = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'fixture' }))
    const svc = new AntigravityRemoteService(new Context(), { accounts, listModels: vi.fn(), installCli: vi.fn(),
      resolveCli: () => ({ cliPath: 'fixture-cli', run }), cliQuotaEnabled: () => true })
    try {
      await svc.readQuota({ accountId: 'cardB' })
      for (const command of ['/usage', '/credits']) expect(run).toHaveBeenCalledWith(expect.objectContaining({
        homeDir: join(baseDir, 'cardB'), argv: expect.arrayContaining([command]),
      }))
      expect(run).toHaveBeenCalledTimes(2)
      await svc.readQuota({ accountId: 'primary' })
      expect(run).toHaveBeenCalledTimes(2)
      expect(accounts.active()?.id).toBe('cardA')
    } finally { await accounts.dispose() }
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

  it.skipIf(!REAL_TESTS_ENABLED || REAL_CLI_TOKEN_ACCOUNTS.length === 0)(
    'drives real HTTP quota, strict cliQuotaEnabled, real agy CLI usage/models, and caching',
    async () => {
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-rem-cache-'))
      dirs.push(cacheDir)
      const accounts = new AccountsManager({ baseDir: resolveAccountsDir() })
      const realAccount = accounts.resolve(REAL_CLI_TOKEN_ACCOUNTS[0]!.id)!
      expect(realAccount.dir).toBeTruthy()
      const realFetch = createRealProxiedFetch()
      const { runtime, killAll } = createRealSubprocessRuntime()
      const cliRun = createSubprocessCliRun(runtime, () => resolveHttpsProxy(undefined))

      let cliEnabled = true
      let exposeCli = false

      const catalog = new CatalogStore({
        cacheDir,
        acpVersion: '1.4.0',
        loadCliModels: () => fetchAgyModels(cliRun, REAL_AGY_BIN!, realAccount.dir),
      })

      const readForAccount = (force = false) => svc.readQuota({ model: 'gemini-4-neon', accountId: realAccount.id, force })
      const svc = new AntigravityRemoteService(new Context(), {
        accounts,
        deps: { fetchImpl: realFetch },
        cliQuotaEnabled: () => cliEnabled,
        resolveCli: () => (exposeCli && REAL_AGY_BIN ? { run: cliRun, cliPath: REAL_AGY_BIN } : undefined),
        listModels: async (force) => {
          await catalog.refreshCliModels(force)
          const models = await catalog.listAllModels('antigravity-acp')
          return { status: 'ok', models: models.map(({ id, name }) => ({ id, name })) }
        },
        installCli: async () => ({ installed: false, message: `官方 CLI 已存在：${REAL_AGY_BIN}` }),
      })

      try {
        // 1. cliQuotaEnabled=true 且找不到 CLI → 必须显式报错，绝不回落 HTTP
        const failed = await readForAccount()
        expect(failed.status).toBe('error')
        expect(failed.error?.message).toContain('cliQuotaEnabled')

        // 2. 关闭 cliQuotaEnabled → 走真实 Cloud Code Assist HTTP 并缓存
        cliEnabled = false
        const ok1 = await readForAccount()
        expect(ok1.status, `真实 HTTP 额度读取失败: ${ok1.error?.message ?? ''}`).toBe('ok')
        expect(ok1.requestedModel).toBe('gemini-4-neon')
        expect(ok1.groups.length).toBeGreaterThan(0)
        expect(ok1.credits?.error?.code).toBe('cli-disabled')

        const ok2 = await readForAccount()
        expect(ok2.status).toBe('ok')
        expect(ok2.updatedAt).toBe(ok1.updatedAt) // 命中内存缓存

        // 3. 开启 cliQuotaEnabled + 真实 agy CLI → 走真实 `agy -p /usage` 与 `/credits`
        cliEnabled = true
        exposeCli = true
        const cliQuota = await readForAccount(true)
        expect(cliQuota.status, `真实 agy /usage 失败: ${cliQuota.error?.message ?? ''}`).toBe('ok')
        expect(cliQuota.groups.length).toBeGreaterThan(0)

        // 4. listModels 走真实 `agy models`，且按模型暴露精确档位
        const modelsRes = await svc.listModels({ force: true })
        expect(modelsRes.status).toBe('ok')
        expect(modelsRes.models.some((m) => m.id === 'gemini-4-neon')).toBe(true)

        const neon = await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')
        const claude = await catalog.resolveModel('antigravity-acp', 'claude-sonnet-5-5')
        const orchestrator = await catalog.resolveModel('antigravity-acp', 'gemini-pro-orchestrator')
        expect(neon.reasoning?.efforts.map((e) => e.id.toString())).toContain('xhigh')
        expect(claude.reasoning?.efforts.map((e) => e.id.toString())).not.toContain('xhigh')
        expect(orchestrator.reasoning).toBeUndefined()

        // 5. listAccounts 无参返回真实账号与 cliInstalled=true
        const listed = await svc.listAccounts()
        expect(listed.cliInstalled).toBe(true)
        expect(listed.accounts.some((account) => account.system)).toBe(false)
        expect(listed.accounts.some((account) => account.id === realAccount.id)).toBe(true)
      } finally {
        killAll()
        await accounts.dispose()
        await realFetch.close()
      }
    },
    120_000,
  )
})
