/**
 * 零 Token 真机活体契约门禁（Live Binary Contract Gate）。
 *
 * 与 `tests/real-*.test.ts` 的本质区别：
 * - 不发任何 `session/prompt`，零额度消耗、零网络推理，1~3 秒完成；
 * - 本机检测到真实 `agy` 二进制且非 `CI=true` 时**自动必跑**（随 `npm run check` 执行，不再静默跳过）；
 * - 显式传 `AGY_REQUIRE_LIVE_CONTRACT=1` 时，若本机缺少 `agy` 二进制直接报错失败；
 * - 仅在明确 `AGY_SKIP_LIVE_CONTRACT=1` 或无 `agy` 的 CI 环境下跳过。
 */

import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import readline from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'
import { isolationArgsForAccount } from '../src/accounts/isolation.js'
import { isRecord } from '../src/core/guards.js'
import { resolveAgentArgs } from '../src/runtime/binary.js'
import { ensureManagedCustomAgent } from '../src/runtime/custom-agent.js'
import { ensureIsolatedCliSettings, MANAGED_CLI_DIR_NAME } from '../src/runtime/isolated-cli-settings.js'
import { buildSubprocessEnv, DEFAULT_ACP_AUTO_COMPACT_OVERRIDE } from '../src/runtime/process-env.js'
import {
  assertValidCliInvocation,
  loadVerifiedContractSnapshot,
  parseHelpFlagsFromText,
} from './contracts/snapshot-loader.js'
import { REAL_AGY_BIN } from './helpers/real-env.js'

const REQUIRE_LIVE = process.env.AGY_REQUIRE_LIVE_CONTRACT === '1'
const SKIP_LIVE = process.env.AGY_SKIP_LIVE_CONTRACT === '1'
const LIVE_CONTRACT_ENABLED = REQUIRE_LIVE
  ? true
  : !SKIP_LIVE && process.env.CI !== 'true' && REAL_AGY_BIN !== undefined

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function runRealAgyHelp(bin: string, args: readonly string[]): string {
  const res = spawnSync(bin, [...args], {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '/tmp',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP: 'true',
    },
  })
  if (res.error) throw res.error
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim()
}

function runZeroTokenAcpInitialize(
  bin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, [...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    const rl = readline.createInterface({ input: child.stdout })
    const timer = setTimeout(() => {
      rl.close()
      child.kill('SIGKILL')
      rejectPromise(new Error(`真实 agy acp initialize 超时: ${stderr.slice(-500)}`))
    }, 15_000)

    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      rl.close()
      rejectPromise(
        new Error(
          `真实 agy acp 在完成 initialize 前退出 (code=${String(code)}, signal=${String(signal)}): ${stderr.slice(-500)}`,
        ),
      )
    })

    rl.on('line', (line) => {
      let msg: unknown
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (!isRecord(msg) || msg.id !== 1) return
      clearTimeout(timer)
      child.removeAllListeners('exit')
      rl.close()
      child.kill('SIGTERM')
      if (msg.error !== undefined) {
        rejectPromise(new Error(`真实 agy acp initialize 返回错误: ${JSON.stringify(msg.error)}`))
        return
      }
      if (!isRecord(msg.result)) {
        rejectPromise(new Error(`真实 agy acp initialize 缺少 result 对象: ${line}`))
        return
      }
      resolvePromise(msg.result)
    })

    child.once('error', (err) => {
      clearTimeout(timer)
      rl.close()
      rejectPromise(err)
    })

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'dsh-live-contract-gate', version: '0.0.0' },
        },
      })}\n`,
    )
  })
}

describe.skipIf(!LIVE_CONTRACT_ENABLED)('零 Token 真机活体契约门禁（Live Binary Contract Gate）', () => {
  it('当前本机真实 agy 二进制的 --help flags 接受生产代码发出的全部子命令与 flags', () => {
    expect(REAL_AGY_BIN, 'AGY_REQUIRE_LIVE_CONTRACT=1 已开启，但本机未找到 agy 二进制').toBeDefined()
    const bin = REAL_AGY_BIN!
    const snapshot = loadVerifiedContractSnapshot()

    const liveFlags: Record<string, readonly string[]> = {
      acp: parseHelpFlagsFromText(runRealAgyHelp(bin, ['acp', '--help'])),
      usage: parseHelpFlagsFromText(runRealAgyHelp(bin, ['usage', '--help'])),
      models: parseHelpFlagsFromText(runRealAgyHelp(bin, ['models', '--help'])),
      login: parseHelpFlagsFromText(runRealAgyHelp(bin, ['login', '--help'])),
      'conversations list': parseHelpFlagsFromText(runRealAgyHelp(bin, ['conversations', 'list', '--help'])),
      'conversations clean': parseHelpFlagsFromText(runRealAgyHelp(bin, ['conversations', 'clean', '--help'])),
      'conversations compact': parseHelpFlagsFromText(runRealAgyHelp(bin, ['conversations', 'compact', '--help'])),
    }

    const invocations: string[][] = [
      [
        bin,
        ...resolveAgentArgs(isolationArgsForAccount('/tmp/acc'), {
          managedAgent: { rootDir: '/tmp/managed', agentName: 'dsh-bridge' },
          isolatedCliDir: { dirName: MANAGED_CLI_DIR_NAME },
        }),
      ],
      [
        bin,
        'acp',
        '--login',
        '--disable-telemetry',
        '--include-default-customizations=false',
        '--log-file',
        '/tmp/a.log',
      ],
      [bin, 'usage', '--json'],
      [bin, 'models'],
      [bin, 'login', '--status'],
      [bin, 'conversations', 'list', '--limit', '1'],
      [bin, 'conversations', 'clean', '--yes', 'conv_12345678'],
      [bin, 'conversations', 'clean', '--older-than', '30d', '--keep-recent', '50', '--yes'],
      [bin, 'conversations', 'compact', '--yes'],
      [bin, 'conversations', 'compact', '--delete-backups', '--yes'],
    ]

    for (const argv of invocations) {
      assertValidCliInvocation(argv, snapshot, liveFlags)
    }
  })

  it('用生产代码生成的托管 CustomAgent + 隔离 settings + 完整启动参数直连真实 agy acp 完成零 token initialize 握手', async () => {
    expect(REAL_AGY_BIN, 'AGY_REQUIRE_LIVE_CONTRACT=1 已开启，但本机未找到 agy 二进制').toBeDefined()
    const bin = REAL_AGY_BIN!
    const workRoot = mkdtempSync(join(tmpdir(), 'dsh-live-contract-'))
    tempDirs.push(workRoot)

    const cacheDir = join(workRoot, 'cache')
    const accountHome = join(workRoot, 'account')
    const tmpSubDir = join(workRoot, 'tmp')

    const managedAgent = await ensureManagedCustomAgent(cacheDir)
    const isolatedSettings = await ensureIsolatedCliSettings({ accountHome })
    const args = resolveAgentArgs(isolationArgsForAccount(accountHome), {
      managedAgent: { rootDir: managedAgent.rootDir, agentName: managedAgent.agentName },
      isolatedCliDir: { dirName: isolatedSettings.cliDirName },
    })

    const env = buildSubprocessEnv({
      tmpDir: tmpSubDir,
      homeDir: accountHome,
      disableAutoUpdate: true,
      autoCompactOverride: DEFAULT_ACP_AUTO_COMPACT_OVERRIDE,
    })

    const init = await runZeroTokenAcpInitialize(bin, args, env)
    expect(init.protocolVersion).toBe(1)

    const agentInfo = isRecord(init.agentInfo) ? init.agentInfo : {}
    expect(typeof agentInfo.version).toBe('string')

    const caps = isRecord(init.agentCapabilities) ? init.agentCapabilities : {}
    const metaAgy = isRecord(caps._meta) && isRecord(caps._meta.antigravity) ? caps._meta.antigravity : {}
    expect(metaAgy.tier).toBe(true)
    expect(metaAgy.autoReview).toBe(true)
    expect(metaAgy.turnUsage).toBe(true)
    expect(isRecord(metaAgy.systemPrompt) && metaAgy.systemPrompt.append).toBe(true)

    const sessionCaps = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : {}
    expect(sessionCaps.resume).toBeDefined()
    expect(sessionCaps.close).toBeDefined()
    expect(sessionCaps.fork).toBeDefined()
  }, 25_000)
})
