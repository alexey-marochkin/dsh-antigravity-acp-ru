/**
 * `AcpRuntimeManager` 离线并发、事务回滚、退位回收与低完整性诊断单元测试。
 * 全程使用受控 fake `SubprocessRuntime` 与真实临时运行目录，不触碰真实 `agy` 或凭据。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it } from 'vitest'
import { CLI_TOKEN_SUBPATH } from '../src/accounts/isolation.js'
import type { ResolvedAccount } from '../src/accounts/types.js'
import { AGY_ABORTED_CODE } from '../src/core/abort.js'
import { AGY_LINK_ERROR } from '../src/protocol/agent-link.js'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import { AGY_BINARY_ERROR } from '../src/runtime/binary.js'
import { isLowIntegrityTarget, LOW_INTEGRITY_MARKER, runIcacls } from '../src/runtime/integrity.js'

interface FakeProc {
  readonly index: number
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
  readonly runtimeRoot: string
  terminated: boolean
  readonly initRequested: Promise<{ id: unknown; protocolVersion: unknown }>
  replyInitialize: () => void
  releaseExit: () => void
}

interface FakeSubprocessHarness {
  readonly subprocess: SubprocessRuntime
  readonly procs: FakeProc[]
  waitForSpawn: (index: number) => Promise<FakeProc>
}

interface FakeSpawnBehavior {
  /** 设为 true 时 `terminate()` 后不会立刻退出，直到显式调用 `proc.releaseExit()`。 */
  deferExit?: boolean
  /** 设为 true 时 `waitForExit()` 直接返回 false，模拟回收超时。 */
  timeoutExit?: boolean
}

function createFakeSubprocessHarness(
  behaviorForSpawn?: (index: number) => FakeSpawnBehavior | undefined,
): FakeSubprocessHarness {
  const procs: FakeProc[] = []
  const spawnWaiters = new Map<number, Array<(proc: FakeProc) => void>>()

  const waitForSpawn = (index: number): Promise<FakeProc> => {
    const existing = procs[index]
    if (existing) return Promise.resolve(existing)
    return new Promise<FakeProc>((resolve) => {
      const list = spawnWaiters.get(index) ?? []
      list.push(resolve)
      spawnWaiters.set(index, list)
    })
  }

  const subprocess = {
    spawn(options: Parameters<SubprocessRuntime['spawn']>[0]) {
      const idx = procs.length
      const behavior = behaviorForSpawn?.(idx) ?? {}
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      let terminated = false
      let exited = false
      let resolveDone!: (outcome: { exitCode: number | null; signal: NodeJS.Signals | null }) => void
      const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        resolveDone = resolve
      })

      let resolveInitReq!: (req: { id: unknown; protocolVersion: unknown }) => void
      const initRequested = new Promise<{ id: unknown; protocolVersion: unknown }>((resolve) => {
        resolveInitReq = resolve
      })
      let initReq: { id: unknown; protocolVersion: unknown } | undefined

      let buf = ''
      stdin.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        for (;;) {
          const nl = buf.indexOf('\n')
          if (nl === -1) break
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: { protocolVersion?: unknown } }
          if (msg.method === 'initialize') {
            initReq = { id: msg.id, protocolVersion: msg.params?.protocolVersion ?? 1 }
            resolveInitReq(initReq)
          }
        }
      })

      const finishExit = (): void => {
        if (exited) return
        exited = true
        stdin.end()
        stdout.end()
        resolveDone({ exitCode: 0, signal: 'SIGTERM' })
      }

      const terminate = (): void => {
        if (terminated) return
        terminated = true
        proc.terminated = true
        if (!behavior.deferExit) {
          finishExit()
        }
      }

      const env = (options.env ?? {}) as Readonly<Record<string, string | undefined>>
      const tmpDir = env.TMPDIR ?? env.TMP ?? env.TEMP ?? ''
      const proc: FakeProc = {
        index: idx,
        argv: [...options.argv],
        env,
        runtimeRoot: tmpDir ? dirname(tmpDir) : '',
        terminated: false,
        initRequested,
        replyInitialize: () => {
          if (!initReq || terminated) return
          stdout.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: initReq.id,
              result: { protocolVersion: initReq.protocolVersion, agentCapabilities: {} },
            })}\n`,
          )
        },
        releaseExit: finishExit,
      }

      procs.push(proc)
      for (const notify of spawnWaiters.get(idx) ?? []) notify(proc)
      spawnWaiters.delete(idx)

      return {
        stdin,
        stdout,
        stderr: null,
        control: undefined,
        collected: {
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, truncated: false }) },
        },
        done,
        terminate,
        waitForExit: async () => {
          if (behavior.timeoutExit) return false
          if (exited) return true
          await done
          return true
        },
      } as unknown as SubprocessHandle
    },
  } as unknown as SubprocessRuntime

  return { subprocess, procs, waitForSpawn }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('waitUntil timed out')
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const tempDirs: string[] = []

function makeFakeBinary(): { readonly dir: string; readonly fakeBin: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-rt-test-'))
  tempDirs.push(dir)
  const fakeBin = join(dir, 'agy')
  writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })
  return { dir, fakeBin }
}

function managedAccount(id: string, home: string, revision = 1): ResolvedAccount {
  const tokenPath = join(home, ...CLI_TOKEN_SUBPATH)
  mkdirSync(dirname(tokenPath), { recursive: true })
  try {
    writeFileSync(tokenPath, 'test-token\n', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  return { id, alias: id, revision, home, dir: home }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('AcpRuntimeManager', () => {
  it('не пишет настройки через ссылку из каталога CLI и не запускает процесс', async () => {
    const { dir, fakeBin } = makeFakeBinary()
    const card = join(dir, 'card')
    const native = join(card, '.native-cli')
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    const account = managedAccount('old', native)
    symlinkSync(
      outside,
      join(native, '.gemini', 'antigravity-cli', 'dsh-bridge'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const harness = createFakeSubprocessHarness()
    const manager = new AcpRuntimeManager({
      subprocess: harness.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => account,
      disableManagedAgent: true,
      checkLowIntegrity: async () => false,
    })
    try {
      await expect(manager.getLink({})).rejects.toMatchObject({ code: AGY_LINK_ERROR.LAUNCH_FAILED })
      expect(harness.procs).toHaveLength(0)
      expect(existsSync(join(outside, 'settings.json'))).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  it('передаёт один и тот же прежний HOME в аргументы, настройки и окружение ACP', async () => {
    const { dir, fakeBin } = makeFakeBinary()
    const card = join(dir, 'card')
    const native = join(card, '.native-cli')
    const account = managedAccount('legacy', card)
    managedAccount('legacy', native)
    const harness = createFakeSubprocessHarness()
    const manager = new AcpRuntimeManager({
      subprocess: harness.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => account,
      disableManagedAgent: true,
      checkLowIntegrity: async () => false,
    })
    try {
      const link = manager.getLink({})
      const proc = await harness.waitForSpawn(0)
      await proc.initRequested
      proc.replyInitialize()
      await link
      expect(proc.argv[proc.argv.lastIndexOf('--gemini-dir') + 1]).toBe(join(native, '.gemini'))
      expect(proc.argv[proc.argv.lastIndexOf('--app-data-dir') + 1]).toBe('antigravity-cli')
      expect(proc.env).toMatchObject({
        HOME: native,
        ANTIGRAVITY_GEMINI_DIR: join(native, '.gemini'),
        ANTIGRAVITY_APP_DATA_DIR: join(native, '.gemini', 'antigravity-cli'),
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        AGY_CLI_AUTO_COMPACT_OVERRIDE: '100%',
      })
      const settings = join('.gemini', 'antigravity-cli', 'dsh-bridge', 'settings.json')
      expect(existsSync(join(native, settings))).toBe(true)
      expect(existsSync(join(card, settings))).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  it('deduplicates concurrent getLink() for same (accountId, revision, proxyKey); single-waiter abort keeps launch alive, all-waiters abort cancels and rolls back', async () => {
    const { dir, fakeBin } = makeFakeBinary()
    const harness = createFakeSubprocessHarness()

    const manager = new AcpRuntimeManager({
      subprocess: harness.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin, proxyUrl: 'http://127.0.0.1:7890' }),
      resolveAccount: () => managedAccount('acc-shared', dir, 1),
      disableManagedAgent: true,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: async () => false,
    })

    try {
      // 1. 两个并发等待者共享同一次冷启动：其中一个取消，不得中止底层共享启动
      const ac1 = new AbortController()
      const ac2 = new AbortController()
      const p1 = manager.getLink({}, ac1.signal)
      const p2 = manager.getLink({}, ac2.signal)

      const proc0 = await harness.waitForSpawn(0)
      await proc0.initRequested
      expect(harness.procs).toHaveLength(1)
      expect(existsSync(proc0.runtimeRoot)).toBe(true)

      ac1.abort(new Error('waiter-1 cancelled'))
      await expect(p1).rejects.toMatchObject({ code: AGY_ABORTED_CODE })
      await flushMicrotasks()
      expect(proc0.terminated).toBe(false)

      proc0.replyInitialize()
      const link2 = await p2
      expect(link2.closed).toBe(false)
      expect(harness.procs).toHaveLength(1)

      // 再次调用直接复用同一已上线链路
      const link3 = await manager.getLink({})
      expect(link3).toBe(link2)
      expect(harness.procs).toHaveLength(1)
    } finally {
      await manager.dispose()
    }
    expect(harness.procs[0]!.terminated).toBe(true)
    expect(existsSync(harness.procs[0]!.runtimeRoot)).toBe(false)

    // 2. 所有并发等待者全部取消时，底层冷启动必须被中止且临时运行目录确定性回滚释放
    const harness2 = createFakeSubprocessHarness()
    const manager2 = new AcpRuntimeManager({
      subprocess: harness2.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => managedAccount('acc-abort-all', dir, 1),
      disableManagedAgent: true,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: async () => false,
    })

    try {
      const w1 = new AbortController()
      const w2 = new AbortController()
      const p1 = manager2.getLink({}, w1.signal)
      const p2 = manager2.getLink({}, w2.signal)

      const proc = await harness2.waitForSpawn(0)
      await proc.initRequested
      expect(harness2.procs).toHaveLength(1)
      expect(existsSync(proc.runtimeRoot)).toBe(true)

      w1.abort(new Error('first cancelled'))
      await expect(p1).rejects.toMatchObject({ code: AGY_ABORTED_CODE })
      await flushMicrotasks()
      expect(proc.terminated).toBe(false)

      w2.abort(new Error('last cancelled'))
      await expect(p2).rejects.toMatchObject({ code: AGY_ABORTED_CODE })

      await waitUntil(() => proc.terminated && !existsSync(proc.runtimeRoot))
      expect(proc.terminated).toBe(true)
      expect(existsSync(proc.runtimeRoot)).toBe(false)
    } finally {
      await manager2.dispose()
    }
  })

  it('retires a link launched across an account/proxy switch and recycles it immediately when its sole waiter aborts mid-handoff', async () => {
    const { dir, fakeBin } = makeFakeBinary()

    // 场景 A：启动期间代理切换且等待方正常完成 -> 退位到 #retired，不提前杀进程，待排空时回收
    const harnessNormal = createFakeSubprocessHarness()
    let proxyUrl = 'http://127.0.0.1:7890'
    const managerNormal = new AcpRuntimeManager({
      subprocess: harnessNormal.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin, proxyUrl }),
      resolveAccount: () => managedAccount('acc-switch', dir, 1),
      disableManagedAgent: true,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: async () => false,
    })

    try {
      const pending = managerNormal.getLink({})
      const proc0 = await harnessNormal.waitForSpawn(0)
      await proc0.initRequested

      proxyUrl = 'http://127.0.0.1:7891'
      proc0.replyInitialize()

      const link = await pending
      expect(link.closed).toBe(false)
      expect(proc0.terminated).toBe(false)
      expect(managerNormal.retiredCount).toBe(1)

      await managerNormal.drainRetired()
      expect(managerNormal.retiredCount).toBe(0)
      expect(link.closed).toBe(true)
      expect(proc0.terminated).toBe(true)
      expect(existsSync(proc0.runtimeRoot)).toBe(false)
    } finally {
      await managerNormal.dispose()
    }

    // 场景 B：启动期间账号切换，且唯一等待方在交接瞬间（publish 微任务槽）abort -> 不得滞留 #retired，必须立刻回收
    const harnessAbort = createFakeSubprocessHarness()
    const ac = new AbortController()
    let resolveCount = 0
    const managerAbort = new AcpRuntimeManager({
      subprocess: harnessAbort.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => {
        resolveCount += 1
        if (resolveCount === 1) return managedAccount('acc-old', dir, 1)
        // 第 2 次调用位于 promise.then 发布阶段：返回已切换的新账号，同时在交接瞬间触发等待方取消
        ac.abort(new Error('waiter aborted mid-handoff'))
        return managedAccount('acc-new', dir, 2)
      },
      disableManagedAgent: true,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: async () => false,
    })

    try {
      const pending = managerAbort.getLink({}, ac.signal)
      const proc0 = await harnessAbort.waitForSpawn(0)
      await proc0.initRequested
      proc0.replyInitialize()

      await expect(pending).rejects.toMatchObject({ code: AGY_ABORTED_CODE })
      await waitUntil(() => managerAbort.retiredCount === 0 && proc0.terminated && !existsSync(proc0.runtimeRoot))
      expect(managerAbort.retiredCount).toBe(0)
      expect(proc0.terminated).toBe(true)
      expect(existsSync(proc0.runtimeRoot)).toBe(false)
    } finally {
      await managerAbort.dispose()
    }
  })

  it('retireForAccount(accountId) aborts in-flight launches for that account and waits for active recycles to exit', async () => {
    const { dir, fakeBin } = makeFakeBinary()
    // proc0 延迟退出（模拟正在回收中的旧进程），proc1 是该账号的新在途启动，proc2 是另一账号的健康进程
    const harness = createFakeSubprocessHarness((index) => (index === 0 ? { deferExit: true } : undefined))
    let currentAccount = managedAccount('acc-target', dir, 1)

    const manager = new AcpRuntimeManager({
      subprocess: harness.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => currentAccount,
      disableManagedAgent: true,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: async () => false,
    })

    try {
      // 1. 先让 acc-target(rev 1) 上线并启动一次后台回收（deferExit=true 使其停留在 #recycling）
      const p0 = manager.getLink({})
      const proc0 = await harness.waitForSpawn(0)
      await proc0.initRequested
      proc0.replyInitialize()
      const link0 = await p0

      // 升级到 rev 2 触发 acc-target(rev 1) 进入回收，同时为 acc-target(rev 2) 拉起在途冷启动
      currentAccount = managedAccount('acc-target', dir, 2)
      const p1 = manager.getLink({})
      const proc1 = await harness.waitForSpawn(1)
      await proc1.initRequested

      expect(proc0.terminated).toBe(true)
      expect(link0.closed).toBe(true)
      expect(proc1.terminated).toBe(false)

      // 2. 调用 retireForAccount('acc-target')：必须中止 proc1 且等待 proc0 真正退出
      let retireResolved = false
      const retirePromise = manager.retireForAccount('acc-target').then(() => {
        retireResolved = true
      })

      await expect(p1).rejects.toMatchObject({ code: AGY_ABORTED_CODE })
      await waitUntil(() => proc1.terminated && !existsSync(proc1.runtimeRoot))
      // proc0 尚未退出前，retireForAccount 绝不能提前返回
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(retireResolved).toBe(false)

      // 放行 proc0 退出 -> retireForAccount 完成且 proc0 运行目录释放
      proc0.releaseExit()
      await retirePromise
      expect(retireResolved).toBe(true)
      expect(existsSync(proc0.runtimeRoot)).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  it('dispose() and [Symbol.asyncDispose]() racing with an in-flight launch guarantee link closed, subprocess terminated, and runtime directory released', async () => {
    const { dir, fakeBin } = makeFakeBinary()

    // 场景 1：dispose() 与 initialize 刚完成后的 publish 阶段竞态（含 re-entrant dispose() + deferExit）
    const harness1 = createFakeSubprocessHarness(() => ({ deferExit: true }))
    let resolveCount = 0
    let reentrantDispose: Promise<void> | undefined
    const manager1 = new AcpRuntimeManager({
      subprocess: harness1.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => {
        resolveCount += 1
        if (resolveCount === 2) {
          reentrantDispose = manager1.dispose()
        }
        return managedAccount('acc-dispose-race', dir, 1)
      },
      disableManagedAgent: true,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: async () => false,
    })

    const p1 = manager1.getLink({})
    const proc0 = await harness1.waitForSpawn(0)
    await proc0.initRequested
    expect(existsSync(proc0.runtimeRoot)).toBe(true)

    proc0.replyInitialize()
    await waitUntil(() => proc0.terminated && reentrantDispose !== undefined)

    // 并发再调用一次 dispose()，同样必须等到进程退出与目录释放完成
    let secondDisposeDone = false
    const secondDispose = manager1.dispose().then(() => {
      secondDisposeDone = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(secondDisposeDone).toBe(false)

    proc0.releaseExit()
    await Promise.all([reentrantDispose, secondDispose])
    await expect(p1).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
    expect(secondDisposeDone).toBe(true)
    expect(proc0.terminated).toBe(true)
    expect(existsSync(proc0.runtimeRoot)).toBe(false)
    expect(manager1.retiredCount).toBe(0)

    // 场景 2：Symbol.asyncDispose 与在途冷启动竞态
    const harness2 = createFakeSubprocessHarness()
    let capturedProc: FakeProc | undefined
    let launchedPromise: Promise<unknown> | undefined
    {
      await using manager2 = new AcpRuntimeManager({
        subprocess: harness2.subprocess,
        readConfig: () => ({ agyCliPath: fakeBin }),
        resolveAccount: () => managedAccount('acc-async-dispose', dir, 1),
        disableManagedAgent: true,
        disableIsolatedCliSettings: true,
        checkLowIntegrity: async () => false,
      })

      launchedPromise = manager2.getLink({})
      // 防止 await using 退出前未捕获拒绝
      launchedPromise.catch(() => undefined)
      capturedProc = await harness2.waitForSpawn(0)
      await capturedProc.initRequested
      expect(existsSync(capturedProc.runtimeRoot)).toBe(true)
    }

    await expect(launchedPromise).rejects.toBeInstanceOf(LlmError)
    expect(capturedProc.terminated).toBe(true)
    expect(existsSync(capturedProc.runtimeRoot)).toBe(false)
  })

  it('logs a warning instead of failing silently when waitForExit times out during recycle', async () => {
    const { dir, fakeBin } = makeFakeBinary()
    const harness = createFakeSubprocessHarness(() => ({ timeoutExit: true }))
    const warnings: Array<{ message: string; error?: unknown }> = []

    const manager = new AcpRuntimeManager({
      subprocess: harness.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => managedAccount('acc-stuck', dir, 1),
      disableManagedAgent: true,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: async () => false,
      log: {
        info: () => undefined,
        warn: (message, error) => warnings.push({ message, error }),
      },
    })

    const p = manager.getLink({})
    const proc0 = await harness.waitForSpawn(0)
    await proc0.initRequested
    proc0.replyInitialize()
    const link = await p

    await manager.dispose()
    expect(link.closed).toBe(true)
    expect(proc0.terminated).toBe(true)
    expect(warnings.length).toBeGreaterThanOrEqual(1)
    expect(warnings[0]!.message).toContain('未能在回收期限内退出')
    // 进程未退出时保留目录以避免 Windows 句柄冲突，测试末尾手工清理
    if (proc0.runtimeRoot) {
      expect(existsSync(proc0.runtimeRoot)).toBe(true)
      rmSync(proc0.runtimeRoot, { recursive: true, force: true })
    }
  })

  it('rejects with AGY_BINARY_ERROR.LOW_INTEGRITY on low-integrity detection via checkLowIntegrity and integrity.ts runIcacls', async () => {
    const { dir, fakeBin } = makeFakeBinary()
    let spawned = false
    const fakeSubprocess = {
      spawn(options: Parameters<SubprocessRuntime['spawn']>[0]) {
        if (options.argv[0] === 'icacls') {
          return {
            done: Promise.resolve({ exitCode: 0, signal: null }),
            collected: {
              stdout: {
                readFrom: () => ({
                  text: `${options.argv[1]} ${LOW_INTEGRITY_MARKER}:(OI)(CI)(NW)\n`,
                  nextOffset: 0,
                  truncated: false,
                }),
              },
            },
          } as unknown as SubprocessHandle
        }
        spawned = true
        throw new Error('should never spawn acp binary on low integrity')
      },
    } as unknown as SubprocessRuntime

    // 1. 验证 integrity.ts 的 isLowIntegrityTarget + runIcacls 在 win32 下正确识别 Low 标签
    const detected = await isLowIntegrityTarget(
      fakeBin,
      (target) => runIcacls(fakeSubprocess, process.cwd(), [target]),
      'win32',
    )
    expect(detected).toBe(true)

    // 2. 验证 AcpRuntimeManager 通过 checkLowIntegrity 阻断启动并返回 AGY_BINARY_ERROR.LOW_INTEGRITY
    const manager = new AcpRuntimeManager({
      subprocess: fakeSubprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => managedAccount('acc-low-mic', dir, 1),
      disableManagedAgent: true,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: (executable) =>
        isLowIntegrityTarget(executable, (target) => runIcacls(fakeSubprocess, process.cwd(), [target]), 'win32'),
    })

    try {
      await expect(manager.getLink({})).rejects.toMatchObject({
        code: AGY_BINARY_ERROR.LOW_INTEGRITY,
      })
      expect(spawned).toBe(false)
    } finally {
      await manager.dispose()
    }
  })

  it('Issue #25: retires shared ACP runtime and refreshes managed agent.md when enableNativeImageGeneration toggles', async () => {
    const { dir, fakeBin } = makeFakeBinary()
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-rt-genimg-'))
    tempDirs.push(cacheDir)
    const harness = createFakeSubprocessHarness()
    let enableNativeImageGeneration = false

    const manager = new AcpRuntimeManager({
      subprocess: harness.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin, enableNativeImageGeneration }),
      resolveAccount: () => managedAccount('acc-genimg', dir, 1),
      cacheDir,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: async () => false,
    })

    try {
      const p0 = manager.getLink({})
      const proc0 = await harness.waitForSpawn(0)
      await proc0.initRequested
      proc0.replyInitialize()
      const link0 = await p0
      const agentMdPath = join(cacheDir, 'managed-agent', '.agents', 'agents', 'dsh-bridge', 'agent.md')
      expect(readFileSync(agentMdPath, 'utf8')).not.toContain('- generate_image')

      enableNativeImageGeneration = true
      await manager.retireIfRuntimeConfigChanged()
      expect(proc0.terminated).toBe(true)

      const p1 = manager.getLink({})
      const proc1 = await harness.waitForSpawn(1)
      await proc1.initRequested
      proc1.replyInitialize()
      const link1 = await p1
      expect(link1).not.toBe(link0)
      expect(readFileSync(agentMdPath, 'utf8')).toContain('- generate_image')
    } finally {
      await manager.dispose()
    }
  })

  it('rejects getLink with clear LAUNCH_FAILED error and spawns nothing when no active account exists', async () => {
    const { fakeBin } = makeFakeBinary()
    const harness = createFakeSubprocessHarness()
    const manager = new AcpRuntimeManager({
      subprocess: harness.subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => undefined,
      disableManagedAgent: true,
      disableIsolatedCliSettings: true,
      checkLowIntegrity: async () => false,
    })
    try {
      await expect(manager.getLink({})).rejects.toMatchObject({
        code: AGY_LINK_ERROR.LAUNCH_FAILED,
        message: expect.stringContaining('Войдите в аккаунт в разделе «Настройки → Antigravity ACP → Аккаунты»'),
      })
      expect(harness.procs).toHaveLength(0)
    } finally {
      await manager.dispose()
    }
  })
})
