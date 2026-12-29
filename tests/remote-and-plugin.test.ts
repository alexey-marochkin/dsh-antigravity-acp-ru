/**
 * Host `AntigravityRemoteService` 与插件装配根测试：零 mock fetch、零假模型。
 * 使用本机真实凭据、真实 Cloud Code Assist HTTP 端点与真实官方 `agy` CLI。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountsManager } from '../src/accounts/manager.js'
import { apply } from '../src/index.js'
import { AntigravityRemoteService, registerAntigravityRemote, withStorageDirLock } from '../src/remote/service.js'
import { createEphemeralConversationCleaner, createSubprocessCliRun, fetchAgyModels } from '../src/runtime/agy-cli.js'
import { resolveHttpsProxy } from '../src/runtime/proxy.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import {
  outputHash,
  prefixHash,
  ROUTE_FINGERPRINT_VERSION,
  routeBaseFingerprint,
  routeFingerprint,
} from '../src/session/session-reuse.js'
import { createFileSessionStore, readSessionMap } from '../src/session/session-store.js'
import { Config } from '../src/settings.js'
import { ANTIGRAVITY_REMOTE_INVOCATIONS, PACKAGE_NAME, REMOTE_SERVICE_NAME } from '../src/shared/rpc-contract.js'
import {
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
  it('registers host Typert contribution and wires apply() cleanly', async () => {
    const registeredContributions: unknown[] = []
    const cleanups: Array<() => void | Promise<void>> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const registerAdapter = vi.fn(() => vi.fn())
    const emit = vi.fn()

    const ctx = {
      subprocess: { spawn: vi.fn() },
      llm: { registerAdapter },
      settings: { configure: vi.fn(() => () => {}) },
      logger: { info: vi.fn(), warn: vi.fn() },
      emit,
      typert: {
        register: (c: unknown) => {
          registeredContributions.push(c)
          return () => {}
        },
      },
      get: () => undefined,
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
    expect(ctx.settings.configure).toHaveBeenCalledWith({ auto: false }, ctx.fiber)
    expect(registerAdapter).toHaveBeenCalledWith(['antigravity-acp'], expect.anything())

    for (const fn of listeners.get('loader/volatile-update') ?? []) {
      fn([['hiddenModels']])
      fn([['agyCliPath']])
      fn([['proxyUrl']])
      fn([['idleRecycleMs']])
    }
    expect(emit).toHaveBeenCalledWith('llm/models-updated', 'antigravity-acp')
    expect(emit.mock.calls.filter((call) => call[0] === 'llm/models-updated').length).toBeGreaterThanOrEqual(2)

    for (const release of cleanups.reverse()) await release()
    expect(REMOTE_SERVICE_NAME).toBe('antigravity')
  })

  it('retries remote registration while the previous HMR instance still owns it, then re-registers after release', async () => {
    // 复现线上报错：HMR 先 apply 新实例、后 dispose 旧实例。旧实例占用期间注册必然失败，
    // 若直接放弃，旧实例撤销后 endpoint 永久缺失（Gateway: its strict definition was withdrawn…）。
    const cleanups: Array<() => void | Promise<void>> = []
    let attempt = 0
    let activeDisposers = 0
    const warn = vi.fn()
    const info = vi.fn()

    const ctx = {
      subprocess: { spawn: vi.fn() },
      logger: { info, warn },
      typert: {
        register: (_c: unknown) => {
          attempt += 1
          // 前两次模拟「旧实例仍持有注册」
          if (attempt <= 2)
            throw new Error('typert: package face "@devos-dsh/dsh-antigravity-acp-ru#host" is already registered')
          activeDisposers += 1
          return () => {
            activeDisposers -= 1
          }
        },
      },
      get: () => undefined,
      inject: (_deps: string[], fn: (scope: unknown) => void) => fn(ctx),
      effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
        const res = cb()
        if (typeof res === 'function') cleanups.push(res)
        else cleanups.push(...res)
      },
    } as unknown as Context

    registerAntigravityRemote(ctx)
    expect(activeDisposers).toBe(0)
    expect(warn).not.toHaveBeenCalled()

    await new Promise((r) => setTimeout(r, 500))
    expect(attempt).toBeGreaterThanOrEqual(3)
    expect(activeDisposers).toBe(1)

    // 唯一失败日志只出现在首次占用时，且级别是 info（属于预期重载过程），不是 warn
    expect(info).toHaveBeenCalledWith(expect.stringContaining('HMR 重载中'))

    for (const release of cleanups.reverse()) await release()
    expect(activeDisposers).toBe(0)
  })

  it('fails loud immediately when remote registration throws a non-conflict error instead of retrying as HMR', () => {
    let attempts = 0
    const warn = vi.fn()
    const info = vi.fn()
    const ctx = {
      subprocess: { spawn: vi.fn() },
      logger: { info, warn },
      typert: {
        register: () => {
          attempts += 1
          throw new Error('typert: invocation "antigravity/broken" strict codec has no create() factory')
        },
      },
      get: () => undefined,
      inject: (_deps: string[], fn: (scope: unknown) => void) => fn(ctx),
      effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
        cb()
      },
    } as unknown as Context

    expect(() => registerAntigravityRemote(ctx)).toThrow(/strict codec has no create\(\) factory/)
    expect(attempts).toBe(1)
    expect(info).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('logs warn and stops retrying without throwing uncaughtException when async HMR retry hits a non-conflict error', async () => {
    const cleanups: Array<() => void | Promise<void>> = []
    let attempts = 0
    const warn = vi.fn()
    const info = vi.fn()
    const uncaught: unknown[] = []
    const onUncaught = (err: unknown) => {
      uncaught.push(err)
    }

    const ctx = {
      subprocess: { spawn: vi.fn() },
      logger: { info, warn },
      typert: {
        register: () => {
          attempts += 1
          if (attempts === 1) {
            throw new Error('typert: package face "@devos-dsh/dsh-antigravity-acp-ru#host" is already registered')
          }
          throw new Error('typert: host fiber inactive')
        },
      },
      get: () => undefined,
      inject: (_deps: string[], fn: (scope: unknown) => void) => fn(ctx),
      effect: (cb: () => Generator<() => void | Promise<void>> | (() => void | Promise<void>)) => {
        const res = cb()
        if (typeof res === 'function') cleanups.push(res)
        else cleanups.push(...res)
      },
    } as unknown as Context

    process.on('uncaughtException', onUncaught)
    try {
      expect(() => registerAntigravityRemote(ctx)).not.toThrow()
      expect(attempts).toBe(1)
      expect(info).toHaveBeenCalledTimes(1)

      // 等待重试触发并在非冲突错误后彻底停止（不会继续 100ms 轮询，也不触发未捕获异常）
      await new Promise((r) => setTimeout(r, 350))
      expect(uncaught).toHaveLength(0)
      expect(attempts).toBe(2)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('注册失败')
    } finally {
      process.off('uncaughtException', onUncaught)
      for (const release of cleanups.reverse()) await release()
    }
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
    const seedStore = createFileSessionStore(cacheDir)
    seedStore.set('session-34d91994::chat', entry)
    await seedStore.close()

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
        typert: { register: () => () => {} },
        get: () => undefined,
        on: (event: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
        },
        inject: (_deps: string[], fn: (scope: unknown) => void) => {
          if (_deps.includes('typert')) fn(ctx)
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

  it('AntigravityRemoteService coalesces installCli and getStorageStats, and serializes maintainStorage per account', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-rem-conc-'))
    dirs.push(baseDir)
    const accounts = new AccountsManager({
      baseDir,
      authDriver: {
        async startInteractiveLogin() {
          throw new Error('not used')
        },
        async probeAccountStatus() {
          return { signedIn: true, email: 'conc@example.com' }
        },
      },
      randomId: () => 'acc_conc_1',
    })
    await accounts.importRefreshToken({ mode: 'add', refreshToken: '1//0g-conc-12345' })

    let installRuns = 0
    let releaseInstall!: () => void
    let installEntered!: () => void
    const installEnteredPromise = new Promise<void>((r) => {
      installEntered = r
    })
    const installGate = new Promise<void>((r) => {
      releaseInstall = r
    })

    const cliEvents: string[] = []
    let statsRuns = 0
    let activeStorageOps = 0
    let maxStorageConcurrency = 0
    let releaseStats!: () => void
    const statsGate = new Promise<void>((r) => {
      releaseStats = r
    })
    let statsEntered!: () => void
    const statsEnteredPromise = new Promise<void>((r) => {
      statsEntered = r
    })
    let releaseCompact!: () => void
    const compactGate = new Promise<void>((r) => {
      releaseCompact = r
    })
    let compactEntered!: () => void
    const compactEnteredPromise = new Promise<void>((r) => {
      compactEntered = r
    })

    const svc = new AntigravityRemoteService(new Context(), {
      accounts,
      resolveCli: () => ({
        cliPath: '/usr/local/bin/agy',
        run: async ({ argv }) => {
          const sub = argv.slice(1).join(' ')
          cliEvents.push(`start:${sub}`)
          activeStorageOps += 1
          maxStorageConcurrency = Math.max(maxStorageConcurrency, activeStorageOps)
          try {
            if (sub.startsWith('conversations list')) {
              statsRuns += 1
              if (statsRuns === 1) {
                statsEntered()
                await statsGate
              }
              return { exitCode: 0, stdout: 'Saved conversations: 3 (total 1.5 MB)\n', stderr: '' }
            }
            if (sub === 'conversations compact --yes') {
              compactEntered()
              await compactGate
              return { exitCode: 0, stdout: 'Compacted 3 conversations\n', stderr: '' }
            }
            return { exitCode: 0, stdout: 'OK\n', stderr: '' }
          } finally {
            activeStorageOps -= 1
            cliEvents.push(`end:${sub}`)
          }
        },
      }),
      listModels: async () => ({ status: 'ok', models: [] }),
      installCli: async () => {
        installRuns += 1
        installEntered()
        await installGate
        return { installed: true, message: 'installed 1.0' }
      },
    })

    // 1. 并发 installCli 单飞
    const installPending = Promise.all([svc.installCli(), svc.installCli(), svc.installCli()])
    await installEnteredPromise
    expect(installRuns).toBe(1)
    releaseInstall()
    const installResults = await installPending
    expect(installRuns).toBe(1)
    expect(installResults.every((r) => r.installed)).toBe(true)

    // 2. 并发 getStorageStats 单飞
    const statsPending = Promise.all([svc.getStorageStats(), svc.getStorageStats(), svc.getStorageStats()])
    await statsEnteredPromise
    expect(statsRuns).toBe(1)
    releaseStats()
    const statsResults = await statsPending
    expect(statsRuns).toBe(1)
    expect(statsResults.every((r) => r.status === 'ok' && r.count === 3)).toBe(true)
    expect(statsResults[0]?.accountId).toBe('acc_conc_1')
    const callsBefore = cliEvents.length
    for (const expectedAccountId of [undefined, 'different']) {
      expect(await svc.maintainStorage({ action: 'clean-old', expectedAccountId })).toMatchObject({
        status: 'error',
        messageKey: 'rpc.storage.accountChanged',
      })
    }
    expect(cliEvents).toHaveLength(callsBefore)

    // 3. maintainStorage 与并发 clean-old / getStorageStats 按账号互斥串行，绝不同时操作同一 SQLite 库
    const compactPromise = svc.maintainStorage({ action: 'compact' })
    await compactEnteredPromise
    const cleanPromise = svc.maintainStorage({ action: 'clean-old', expectedAccountId: 'acc_conc_1' })
    const readDuringMaint = svc.getStorageStats()
    await new Promise((r) => setTimeout(r, 20))
    expect(maxStorageConcurrency).toBe(1)
    releaseCompact()
    const [rCompact, rClean, rRead] = await Promise.all([compactPromise, cleanPromise, readDuringMaint])
    expect(maxStorageConcurrency).toBe(1)
    expect(rCompact.status).toBe('ok')
    expect(rClean.status).toBe('ok')
    expect(rCompact.messageKey).toBe('rpc.storage.compacted')
    expect(rClean.messageKey).toBe('rpc.storage.cleaned')
    expect(rRead.status).toBe('ok')
    expect(cliEvents.indexOf('end:conversations compact --yes')).toBeLessThan(
      cliEvents.indexOf('start:conversations clean --older-than 30d --keep-recent 50 --yes'),
    )

    await accounts.dispose()
  })

  it('readQuota detects account revision changes (relogin) and deletion in finalizeQuota with bounded retry', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-rem-rev-'))
    dirs.push(baseDir)

    const driver = {
      async startInteractiveLogin() {
        throw new Error('not used')
      },
      async probeAccountStatus() {
        return { signedIn: true, email: 'user@example.com' }
      },
    }
    let seqId = 0
    const accounts = new AccountsManager({
      baseDir,
      authDriver: driver,
      randomId: () => `acc_rev_${++seqId}`,
    })
    await accounts.importRefreshToken({ mode: 'add', alias: 'RevA', refreshToken: '1//0g-rev-init-12345' })
    accounts.activate('acc_rev_1')
    const accId = accounts.active()!.id
    expect(accId).toBe('acc_rev_1')

    const usageJson = (plan: string, pct: number) =>
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            plan_name: plan,
            groups: [
              {
                name: 'Gemini',
                models: ['gemini-4-neon'],
                buckets: [{ name: '5h', window: '5h', remaining_fraction: pct / 100 }],
              },
            ],
          },
        },
      })

    let usageCalls = 0
    let releaseFirst!: () => void
    let firstEntered!: () => void
    let pauseOnCall = 1
    let currentPlan = 'Plan Old'
    let currentPct = 80

    const svc = new AntigravityRemoteService(new Context(), {
      accounts,
      resolveCli: () => ({
        cliPath: '/usr/local/bin/agy',
        run: async () => {
          usageCalls += 1
          const snapshotPlan = currentPlan
          const snapshotPct = currentPct
          if (usageCalls === pauseOnCall) {
            firstEntered()
            await new Promise<void>((r) => {
              releaseFirst = r
            })
          }
          return { exitCode: 0, stdout: usageJson(snapshotPlan, snapshotPct), stderr: '' }
        },
      }),
      listModels: async () => ({ status: 'ok', models: [] }),
      installCli: async () => ({ installed: false, message: 'ok' }),
    })

    // 1. 无 requestedId：在途期间活跃账号原地重登（revision 递增），必须重查并返回新账号额度
    let entered = new Promise<void>((r) => {
      firstEntered = r
    })
    const activeRead = svc.readQuota()
    await entered
    currentPlan = 'Plan New'
    currentPct = 45
    await accounts.importRefreshToken({ mode: 'relogin', id: accId, refreshToken: '1//0g-rev-relogin-12345' })
    releaseFirst()
    const resActive = await activeRead
    expect(resActive.status).toBe('ok')
    expect(resActive.plan).toBe('Plan New')
    expect(usageCalls).toBe(2)

    // 2. 带 requestedId：在途期间该账号原地重登，必须校验 revision 并重查返回新额度
    pauseOnCall = 3
    entered = new Promise<void>((r) => {
      firstEntered = r
    })
    const targetedRead = svc.readQuota({ accountId: accId, force: true })
    await entered
    currentPlan = 'Plan Relogin 2'
    currentPct = 22
    await accounts.importRefreshToken({ mode: 'relogin', id: accId, refreshToken: '1//0g-rev-relogin-2-12345' })
    releaseFirst()
    const resTargeted = await targetedRead
    expect(resTargeted.status).toBe('ok')
    expect(resTargeted.plan).toBe('Plan Relogin 2')
    expect(usageCalls).toBe(4)

    // 3. 带 requestedId：在途期间账号被删除，必须抛出账号不存在错误
    pauseOnCall = 5
    entered = new Promise<void>((r) => {
      firstEntered = r
    })
    const deletedRead = svc.readQuota({ accountId: accId, force: true })
    await entered
    await accounts.remove(accId)
    releaseFirst()
    await expect(deletedRead).rejects.toThrow(/账号不存在或已删除/)

    // 4. revision 每次都在途递增时受 depth < 2 上限保护，绝不无限递归
    let alwaysBumpRev = 0
    let boundedUsageCalls = 0
    const bumpingAccounts = {
      active: () => ({
        id: 'acc_bump',
        alias: 'bump@example.com',
        home: baseDir,
        dir: baseDir,
        revision: alwaysBumpRev,
      }),
      resolve: () => ({
        id: 'acc_bump',
        alias: 'bump@example.com',
        home: baseDir,
        dir: baseDir,
        revision: alwaysBumpRev,
      }),
      subscribe: () => () => {},
      snapshot: () => ({ accounts: [], activeAccountId: 'acc_bump', auth: { phase: 'idle' as const } }),
    } as unknown as AccountsManager
    const boundedSvc = new AntigravityRemoteService(new Context(), {
      accounts: bumpingAccounts,
      resolveCli: () => ({
        cliPath: '/usr/local/bin/agy',
        run: async () => {
          boundedUsageCalls += 1
          alwaysBumpRev += 1
          return { exitCode: 0, stdout: usageJson(`Plan-${boundedUsageCalls}`, 50), stderr: '' }
        },
      }),
      listModels: async () => ({ status: 'ok', models: [] }),
      installCli: async () => ({ installed: false, message: 'ok' }),
    })
    const boundedRes = await boundedSvc.readQuota()
    expect(boundedRes.status).toBe('ok')
    expect(boundedUsageCalls).toBe(3) // 初始 1 次 + 最多重试 2 次

    await accounts.dispose()
  })

  it('getStorageStats re-checks active account after waiting on lock, and shares directory lock with ephemeralCleaner', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-rem-stor-'))
    dirs.push(baseDir)

    const driver = {
      async startInteractiveLogin() {
        throw new Error('not used')
      },
      async probeAccountStatus() {
        return { signedIn: true, email: 'stor@example.com' }
      },
    }
    let seqId = 0
    const accounts = new AccountsManager({
      baseDir,
      authDriver: driver,
      randomId: () => `acc_stor_${++seqId}`,
    })
    await accounts.importRefreshToken({ mode: 'add', alias: 'StorA', refreshToken: '1//0g-stor-a-12345' })
    await accounts.importRefreshToken({ mode: 'add', alias: 'StorB', refreshToken: '1//0g-stor-b-12345' })
    accounts.activate('acc_stor_1')
    const dirA = accounts.resolve('acc_stor_1')!.dir!
    const dirB = accounts.resolve('acc_stor_2')!.dir!

    const activePerDir = new Map<string, number>()
    const maxPerDir = new Map<string, number>()
    const statsHomes: Array<string | undefined> = []
    let cleanEntered!: () => void
    const cleanEnteredPromise = new Promise<void>((r) => {
      cleanEntered = r
    })
    let releaseClean!: () => void
    const cleanGate = new Promise<void>((r) => {
      releaseClean = r
    })

    const rawRun = async ({ argv, homeDir }: { argv: readonly string[]; homeDir?: string }) => {
      const key = homeDir ?? '__system__'
      const activeNow = (activePerDir.get(key) ?? 0) + 1
      activePerDir.set(key, activeNow)
      maxPerDir.set(key, Math.max(maxPerDir.get(key) ?? 0, activeNow))
      try {
        const sub = argv.slice(1).join(' ')
        if (sub.startsWith('conversations clean --yes')) {
          cleanEntered()
          await cleanGate
          return { exitCode: 0, stdout: 'Cleaned\n', stderr: '' }
        }
        if (sub.startsWith('conversations list')) {
          statsHomes.push(homeDir)
          if (homeDir === dirB) {
            return { exitCode: 0, stdout: 'Saved conversations: 9 (total 8.2 MB)\n', stderr: '' }
          }
          return { exitCode: 0, stdout: 'Saved conversations: 3 (total 1.5 MB)\n', stderr: '' }
        }
        return { exitCode: 0, stdout: 'OK\n', stderr: '' }
      } finally {
        activePerDir.set(key, (activePerDir.get(key) ?? 1) - 1)
      }
    }

    const cleaner = createEphemeralConversationCleaner({
      run: (req) => withStorageDirLock(req.homeDir, () => rawRun(req)),
      resolveCliPath: () => '/usr/local/bin/agy',
      debounceMs: 0,
    })

    const svc = new AntigravityRemoteService(new Context(), {
      accounts,
      resolveCli: () => ({ cliPath: '/usr/local/bin/agy', run: rawRun }),
      listModels: async () => ({ status: 'ok', models: [] }),
      installCli: async () => ({ installed: false, message: 'ok' }),
    })

    // 1. 后台 ephemeralCleaner 持有 dirA 目录锁期间，用户调用 maintainStorage 与 getStorageStats 必须与它串行互斥
    cleaner.enqueue('ephemeral-sess-1', dirA)
    const flushPromise = cleaner.flush()
    await cleanEnteredPromise

    // 2. 等待锁期间把活跃账号从 acc_stor_1 切到 acc_stor_2：getStorageStats 等锁释放后应复核并查询 acc_stor_2
    const statsDuringClean = svc.getStorageStats()
    const maintDuringClean = svc.maintainStorage({ action: 'compact' })
    await new Promise((r) => setTimeout(r, 15))
    expect(maxPerDir.get(dirA)).toBe(1)
    accounts.activate('acc_stor_2')

    releaseClean()
    const [, statsRes, maintRes] = await Promise.all([flushPromise, statsDuringClean, maintDuringClean])
    expect(maxPerDir.get(dirA)).toBe(1)
    expect(maxPerDir.get(dirB)).toBe(1)
    expect(maintRes).toMatchObject({ status: 'error', messageKey: 'rpc.storage.accountChanged' })
    expect(statsRes.status).toBe('ok')
    expect(statsRes.accountId).toBe('acc_stor_2')
    expect(statsRes.count).toBe(9)
    expect(statsRes.totalSize).toBe('8.2 MB')
    expect(statsHomes).toContain(dirB)

    cleaner.dispose()
    await accounts.dispose()
  })

  it('streams live AntigravityEvent notifications via watchEvents and stops cleanly on abort', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-rem-ev-'))
    dirs.push(baseDir)
    const accounts = new AccountsManager({ baseDir })
    let finishInstall!: () => void
    const installGate = new Promise<void>((resolve) => {
      finishInstall = resolve
    })
    const svc = new AntigravityRemoteService(new Context(), {
      accounts,
      listModels: async () => ({ status: 'ok', models: [] }),
      installCli: async (onProgress) => {
        onProgress?.(
          {
            phase: 'downloading',
            version: '1.6.3',
            downloadedBytes: 12_582_912,
            totalBytes: 333_447_168,
            percent: 4,
            bytesPerSecond: 1_572_864,
          },
          '下载 1.6.3… 12.0 MB / 318.0 MB (4%)',
        )
        await installGate
        return { installed: true, message: 'ok' }
      },
    })

    const ac = new AbortController()
    const received: Array<{ kind: string; accountId?: string; message?: string; percent?: number }> = []
    const reader = (async () => {
      for await (const ev of svc.watchEvents(ac.signal)) {
        received.push({
          kind: ev.kind,
          accountId: ev.accountId,
          message: ev.message,
          percent: ev.installProgress?.percent,
        })
        if (received.length >= 3) ac.abort()
      }
    })()

    await new Promise((r) => setTimeout(r, 15))
    svc.emitEvent({ kind: 'auth-changed', accountId: 'acc-1', timestamp: Date.now() })
    const installTask = svc.installCli()
    await new Promise((r) => setTimeout(r, 15))

    // 中途重连的新订阅者应立即回放当前下载进度快照
    const lateAc = new AbortController()
    let replayedPercent: number | undefined
    for await (const ev of svc.watchEvents(lateAc.signal)) {
      replayedPercent = ev.installProgress?.percent
      lateAc.abort()
    }
    expect(replayedPercent).toBe(4)

    finishInstall()
    await installTask
    await reader
    expect(received.some((e) => e.kind === 'auth-changed' && e.accountId === 'acc-1')).toBe(true)
    expect(received.some((e) => e.kind === 'cli-install-progress' && e.percent === 4)).toBe(true)
    expect(received.some((e) => e.kind === 'accounts-changed')).toBe(true)
    await accounts.dispose()
  })

  it('terminates active watchEvents generators when the Cordis service context disposes (Host HMR)', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-rem-hmr-'))
    dirs.push(baseDir)
    const accounts = new AccountsManager({ baseDir })
    const rootCtx = new Context()
    let svc!: AntigravityRemoteService
    const fiber = rootCtx.plugin((scope) => {
      svc = new AntigravityRemoteService(scope, {
        accounts,
        listModels: async () => ({ status: 'ok', models: [] }),
        installCli: async () => ({ installed: true, message: 'ok' }),
      })
    })
    await fiber

    let ended = false
    const consumer = (async () => {
      for await (const _ev of svc.watchEvents()) {
        // 等待宿主卸载触发结束
      }
      ended = true
    })()

    await new Promise((r) => setTimeout(r, 15))
    expect(ended).toBe(false)
    await fiber.dispose()
    await Promise.race([
      consumer,
      new Promise<never>((_res, rej) => setTimeout(() => rej(new Error('watchEvents hung after dispose')), 500)),
    ])
    expect(ended).toBe(true)
    await accounts.dispose()
  })

  it.skipIf(!REAL_TESTS_ENABLED || REAL_CLI_TOKEN_ACCOUNTS.length === 0)(
    'drives official agy CLI quota (usage --json), real agy models, and caching without HTTP fallback',
    async () => {
      const baseDir = mkdtempSync(join(tmpdir(), 'agy-rem-acc-'))
      const cacheDir = mkdtempSync(join(tmpdir(), 'agy-rem-cache-'))
      dirs.push(baseDir, cacheDir)

      const realAccount = REAL_CLI_TOKEN_ACCOUNTS[0]!
      const resolvedReal = {
        id: realAccount.id,
        alias: realAccount.alias,
        home: realAccount.home,
        dir: realAccount.dir,
        revision: 0,
      }
      const accounts = {
        active: () => resolvedReal,
        resolve: (id: string) => (id === realAccount.id ? resolvedReal : undefined),
        subscribe: () => () => {},
        snapshot: () => ({
          accounts: [{ id: realAccount.id, alias: realAccount.alias, active: true, ready: true, createdAt: 1 }],
          activeAccountId: realAccount.id,
          auth: { phase: 'idle' as const },
        }),
        dispose: async () => undefined,
      } as unknown as AccountsManager
      const { runtime, killAll } = createRealSubprocessRuntime()
      const cliRun = createSubprocessCliRun(runtime, () => resolveHttpsProxy(undefined))

      let exposeCli = false

      const catalog = new CatalogStore({
        cacheDir,
        loadCliModels: () => fetchAgyModels(cliRun, REAL_AGY_BIN!, realAccount.dir),
      })

      let observedTierName: string | undefined

      const svc = new AntigravityRemoteService(new Context(), {
        accounts,
        readPlanName: () => observedTierName,
        resolveCli: () => (exposeCli && REAL_AGY_BIN ? { run: cliRun, cliPath: REAL_AGY_BIN } : undefined),
        listModels: async (force) => {
          await catalog.refreshCliModels(force)
          const models = await catalog.listAllModels('antigravity-acp')
          return { status: 'ok', models: models.map(({ id, name }) => ({ id, name })) }
        },
        installCli: async () => ({ installed: false, message: `官方 CLI 已存在：${REAL_AGY_BIN}` }),
      })

      try {
        // 1. 找不到 agy CLI → 必须显式报错（cli-missing），绝不回落直连 HTTP
        const failed = await svc.readQuota()
        expect(failed.status).toBe('error')
        expect(failed.error?.code).toBe('cli-missing')

        // 2. 开启真实 agy CLI → 运行 `agy usage --json` 并缓存
        exposeCli = true
        const ok1 = await svc.readQuota({ model: 'gemini-4-neon' })
        expect(ok1.status, `真实 agy usage 失败: ${ok1.error?.message ?? ''}`).toBe('ok')
        expect(ok1.requestedModel).toBe('gemini-4-neon')
        expect(ok1.groups.length).toBeGreaterThan(0)

        const ok2 = await svc.readQuota({ model: 'gemini-4-neon' })
        expect(ok2.status).toBe('ok')
        expect(ok2.updatedAt).toBe(ok1.updatedAt) // 命中内存缓存

        // 2b. 观察到 ACP session/new _meta.antigravity.tier.name 后，即使命中额度缓存也应补齐 plan 字段
        observedTierName = 'Google AI Pro'
        const okWithPlan = await svc.readQuota({ model: 'gemini-4-neon' })
        expect(okWithPlan.status).toBe('ok')
        expect(okWithPlan.updatedAt).toBe(ok1.updatedAt)
        expect(okWithPlan.plan).toBe('Google AI Pro')

        // 3. listModels 走真实 `agy models`，且按模型暴露精确档位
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
        expect(listed.activeAccountId).toBe(realAccount.id)
        expect(listed.accounts[0]?.id).toBe(realAccount.id)
      } finally {
        killAll()
        await accounts.dispose()
      }
    },
    120_000,
  )

  it('returns empty accounts and explicit account-missing errors without spawning CLI when no accounts exist', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-svc-empty-base-'))
    dirs.push(baseDir)

    let cliInvocations = 0
    const accounts = new AccountsManager({ baseDir })
    const svc = new AntigravityRemoteService(new Context(), {
      accounts,
      resolveCli: () => ({
        cliPath: '/mock/agy',
        run: async () => {
          cliInvocations += 1
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      }),
      listModels: async () => ({ status: 'ok', models: [] }),
      installCli: async () => ({ installed: false, message: 'unused' }),
    })

    try {
      const listed = await svc.listAccounts()
      expect(listed.accounts).toEqual([])
      expect(listed.activeAccountId).toBeNull()

      const quotaSync = await svc.readQuota({ model: 'gemini-4-neon' })
      expect(quotaSync.status).toBe('error')
      expect(quotaSync.error?.code).toBe('account-missing')
      expect(quotaSync.error?.messageKey).toBe('rpc.quota.accountMissing')
      expect(quotaSync.requestedModel).toBe('gemini-4-neon')

      const quotaSwr = await svc.readQuota({ mode: 'swr', model: 'gemini-4-neon' })
      expect(quotaSwr.status).toBe('error')
      expect(quotaSwr.error?.code).toBe('account-missing')
      expect(quotaSwr.refreshing).toBe(false)

      const storage = await svc.getStorageStats()
      expect(storage.status).toBe('error')
      expect(storage.messageKey).toBe('rpc.storage.accountMissing')

      const maintained = await svc.maintainStorage({ action: 'compact' })
      expect(maintained.status).toBe('error')
      expect(maintained.messageKey).toBe('rpc.storage.accountMissing')

      expect(cliInvocations).toBe(0)
    } finally {
      await accounts.dispose()
    }
  })

  it('modern SWR readQuota returns immediately (<5ms), pushes quota-updated via watchEvents, hydrates persisted disk cache across restarts, and aborts in-flight fetch on invalidation', async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'agy-swr-base-'))
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-swr-cache-'))
    dirs.push(baseDir, cacheDir)

    const accounts = new AccountsManager({
      baseDir,
      authDriver: {
        async startInteractiveLogin() {
          throw new Error('unused')
        },
        async probeAccountStatus() {
          return { signedIn: true, email: 'swr@example.com' }
        },
      },
      randomId: () => 'acc_swr_1',
    })
    await accounts.importRefreshToken({ mode: 'add', refreshToken: '1//0g-swr-12345' })
    const usageJson = (pct: number) =>
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            plan_name: 'Google AI Pro',
            groups: [{ name: 'Gemini Models', buckets: [{ name: '5h', window: '5h', remaining_fraction: pct / 100 }] }],
          },
        },
      })

    let runCalls = 0
    let releaseRun!: () => void
    let runEntered!: () => void
    let lastSignal: AbortSignal | undefined
    let nextPct = 88

    const createSvc = () =>
      new AntigravityRemoteService(new Context(), {
        accounts,
        cacheDir,
        resolveCli: () => ({
          cliPath: '/mock/agy',
          run: async (req) => {
            runCalls += 1
            lastSignal = req.signal
            runEntered?.()
            await new Promise<void>((resolve) => {
              releaseRun = resolve
              req.signal?.addEventListener('abort', () => resolve(), { once: true })
            })
            if (req.signal?.aborted) throw new Error('aborted')
            return { exitCode: 0, stdout: usageJson(nextPct), stderr: '' }
          },
        }),
        listModels: async () => ({ status: 'ok', models: [] }),
        installCli: async () => ({ installed: false, message: 'ok' }),
      })

    const svc1 = createSvc()
    const streamAbort = new AbortController()
    const pushed: Array<{ kind: string; pct?: number; refreshing?: boolean }> = []
    const reader = (async () => {
      for await (const ev of svc1.watchEvents(streamAbort.signal)) {
        if (ev.kind === 'quota-updated' && ev.snapshot) {
          pushed.push({
            kind: ev.kind,
            pct: ev.snapshot.groups[0]?.buckets[0]?.remainingPct,
            refreshing: ev.snapshot.refreshing,
          })
        }
      }
    })()

    try {
      let entered = new Promise<void>((r) => {
        runEntered = r
      })
      // 1. Cold start SWR returns status='loading' immediately without blocking on CLI
      const cold = await svc1.readQuota({ mode: 'swr' })
      expect(cold.status).toBe('loading')
      expect(cold.refreshing).toBe(true)
      await entered
      expect(runCalls).toBe(1)

      // Release CLI -> pushes quota-updated via watchEvents
      releaseRun()
      await vi.waitFor(() => expect(pushed).toHaveLength(1))
      expect(pushed[0]).toEqual({ kind: 'quota-updated', pct: 88, refreshing: false })

      // 2. Warm SWR returns instant cache hit with zero extra CLI spawns
      const warm = await svc1.readQuota({ mode: 'swr' })
      expect(warm.status).toBe('ok')
      expect(warm.stale).toBe(false)
      expect(warm.refreshing).toBe(false)
      expect(warm.groups[0]?.buckets[0]?.remainingPct).toBe(88)
      expect(runCalls).toBe(1)

      // Wait for atomic disk cache flush
      await new Promise((r) => setTimeout(r, 30))
      streamAbort.abort()
      await reader

      // 3. Simulated Host restart (new service instance sharing cacheDir): hydrates disk snapshot immediately as stale+refreshing
      nextPct = 64
      entered = new Promise<void>((r) => {
        runEntered = r
      })
      const svc2 = createSvc()
      const stream2Abort = new AbortController()
      const pushed2: number[] = []
      const reader2 = (async () => {
        for await (const ev of svc2.watchEvents(stream2Abort.signal)) {
          if (ev.kind === 'quota-updated' && ev.snapshot?.status === 'ok') {
            pushed2.push(ev.snapshot.groups[0]?.buckets[0]?.remainingPct ?? -1)
          }
        }
      })()

      const hydrated = await svc2.readQuota({ mode: 'swr' })
      expect(hydrated.status).toBe('ok')
      expect(hydrated.stale).toBe(true)
      expect(hydrated.refreshing).toBe(true)
      expect(hydrated.groups[0]?.buckets[0]?.remainingPct).toBe(88)
      await entered
      releaseRun()
      await vi.waitFor(() => expect(pushed2).toEqual([64]))

      // 4. Invalidation aborts in-flight forced background fetch and emits no stale push
      entered = new Promise<void>((r) => {
        runEntered = r
      })
      const forcing = await svc2.readQuota({ mode: 'swr', force: true })
      expect(forcing.status).toBe('ok')
      expect(forcing.refreshing).toBe(true)
      await entered
      svc2.invalidateQuotaCache()
      expect(lastSignal?.aborted).toBe(true)
      await new Promise((r) => setTimeout(r, 30))
      expect(pushed2).toEqual([64])

      stream2Abort.abort()
      await reader2
    } finally {
      await accounts.dispose()
    }
  })
})
