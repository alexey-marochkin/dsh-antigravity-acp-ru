/**
 * runtime/proxy、process-env、binary、agy-cli 测试：零 mock fetch / 零 mock undici。
 * 代理路由用真实本地 HTTP 服务器 + 真实 undici ProxyAgent 验证；
 * `agy models` 解析除离线断言外，实机环境也直跑真实 `agy models`。
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it } from 'vitest'
import { AGY_LINK_ERROR } from '../src/protocol/agent-link.js'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import {
  AgyCliError,
  agyCliCandidates,
  cleanAgyConversationIds,
  createEphemeralConversationCleaner,
  createSubprocessCliRun,
  fetchAgyModels,
  fetchAgyUsage,
  foldCliModelFamilies,
  parseAgyModels,
  parseAgyUsage,
} from '../src/runtime/agy-cli.js'
import {
  AGY_BINARY_ERROR,
  createRuntimeDirectory,
  ensureAgentBinary,
  releaseRuntimeDirectory,
  resolveAgentArgs,
} from '../src/runtime/binary.js'
import {
  buildManagedHooksJson,
  ensureManagedCustomAgent,
  MANAGED_CUSTOM_AGENT_MARKDOWN,
  MANAGED_CUSTOM_AGENT_NAME,
  MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC,
  quoteShellExecutable,
} from '../src/runtime/custom-agent.js'
import {
  buildIsolatedSettingsText,
  ensureIsolatedCliSettings,
  MANAGED_CLI_DIR_NAME,
  MAX_SOURCE_SETTINGS_BYTES,
  readCliDirOverrides,
  resolveManagedCliSettingsPaths,
  STRIPPED_SETTINGS_KEYS,
} from '../src/runtime/isolated-cli-settings.js'
import { buildSubprocessEnv, isolatedHomeEnv } from '../src/runtime/process-env.js'
import {
  ambientProxyEnv,
  buildProxyEnv,
  createLiveProxiedFetch,
  createProxiedFetch,
  matchesBypass,
  normalizeProxyUrl,
  ProxyConfigError,
  resolveHttpsProxy,
} from '../src/runtime/proxy.js'
import { createRealSubprocessRuntime, REAL_AGY_BIN, REAL_TESTS_ENABLED } from './helpers/real-env.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('runtime/proxy, process-env, binary, agy-cli', () => {
  it('normalizes proxy URLs, preserves loopback bypass, and routes via real undici ProxyAgent', async () => {
    expect(normalizeProxyUrl('127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(() => normalizeProxyUrl('ftp://127.0.0.1:21')).toThrow(ProxyConfigError)
    expect(matchesBypass('127.0.0.1', 'localhost,127.0.0.1,::1')).toBe(true)
    expect(matchesBypass('api.internal', '*.internal,localhost')).toBe(true)
    expect(matchesBypass('google.com', '*.internal,localhost')).toBe(false)
    // 裸域名后缀匹配 & IPv4 CIDR 匹配
    expect(matchesBypass('sub.example.com', 'example.com')).toBe(true)
    expect(matchesBypass('a.b.example.com', 'example.com')).toBe(true)
    expect(matchesBypass('notexample.com', 'example.com')).toBe(false)
    expect(matchesBypass('foo.127.0.0.1', '127.0.0.1')).toBe(false)
    expect(matchesBypass('10.24.0.8', '10.0.0.0/8')).toBe(true)
    expect(matchesBypass('11.0.0.1', '10.0.0.0/8')).toBe(false)
    expect(matchesBypass('192.168.1.42', '192.168.1.0/24')).toBe(true)
    expect(matchesBypass('192.168.2.42', '192.168.1.0/24')).toBe(false)
    expect(matchesBypass('172.20.1.1', '172.16.0.0/12')).toBe(true)
    expect(matchesBypass('172.32.0.1', '172.16.0.0/12')).toBe(false)
    expect(matchesBypass('1.2.3.4', '1.2.3.4/32')).toBe(true)
    expect(matchesBypass('1.2.3.5', '1.2.3.4/32')).toBe(false)
    expect(matchesBypass('example.com', '10.0.0.0/8')).toBe(false)

    // createLiveProxiedFetch 遇到非法代理协议时返回 rejected Promise 而非同步抛出
    const badLive = createLiveProxiedFetch(() => ({ url: 'socks4://127.0.0.1:1080', bypass: '' }))
    let badPromise: Promise<Response> | undefined
    expect(() => {
      badPromise = badLive('http://example.invalid/check')
    }).not.toThrow()
    await expect(badPromise!).rejects.toBeInstanceOf(ProxyConfigError)
    await badLive.close()

    const env = buildProxyEnv({ url: 'http://127.0.0.1:7890' })
    expect(env?.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env?.NO_PROXY).toContain('127.0.0.1')
    expect(ambientProxyEnv({ HTTPS_PROXY: 'http://proxy.local:8080' })?.https_proxy).toBe('http://proxy.local:8080')
    expect(resolveHttpsProxy(undefined, { HTTPS_PROXY: 'http://proxy.local:8080' })?.url).toBe(
      'http://proxy.local:8080',
    )

    // 真实本地目标 HTTP 服务器 + 真实本地 HTTP 代理服务器 + 真实 undici ProxyAgent
    const targetHits: string[] = []
    const proxyHits: string[] = []
    const targetServer = createServer((req, res) => {
      targetHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('direct-target')
    })
    const proxyServer = createServer((req, res) => {
      proxyHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('via-real-proxy')
    })

    await Promise.all([
      new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', () => r())),
      new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r())),
    ])

    const targetPort = (targetServer.address() as AddressInfo).port
    const proxyPort = (proxyServer.address() as AddressInfo).port
    const proxyUrl = `http://127.0.0.1:${proxyPort}`

    const pf = createProxiedFetch({ url: proxyUrl, bypass: 'localhost,127.0.0.1,::1' })
    const live = createLiveProxiedFetch(() => ({ url: proxyUrl, bypass: 'localhost,127.0.0.1,::1' }))
    try {
      // loopback 必须绕过代理直连目标
      const directResp = await pf(`http://127.0.0.1:${targetPort}/mcp`)
      expect(await directResp.text()).toBe('direct-target')
      expect(targetHits).toEqual(['/mcp'])
      expect(proxyHits).toHaveLength(0)

      // 非 loopback 必须走真实 undici ProxyAgent 到达本地代理服务器
      const proxiedResp = await live('http://example.invalid/check')
      expect(await proxiedResp.text()).toBe('via-real-proxy')
      expect(proxyHits).toEqual(['http://example.invalid/check'])

      // GET Request（body: null）不附带非法 duplex: 'half'，可经代理正常发送
      const getReqResp = await pf(new Request('http://example.invalid/from-request', { method: 'GET' }))
      expect(await getReqResp.text()).toBe('via-real-proxy')
      expect(proxyHits).toEqual(['http://example.invalid/check', 'http://example.invalid/from-request'])
    } finally {
      await pf.close()
      await live.close()
      await Promise.all([
        new Promise<void>((r) => targetServer.close(() => r())),
        new Promise<void>((r) => proxyServer.close(() => r())),
      ])
    }
  })

  it('builds minimal scrubbed subprocess env with isolated home and proxy precedence', () => {
    const winHome = isolatedHomeEnv('C:\\Users\\alice', 'win32')
    expect(winHome.USERPROFILE).toBe('C:\\Users\\alice')
    expect(winHome.HOMEDRIVE).toBe('C:')
    expect(winHome.HOMEPATH).toBe('\\Users\\alice')
    expect(winHome.DBUS_SESSION_BUS_ADDRESS).toBeUndefined()

    const env = buildSubprocessEnv({
      binaryDir: '/opt/agy',
      tmpDir: '/tmp/run1',
      homeDir: '/accounts/acc1',
      disableAutoUpdate: true,
      autoCompactOverride: '100%',
      proxy: { url: 'http://127.0.0.1:7890' },
      parent: { PATH: '/usr/bin', DSH_SECRET: 'must-not-leak', HTTPS_PROXY: 'http://old:8080' },
      platform: 'linux',
    })
    expect(env.DSH_SECRET).toBeUndefined()
    expect(env.GEMINI_CLI_HOME).toBeUndefined()
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe('100%')
    expect(env.ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP).toBe('true')
    expect(env.HOME).toBe('/accounts/acc1')
    expect(env.TMPDIR).toBe('/tmp/run1')
    expect(env.PATH?.startsWith('/opt/agy:')).toBe(true)
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')

    // P2 #12: Windows 下对 parent 做大小写无关查找（含 Path），规范到标准键名且不出现重复大小写键
    const winEnv = buildSubprocessEnv({
      binaryDir: 'C:\\agy\\bin',
      parent: {
        Path: 'C:\\Windows\\System32;C:\\Windows',
        SYSTEMROOT: 'D:\\Windows',
        COMSPEC: 'D:\\Windows\\System32\\cmd.exe',
        WINDIR: 'D:\\Windows',
        DSH_INTERNAL: 'drop-me',
      },
      platform: 'win32',
    })
    expect(winEnv.PATH).toBe('C:\\agy\\bin;C:\\Windows\\System32;C:\\Windows')
    expect(winEnv.Path).toBeUndefined()
    expect(winEnv.SystemRoot).toBe('D:\\Windows')
    expect(winEnv.SYSTEMROOT).toBeUndefined()
    expect(winEnv.ComSpec).toBe('D:\\Windows\\System32\\cmd.exe')
    expect(winEnv.COMSPEC).toBeUndefined()
    expect(winEnv.windir).toBe('D:\\Windows')
    expect(winEnv.WINDIR).toBeUndefined()
    expect(winEnv.DSH_INTERNAL).toBeUndefined()
    const lowerKeys = Object.keys(winEnv).map((k) => k.toLowerCase())
    expect(new Set(lowerKeys).size).toBe(lowerKeys.length)

    // P2 #12: 显式传入空白 proxy.url 时正确回退宿主环境代理
    const blankProxyFallback = buildSubprocessEnv({
      proxy: { url: '   ' },
      parent: { HTTPS_PROXY: 'http://host-proxy.local:8080' },
      platform: 'linux',
    })
    expect(blankProxyFallback.HTTPS_PROXY).toBe('http://host-proxy.local:8080')
    expect(blankProxyFallback.https_proxy).toBe('http://host-proxy.local:8080')

    // 系统账号（未传 homeDir）必须显式下发 undefined 墓碑，防止父进程 shell 中的隔离/SSH 变量泄漏
    const systemEnv = buildSubprocessEnv({
      parent: {
        PATH: '/usr/bin',
        ANTIGRAVITY_GEMINI_DIR: '/leaked/.gemini',
        ANTIGRAVITY_APP_DATA_DIR: '/leaked/.gemini/antigravity-cli',
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        SSH_CONNECTION: '1.2.3.4 1 2 3',
      },
      platform: 'linux',
    })
    expect(Object.hasOwn(systemEnv, 'ANTIGRAVITY_GEMINI_DIR')).toBe(true)
    expect(systemEnv.ANTIGRAVITY_GEMINI_DIR).toBeUndefined()
    expect(Object.hasOwn(systemEnv, 'ANTIGRAVITY_APP_DATA_DIR')).toBe(true)
    expect(systemEnv.ANTIGRAVITY_APP_DATA_DIR).toBeUndefined()
    expect(Object.hasOwn(systemEnv, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE')).toBe(true)
    expect(systemEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
    expect(Object.hasOwn(systemEnv, 'SSH_CONNECTION')).toBe(true)
    expect(systemEnv.SSH_CONNECTION).toBeUndefined()

    // 系统账号显式开启 forceFileTokenStorage 与 extraEnv（含字符串与 undefined 墓碑）
    const extraEnvRes = buildSubprocessEnv({
      forceFileTokenStorage: true,
      extraEnv: { CUSTOM_KEY: 'custom-val', TEMP: undefined },
      parent: { PATH: '/usr/bin', TEMP: '/tmp' },
      platform: 'linux',
    })
    expect(extraEnvRes.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(Object.keys(extraEnvRes).some((key) => key.startsWith('ANTIGRAVITY_OTEL_'))).toBe(false)
    expect(extraEnvRes.CUSTOM_KEY).toBe('custom-val')
    expect(Object.hasOwn(extraEnvRes, 'TEMP')).toBe(true)
    expect(extraEnvRes.TEMP).toBeUndefined()
  })

  it('P2 #8: quoteShellExecutable and buildManagedHooksJson quote POSIX special chars and Windows UNC paths safely', () => {
    // POSIX：单引号包裹并转义内部单引号，彻底阻断 $ / 反引号 / 反斜杠 / 空格展开
    const posixExec = "/opt/my $HOME/a'b `id`\\c/node"
    expect(quoteShellExecutable(posixExec, 'linux')).toBe("'/opt/my $HOME/a'\\''b `id`\\c/node'")
    expect(quoteShellExecutable(posixExec, 'darwin')).toBe("'/opt/my $HOME/a'\\''b `id`\\c/node'")
    const posixHooks = JSON.parse(buildManagedHooksJson(posixExec, 'linux')) as {
      'dsh-read-gate': { PreToolUse: Array<{ hooks: Array<{ command: string; timeout: number }> }> }
    }
    expect(posixHooks['dsh-read-gate'].PreToolUse[0]!.hooks[0]!.command).toBe(
      "'/opt/my $HOME/a'\\''b `id`\\c/node' ./hooks/force-ask.mjs",
    )
    expect(posixHooks['dsh-read-gate'].PreToolUse[0]!.hooks[0]!.timeout).toBe(MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC)
    expect(MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC).toBe(15)
    expect(posixHooks['dsh-read-gate'].PreToolUse[1]!.hooks[0]!.command).toBe(
      "'/opt/my $HOME/a'\\''b `id`\\c/node' ./hooks/deny-native.mjs",
    )
    expect(posixHooks['dsh-read-gate'].PreToolUse[1]!.hooks[0]!.timeout).toBe(MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC)

    // Windows：双引号包裹，不把普通 \ 或 UNC \\server\share\node.exe 翻倍，仅转义引号前/尾部反斜杠并去除控制字符
    expect(quoteShellExecutable('C:\\Program Files\\nodejs\\node.exe', 'win32')).toBe(
      '"C:\\Program Files\\nodejs\\node.exe"',
    )
    expect(quoteShellExecutable('\\\\server\\share\\nodejs\\node.exe', 'win32')).toBe(
      '"\\\\server\\share\\nodejs\\node.exe"',
    )
    expect(quoteShellExecutable('C:\\dir\\a"b\\node.exe\r\n', 'win32')).toBe('"C:\\dir\\a\\"b\\node.exe"')
    expect(quoteShellExecutable('C:\\dir\\trailing\\', 'win32')).toBe('"C:\\dir\\trailing\\\\"')
    const winHooks = JSON.parse(buildManagedHooksJson('\\\\server\\share\\node.exe', 'win32')) as {
      'dsh-read-gate': { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
    }
    expect(winHooks['dsh-read-gate'].PreToolUse[0]!.hooks[0]!.command).toBe(
      '"\\\\server\\share\\node.exe" ./hooks/force-ask.mjs',
    )
  })

  it('locates official agy CLI from config.agyCliPath, AGY_CLI_BIN, PATH, and default install dirs without downloading', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-bin-'))
    tempDirs.push(dir)
    const isWin = process.platform === 'win32'
    const hostPlatform = process.platform
    const binName = isWin ? 'agy.exe' : 'agy'

    // PATH / 默认目录均无 agy 时明确报错
    await expect(ensureAgentBinary({ platform: hostPlatform, env: {}, home: dir })).rejects.toMatchObject({
      code: AGY_BINARY_ERROR.BINARY_MISSING,
    })

    // 同名目录或无执行权限文件不得误判为有效 agy 二进制
    const localBinDir = isWin ? join(dir, 'AppData', 'Local', 'agy', 'bin') : join(dir, '.local', 'bin')
    mkdirSync(localBinDir, { recursive: true })
    const localAgy = join(localBinDir, binName)
    mkdirSync(localAgy)
    await expect(ensureAgentBinary({ platform: hostPlatform, env: {}, home: dir })).rejects.toMatchObject({
      code: AGY_BINARY_ERROR.BINARY_MISSING,
    })
    rmSync(localAgy, { recursive: true, force: true })

    if (!isWin) {
      writeFileSync(localAgy, '#!/bin/sh\n', { mode: 0o644 })
      await expect(ensureAgentBinary({ platform: hostPlatform, env: {}, home: dir })).rejects.toMatchObject({
        code: AGY_BINARY_ERROR.BINARY_MISSING,
      })
      rmSync(localAgy, { force: true })
    }

    // 默认安装目录存在且可执行时自动发现
    writeFileSync(localAgy, '#!/bin/sh\n', { mode: 0o755 })
    const fromDefaultCli = await ensureAgentBinary({
      platform: hostPlatform,
      env: {},
      home: dir,
    })
    expect(fromDefaultCli).toEqual({ executablePath: localAgy, source: 'cli' })

    // PATH 中的 agy 优先于默认安装目录
    const pathBinDir = join(dir, 'path-bin')
    mkdirSync(pathBinDir, { recursive: true })
    const pathAgy = join(pathBinDir, binName)
    writeFileSync(pathAgy, '#!/bin/sh\n', { mode: 0o755 })
    const fromPathCli = await ensureAgentBinary({
      platform: hostPlatform,
      env: { PATH: pathBinDir },
      home: dir,
    })
    expect(fromPathCli).toEqual({ executablePath: pathAgy, source: 'cli' })

    // AGY_CLI_BIN 优先于 PATH
    const envAgy = join(dir, 'env-dir', binName)
    mkdirSync(join(dir, 'env-dir'), { recursive: true })
    writeFileSync(envAgy, '#!/bin/sh\n', { mode: 0o755 })
    const fromEnvCli = await ensureAgentBinary({
      platform: hostPlatform,
      env: { AGY_CLI_BIN: envAgy, PATH: pathBinDir },
      home: dir,
    })
    expect(fromEnvCli).toEqual({ executablePath: envAgy, source: 'cli' })

    // 显式 cliPath（对应 config.agyCliPath）优先于 AGY_CLI_BIN / PATH
    const customAgy = join(dir, 'custom-dir', binName)
    mkdirSync(join(dir, 'custom-dir'), { recursive: true })
    writeFileSync(customAgy, '#!/bin/sh\n', { mode: 0o755 })
    const fromCliPath = await ensureAgentBinary({
      cliPath: customAgy,
      platform: hostPlatform,
      env: { AGY_CLI_BIN: envAgy, PATH: pathBinDir },
      home: dir,
    })
    expect(fromCliPath).toEqual({ executablePath: customAgy, source: 'config' })

    // createRuntimeDirectory 使用 mkdtemp 创建隔离运行目录，releaseRuntimeDirectory 清理
    const rtDir = await createRuntimeDirectory(dir)
    expect(rtDir.root.startsWith(join(dir, 'agy-acp-run-'))).toBe(true)
    expect(existsSync(rtDir.tmpDir)).toBe(true)
    await releaseRuntimeDirectory(rtDir)
    expect(existsSync(rtDir.root)).toBe(false)

    // 显式 cliPath 不存在时报错而非静默回退
    await expect(
      ensureAgentBinary({ cliPath: join(dir, 'missing-agy'), env: { PATH: pathBinDir }, home: dir }),
    ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.BINARY_MISSING })

    // 统一 agy CLI 启动参数自动补 acp、关闭遥测与默认定制，且尊重用户显式覆盖
    expect(resolveAgentArgs()).toEqual(['acp', '--disable-telemetry', '--include-default-customizations=false'])
    expect(resolveAgentArgs(['--disable-telemetry'])).toEqual([
      'acp',
      '--disable-telemetry',
      '--include-default-customizations=false',
    ])
    expect(resolveAgentArgs(['acp', '--disable-telemetry'])).toEqual([
      'acp',
      '--disable-telemetry',
      '--include-default-customizations=false',
    ])
    expect(resolveAgentArgs(['--include-default-customizations=true'])).toEqual([
      'acp',
      '--include-default-customizations=true',
      '--disable-telemetry',
    ])

    // 托管 CustomAgent：幂等写入缓存目录（含 read_file force_ask 与残余内置工具 deny hook），未显式传 --agent 时自动注入 --add-dir / --agent，显式传入时完全尊重用户覆盖
    const managed = await ensureManagedCustomAgent(dir)
    expect(managed.agentName).toBe(MANAGED_CUSTOM_AGENT_NAME)
    expect(readFileSync(managed.agentFile, 'utf8')).toBe(MANAGED_CUSTOM_AGENT_MARKDOWN)
    expect(MANAGED_CUSTOM_AGENT_MARKDOWN).toContain('excludeDefaultComponents: true')
    expect(MANAGED_CUSTOM_AGENT_MARKDOWN).toContain('inheritCustomizations: false')
    expect(MANAGED_CUSTOM_AGENT_MARKDOWN).toContain('inheritMcp: false')
    expect(MANAGED_CUSTOM_AGENT_MARKDOWN).toContain('description: Minimal DeepSeek Harness bridge agent')
    expect(MANAGED_CUSTOM_AGENT_MARKDOWN.endsWith('tools:\n  - read_file\nhooks:\n  - ../../hooks.json\n---\n')).toBe(
      true,
    )
    expect(JSON.parse(readFileSync(managed.hooksFile, 'utf8'))).toMatchObject({
      'dsh-read-gate': {
        PreToolUse: [
          { matcher: 'read_file|view_file|generate_image' },
          { matcher: 'manage_task|list_resources|read_resource' },
        ],
      },
    })
    expect(readFileSync(managed.hookScriptFile, 'utf8')).toContain('force_ask')
    expect(readFileSync(managed.denyHookScriptFile, 'utf8')).toContain('"decision":"deny"')
    const managedAgain = await ensureManagedCustomAgent(dir)
    expect(managedAgain).toEqual(managed)

    // Issue #25：开启 enableNativeImageGeneration 时在 agent.md 中按需暴露 generate_image，关闭时重新剔除
    const genImgCache = join(dir, 'genimg-cache')
    const managedGenImg = await ensureManagedCustomAgent(genImgCache, undefined, undefined, {
      enableNativeImageGeneration: true,
    })
    expect(
      readFileSync(managedGenImg.agentFile, 'utf8').endsWith(
        'tools:\n  - read_file\n  - generate_image\nhooks:\n  - ../../hooks.json\n---\n',
      ),
    ).toBe(true)
    const managedGenImgOff = await ensureManagedCustomAgent(genImgCache, undefined, undefined, {
      enableNativeImageGeneration: false,
    })
    expect(readFileSync(managedGenImgOff.agentFile, 'utf8')).toBe(MANAGED_CUSTOM_AGENT_MARKDOWN)

    // ensureManagedCustomAgent 透传 platform 至 buildManagedHooksJson
    const winCache = join(dir, 'win-cache')
    const winManaged = await ensureManagedCustomAgent(winCache, 'C:\\Program Files\\nodejs\\node.exe', 'win32')
    const winManagedHooks = JSON.parse(readFileSync(winManaged.hooksFile, 'utf8')) as {
      'dsh-read-gate': { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }
    }
    expect(winManagedHooks['dsh-read-gate'].PreToolUse[0]!.hooks[0]!.command).toBe(
      '"C:\\Program Files\\nodejs\\node.exe" ./hooks/force-ask.mjs',
    )

    expect(resolveAgentArgs([], { managedAgent: managed })).toEqual([
      'acp',
      '--disable-telemetry',
      '--include-default-customizations=false',
      '--add-dir',
      managed.rootDir,
      '--agent',
      MANAGED_CUSTOM_AGENT_NAME,
    ])
    expect(resolveAgentArgs(['--agent', 'custom-user'], { managedAgent: managed })).toEqual([
      'acp',
      '--agent',
      'custom-user',
      '--disable-telemetry',
      '--include-default-customizations=false',
    ])
    expect(resolveAgentArgs(['--agent=default'], { managedAgent: managed })).toEqual([
      'acp',
      '--agent=default',
      '--disable-telemetry',
      '--include-default-customizations=false',
    ])

    // CLI 设置隔离：下发 --cli_dir_name，且尊重用户显式覆盖
    expect(resolveAgentArgs([], { isolatedCliDir: { dirName: MANAGED_CLI_DIR_NAME } })).toEqual([
      'acp',
      '--disable-telemetry',
      '--include-default-customizations=false',
      '--cli_dir_name',
      MANAGED_CLI_DIR_NAME,
    ])
    expect(resolveAgentArgs(['--cli_dir_name=custom'], { isolatedCliDir: { dirName: MANAGED_CLI_DIR_NAME } })).toEqual([
      'acp',
      '--cli_dir_name=custom',
      '--disable-telemetry',
      '--include-default-customizations=false',
    ])
    expect(resolveAgentArgs([], { managedAgent: managed, isolatedCliDir: { dirName: MANAGED_CLI_DIR_NAME } })).toEqual([
      'acp',
      '--disable-telemetry',
      '--include-default-customizations=false',
      '--add-dir',
      managed.rootDir,
      '--agent',
      MANAGED_CUSTOM_AGENT_NAME,
      '--cli_dir_name',
      MANAGED_CLI_DIR_NAME,
    ])
  })

  it('isolates CLI settings by stripping permissions/toolPermission while preserving every other field', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-iso-settings-'))
    tempDirs.push(dir)
    const appData = join(dir, '.gemini', 'antigravity-cli')
    mkdirSync(appData, { recursive: true })

    // 1. 纯函数：剔除 permissions / toolPermission，保留其余字段；源不可解析时 fail-closed 落空对象
    const stripped = buildIsolatedSettingsText(
      JSON.stringify({
        trustedWorkspaces: ['/work'],
        customModels: [{ id: 'm1' }],
        auth: { type: 'oauth-personal' },
        toolPermission: 'always-proceed',
        permissions: { allow: ['mcp(dsh-tools/read)'], deny: ['command(rm)'], ask: ['read_file(/)'] },
      }),
    )
    expect(stripped.sourceReadable).toBe(true)
    expect([...stripped.strippedKeys].sort()).toEqual([...STRIPPED_SETTINGS_KEYS].sort())
    expect(JSON.parse(stripped.text)).toEqual({
      trustedWorkspaces: ['/work'],
      customModels: [{ id: 'm1' }],
      auth: { type: 'oauth-personal' },
    })
    expect(stripped.text).not.toContain('always-proceed')
    expect(stripped.text).not.toContain('dsh-tools')

    for (const bad of [undefined, '', 'not json', '[1,2]', '"str"', 'null']) {
      const built = buildIsolatedSettingsText(bad)
      expect(built.sourceReadable).toBe(false)
      expect(built.strippedKeys).toEqual([])
      expect(JSON.parse(built.text)).toEqual({})
    }
    // BOM 源仍可解析（agy 1.5.30 已容忍 BOM，这里主动剥离）
    const withBom = buildIsolatedSettingsText(`\uFEFF${JSON.stringify({ toolPermission: 'strict', keep: 1 })}`)
    expect(withBom.sourceReadable).toBe(true)
    expect(JSON.parse(withBom.text)).toEqual({ keep: 1 })

    // 2. 路径解析：默认落 <geminiDir>/<appDataDir>/<cliDirName>/settings.json，源始终只读
    const paths = resolveManagedCliSettingsPaths({ accountHome: dir })
    expect(paths.sourcePath).toBe(join(appData, 'settings.json'))
    expect(paths.targetPath).toBe(join(appData, MANAGED_CLI_DIR_NAME, 'settings.json'))
    expect(
      resolveManagedCliSettingsPaths({
        accountHome: dir,
        geminiDir: '/g',
        appDataDir: 'custom-app',
        cliDirName: 'custom-cli',
      }),
    ).toEqual({
      sourcePath: join('/g', 'custom-app', 'settings.json'),
      targetPath: join('/g', 'custom-app', 'custom-cli', 'settings.json'),
      cliDirName: 'custom-cli',
    })

    // 2b. cliDirName / appDataDir 拒绝 .. 与路径分隔符
    expect(() => resolveManagedCliSettingsPaths({ accountHome: dir, cliDirName: '../escape' })).toThrow()
    expect(() => resolveManagedCliSettingsPaths({ accountHome: dir, cliDirName: 'a/b' })).toThrow()
    expect(() => resolveManagedCliSettingsPaths({ accountHome: dir, cliDirName: 'a\\b' })).toThrow()
    expect(() => resolveManagedCliSettingsPaths({ accountHome: dir, appDataDir: '..' })).toThrow()
    expect(() => resolveManagedCliSettingsPaths({ accountHome: dir, appDataDir: 'sub/dir' })).toThrow()

    // 3. 端到端：源文件带权限旁路规则 → 隔离副本已剔除；用户原文件字节不变；重复调用幂等
    const sourceText = `${JSON.stringify(
      {
        trustedWorkspaces: ['/work'],
        toolPermission: 'always-proceed',
        permissions: { allow: ['mcp(dsh-tools/read)'] },
      },
      null,
      2,
    )}\n`
    writeFileSync(paths.sourcePath, sourceText, 'utf8')

    const first = await ensureIsolatedCliSettings({ accountHome: dir })
    expect(first.changed).toBe(true)
    expect(first.sourceReadable).toBe(true)
    expect([...first.strippedKeys].sort()).toEqual([...STRIPPED_SETTINGS_KEYS].sort())
    expect(readFileSync(paths.sourcePath, 'utf8')).toBe(sourceText)
    const isolated = JSON.parse(readFileSync(paths.targetPath, 'utf8'))
    expect(isolated).toEqual({ trustedWorkspaces: ['/work'] })
    expect(isolated.permissions).toBeUndefined()
    expect(isolated.toolPermission).toBeUndefined()
    if (process.platform !== 'win32') {
      expect(statSync(paths.targetPath).mode & 0o777).toBe(0o600)
    }
    expect(readdirSync(join(appData, MANAGED_CLI_DIR_NAME)).some((n) => n.endsWith('.tmp'))).toBe(false)

    const second = await ensureIsolatedCliSettings({ accountHome: dir })
    expect(second.changed).toBe(false)

    // 4. 源缺失时仍落一份空隔离设置（避免 agy 回落到用户目录）
    rmSync(paths.sourcePath)
    const third = await ensureIsolatedCliSettings({ accountHome: dir })
    expect(third.sourceReadable).toBe(false)
    expect(third.changed).toBe(true)
    expect(JSON.parse(readFileSync(paths.targetPath, 'utf8'))).toEqual({})

    // 4b. 超出 MAX_SOURCE_SETTINGS_BYTES 的源文件经 stat() 直接 fail-closed 落空对象
    writeFileSync(paths.sourcePath, JSON.stringify({ pad: 'a'.repeat(MAX_SOURCE_SETTINGS_BYTES + 128) }), 'utf8')
    const oversized = await ensureIsolatedCliSettings({ accountHome: dir })
    expect(oversized.sourceReadable).toBe(false)
    expect(JSON.parse(readFileSync(paths.targetPath, 'utf8'))).toEqual({})

    // 5. extraArgs 覆盖解析：两种写法均支持，后出现者胜，遇 `--` 停止且跳过已消费参数值
    expect(readCliDirOverrides(undefined)).toEqual({})
    expect(readCliDirOverrides(['acp'])).toEqual({})
    expect(readCliDirOverrides(['--gemini-dir', '/a/.gemini', '--app-data-dir', 'antigravity-cli'])).toEqual({
      geminiDir: '/a/.gemini',
      appDataDir: 'antigravity-cli',
    })
    expect(readCliDirOverrides(['--gemini_dir=/b/.gemini', '--app_data_dir=other'])).toEqual({
      geminiDir: '/b/.gemini',
      appDataDir: 'other',
    })
    expect(readCliDirOverrides(['--gemini-dir', '/a', '--gemini-dir', '/b'])).toEqual({ geminiDir: '/b' })
    // 缺值（下一个参数是 flag）不误采纳
    expect(readCliDirOverrides(['--gemini-dir', '--app-data-dir', 'x'])).toEqual({ appDataDir: 'x' })
    // 遇到 `--` 立即停止解析
    expect(
      readCliDirOverrides(['--gemini-dir', '/before', '--', '--gemini-dir', '/after', '--app-data-dir=after']),
    ).toEqual({
      geminiDir: '/before',
    })
  })

  it('parses agy CLI models with per-family tiers and usage cleanly', () => {
    expect(agyCliCandidates({ PATH: '/usr/local/bin' }, '/home/u', undefined, 'linux')[0]).toBe('/usr/local/bin/agy')

    const rawModels = parseAgyModels(
      [
        'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
        'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
        'claude-opus-5-5-max\tClaude Opus 5.5 (Max)',
        'gpt-oss-120b\tGPT OSS',
        'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
        'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
        'gemini-pro-orchestrator\tOrchestrator (Carbon)',
      ].join('\n'),
    )
    expect(foldCliModelFamilies(rawModels)).toEqual([
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', tiers: ['low', 'high', 'max'] },
      { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['high', 'xhigh'] },
      { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', tiers: [] },
    ])

    expect(() => parseAgyUsage({ status: 'SUCCESS', command: { name: 'usage' } })).toThrow()
    expect(parseAgyUsage({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }).groups).toEqual([])
    const usage = parseAgyUsage({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          plan_name: 'Google AI Pro',
          description: 'Within each group, models share a weekly limit and a 5-hour limit.',
          groups: [
            {
              id: 'grp_gemini',
              name: 'Gemini Models',
              models: ['gemini-4-neon'],
              buckets: [
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.75,
                  disabled: false,
                },
                {
                  id: 'gemini-weekly',
                  window: 'weekly',
                  name: 'Counted Bucket',
                  remaining_amount: 12,
                  disabled: false,
                },
                { window: 'daily', name: 'Zero Counted', remaining_amount: 0, disabled: false },
                { window: 'missing', name: 'Missing Bucket', remaining_amount: -5, disabled: false },
              ],
            },
          ],
        },
      },
    })
    expect(usage.plan).toBe('Google AI Pro')
    expect(usage.description).toBe('Within each group, models share a weekly limit and a 5-hour limit.')
    expect(usage.groups[0]?.id).toBe('grp_gemini')
    expect(usage.groups[0]?.models).toEqual(['gemini-4-neon'])
    expect(usage.groups[0]?.buckets[0]?.id).toBe('gemini-5h')
    expect(usage.groups[0]?.buckets[0]?.remainingPct).toBe(75)
    expect(usage.groups[0]?.buckets[0]?.remainingAmount).toBeUndefined()
    expect(usage.groups[0]?.buckets[1]?.id).toBe('gemini-weekly')
    expect(usage.groups[0]?.buckets[1]?.remainingFraction).toBeUndefined()
    expect(usage.groups[0]?.buckets[1]?.remainingPct).toBeUndefined()
    expect(usage.groups[0]?.buckets[1]?.remainingAmount).toBe(12)
    expect(usage.groups[0]?.buckets[2]?.remainingAmount).toBe(0)
    expect(usage.groups[0]?.buckets[3]?.remainingFraction).toBeUndefined()
    expect(usage.groups[0]?.buckets[3]?.remainingAmount).toBeUndefined()
  })

  it('createSubprocessCliRun decodes multi-byte stderr linearly, forwards AbortSignal, and throws structured auth-required AgyCliError', async () => {
    // 1. 跨分片多字节 UTF-8 stderr 线性解码无乱码
    const utf8Subprocess = {
      spawn() {
        const stderr = new PassThrough()
        const utf8Bytes = Buffer.from('诊断信息：中文分片无损解码', 'utf8')
        const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          setTimeout(() => {
            // 故意按 1 字节切分多字节 UTF-8 字符验证 StringDecoder 正确拼接
            stderr.write(utf8Bytes.subarray(0, 4))
            stderr.write(utf8Bytes.subarray(4, 7))
            stderr.write(utf8Bytes.subarray(7))
            stderr.end()
            resolve({ exitCode: 0, signal: null })
          }, 5)
        })
        return {
          stdin: null,
          stdout: null,
          stderr,
          collected: {
            stdout: { readFrom: () => ({ text: 'ok-out', nextOffset: 6, truncated: false }) },
          },
          done,
          terminate: () => undefined,
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      },
    } as unknown as SubprocessRuntime
    const utf8Run = createSubprocessCliRun(utf8Subprocess)
    const utf8Res = await utf8Run({ argv: ['/usr/bin/agy', 'models'] })
    expect(utf8Res.stderr).toBe('诊断信息：中文分片无损解码')

    // 2. 命中认证失效输出时抛出结构化 AgyCliError('auth-required')，fetchAgyUsage 准确识别为 token-missing
    const authSubprocess = {
      spawn(opts: Parameters<SubprocessRuntime['spawn']>[0]) {
        const stderr = new PassThrough()
        const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve({ exitCode: null, signal: 'SIGTERM' }), { once: true })
          setTimeout(() => {
            stderr.write('Authentication required. Please visit the URL to log in.')
          }, 5)
        })
        return {
          stdin: null,
          stdout: null,
          stderr,
          collected: {},
          done,
          terminate: () => undefined,
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      },
    } as unknown as SubprocessRuntime
    const authRun = createSubprocessCliRun(authSubprocess)
    await expect(authRun({ argv: ['/usr/bin/agy', 'usage', '--json'] })).rejects.toSatisfy(
      (err: unknown) => err instanceof AgyCliError && err.code === 'auth-required',
    )
    const usageErr = await fetchAgyUsage(authRun, '/usr/bin/agy')
    expect(usageErr.status).toBe('error')
    expect(usageErr.error?.code).toBe('token-missing')

    // 3. 调用方 AbortSignal 可中止正在运行的子进程
    let observedSignal: AbortSignal | undefined
    const abortSubprocess = {
      spawn(opts: Parameters<SubprocessRuntime['spawn']>[0]) {
        observedSignal = opts.signal
        return {
          stdin: null,
          stdout: null,
          stderr: new PassThrough(),
          collected: {},
          done: new Promise((_resolve, reject) => {
            opts.signal?.addEventListener('abort', () => reject(new Error('killed-by-caller')), { once: true })
          }),
          terminate: () => undefined,
          waitForExit: async () => true,
        } as unknown as SubprocessHandle
      },
    } as unknown as SubprocessRuntime
    const ac = new AbortController()
    const abortRun = createSubprocessCliRun(abortSubprocess)
    const pending = abortRun({ argv: ['/usr/bin/agy', 'models'], signal: ac.signal })
    ac.abort(new Error('stop-now'))
    await expect(pending).rejects.toThrow('killed-by-caller')
    expect(observedSignal?.aborted).toBe(true)
  })

  it('cleanAgyConversationIds chunks >50 IDs and cleaner.dispose() aborts in-flight subprocess cleanly', async () => {
    // 1. 120 个会话 ID 按 <=50 分块（50 + 50 + 20）
    const idBatches: string[][] = []
    const ids = Array.from({ length: 120 }, (_, idx) => `ephem-${String(idx).padStart(4, '0')}`)
    const ok = await cleanAgyConversationIds(
      async ({ argv }) => {
        idBatches.push(argv.slice(4))
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      '/usr/bin/agy',
      ids,
    )
    expect(ok).toBe(true)
    expect(idBatches.map((b) => b.length)).toEqual([50, 50, 20])

    // 2. dispose() 立即中止正在执行中的子进程 signal，且不再启动后续分块
    let inflightSignal: AbortSignal | undefined
    let started!: () => void
    const startedPromise = new Promise<void>((r) => {
      started = r
    })
    let runCount = 0
    const cleaner = createEphemeralConversationCleaner({
      resolveCliPath: () => '/usr/bin/agy',
      debounceMs: 5,
      chunkSize: 2,
      run: async ({ signal }) => {
        runCount += 1
        inflightSignal = signal
        started()
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve()
            return
          }
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { exitCode: null, stdout: '', stderr: '' }
      },
    })
    cleaner.enqueue('ephem-a001', '/tmp/home')
    cleaner.enqueue('ephem-a002', '/tmp/home')
    cleaner.enqueue('ephem-a003', '/tmp/home')
    await startedPromise
    expect(inflightSignal?.aborted).toBe(false)
    cleaner.dispose()
    expect(inflightSignal?.aborted).toBe(true)
    await new Promise((r) => setTimeout(r, 25))
    expect(runCount).toBe(1)
  })

  it('createEphemeralConversationCleaner batches per-homeDir ids, serializes runs, and cancels timers on dispose', async () => {
    const calls: Array<{ argv: readonly string[]; homeDir?: string }> = []
    let activeRuns = 0
    let maxConcurrent = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    let firstEntered!: () => void
    const firstEnteredPromise = new Promise<void>((r) => {
      firstEntered = r
    })

    const cleaner = createEphemeralConversationCleaner({
      resolveCliPath: () => '/usr/local/bin/agy',
      debounceMs: 15,
      run: async ({ argv, homeDir }) => {
        calls.push({ argv, homeDir })
        activeRuns += 1
        maxConcurrent = Math.max(maxConcurrent, activeRuns)
        try {
          if (calls.length === 1) {
            firstEntered()
            await firstGate
          }
          return { exitCode: 0, stdout: '', stderr: '' }
        } finally {
          activeRuns -= 1
        }
      },
    })

    // 1. 同 homeDir 的多条一次性会话应合并为一次 clean --yes id1 id2 id3
    cleaner.enqueue('ephem-0001', '/tmp/acc-a')
    cleaner.enqueue('ephem-0002', '/tmp/acc-a')
    cleaner.enqueue('ephem-0001', '/tmp/acc-a') // 去重
    cleaner.enqueue('ephem-0003', '/tmp/acc-a')

    await firstEnteredPromise
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual({
      argv: ['/usr/local/bin/agy', 'conversations', 'clean', '--yes', 'ephem-0001', 'ephem-0002', 'ephem-0003'],
      homeDir: '/tmp/acc-a',
    })

    // 2. 第一批在途时又入队新会话：必须等第一批结束再串行执行第二批，绝不并发拉起第二个进程
    cleaner.enqueue('ephem-0004', '/tmp/acc-a')
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).toHaveLength(1)
    releaseFirst()
    await cleaner.flush()
    expect(maxConcurrent).toBe(1)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.argv).toEqual(['/usr/local/bin/agy', 'conversations', 'clean', '--yes', 'ephem-0004'])

    // 3. dispose() 后取消尚未触发的定时器，不再启动新进程
    cleaner.enqueue('ephem-0005', '/tmp/acc-b')
    cleaner.dispose()
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).toHaveLength(2)
  })

  it('ensureManagedCustomAgent writes atomically without leftover .tmp files and AcpRuntimeManager fails closed when cacheDir is unwritable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-managed-atomic-'))
    tempDirs.push(dir)

    // 1. 并发冷启 ensureManagedCustomAgent：所有落盘文件完整、权限 0600 且无任何残留 .tmp 文件
    const profiles = await Promise.all([
      ensureManagedCustomAgent(dir),
      ensureManagedCustomAgent(dir),
      ensureManagedCustomAgent(dir),
    ])
    const profile = profiles[0]!
    expect(readFileSync(profile.agentFile, 'utf8')).toBe(MANAGED_CUSTOM_AGENT_MARKDOWN)
    expect(() => JSON.parse(readFileSync(profile.hooksFile, 'utf8'))).not.toThrow()
    if (process.platform !== 'win32') {
      for (const file of [profile.agentFile, profile.hooksFile, profile.hookScriptFile, profile.denyHookScriptFile]) {
        expect(statSync(file).mode & 0o777).toBe(0o600)
      }
    }
    const checkNoTmp = (targetDir: string): void => {
      for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
        expect(entry.name.endsWith('.tmp')).toBe(false)
        if (entry.isDirectory()) checkNoTmp(join(targetDir, entry.name))
      }
    }
    checkNoTmp(profile.rootDir)

    // 2. 缓存目录不可写（同名普通文件阻塞目录创建，对 root 与普通用户均必然失败）：
    //    AcpRuntimeManager 必须 fail-closed 拒绝启动，绝不回退默认 Agent 也绝不 spawn 子进程
    const fakeBin = join(dir, 'agy')
    writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })
    const unwritableCache = join(dir, 'cache-is-a-file')
    writeFileSync(unwritableCache, 'blocker')

    let spawnCount = 0
    const subprocess = {
      spawn() {
        spawnCount += 1
        throw new Error('should not spawn when managed custom agent fails')
      },
    } as unknown as SubprocessRuntime

    const tokenDir = join(dir, '.gemini', 'antigravity-cli')
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(join(tokenDir, 'antigravity-oauth-token'), 'test-token\n')
    const manager = new AcpRuntimeManager({
      subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => ({ id: 'acc-1', alias: 'Main', revision: 1, home: dir, dir }),
      cacheDir: unwritableCache,
      checkLowIntegrity: async () => false,
    })
    try {
      await expect(manager.getLink({})).rejects.toMatchObject({
        code: AGY_LINK_ERROR.LAUNCH_FAILED,
        message: expect.stringContaining('Не удалось подготовить управляемый агент ACP'),
      })
      expect(spawnCount).toBe(0)
    } finally {
      await manager.dispose()
    }
  })

  it('AcpRuntimeManager avoids killing freshly published link on microtask-slot waiter abort, and aborts/cleans up when sole waiter aborts before init', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-rt-race-'))
    tempDirs.push(dir)
    const fakeBin = join(dir, 'agy')
    writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })

    interface FakeProc {
      readonly passedSignal: AbortSignal | undefined
      terminated: boolean
      readonly initRequested: Promise<{ id: unknown; protocolVersion: unknown }>
      replyInitialize: () => void
    }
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
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        let terminated = false
        let resolveDone!: (outcome: { exitCode: number | null; signal: NodeJS.Signals | null }) => void
        const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((r) => {
          resolveDone = r
        })
        let resolveInitReq!: (req: { id: unknown; protocolVersion: unknown }) => void
        const initRequested = new Promise<{ id: unknown; protocolVersion: unknown }>((r) => {
          resolveInitReq = r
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

        const terminate = (): void => {
          if (terminated) return
          terminated = true
          proc.terminated = true
          stdin.end()
          stdout.end()
          resolveDone({ exitCode: 0, signal: 'SIGTERM' })
        }

        const proc: FakeProc = {
          passedSignal: options.signal,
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
        }
        const idx = procs.length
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
            if (terminated) return true
            await done
            return true
          },
        } as unknown as SubprocessHandle
      },
    } as unknown as SubprocessRuntime

    // 场景 1：initialize 刚成功并进入 promise.then 发布 #current 的同微任务槽内，原等待方 abort
    //        -> 不得反向击杀已上线共享进程，后续 getLink 必须直接复用该健康链路
    const acLate = new AbortController()
    let resolveAccountCalls = 0
    const raceTokenDir = join(dir, '.gemini', 'antigravity-cli')
    mkdirSync(raceTokenDir, { recursive: true })
    writeFileSync(join(raceTokenDir, 'antigravity-oauth-token'), 'test-token\n')
    const manager1 = new AcpRuntimeManager({
      subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => {
        resolveAccountCalls += 1
        // 第 2 次调用恰好发生在 promise.then 发布 this.#current 的微任务槽内
        if (resolveAccountCalls === 2) {
          acLate.abort(new Error('waiter aborted at exact publish microtask'))
        }
        return { id: 'acc-race', alias: 'Race', revision: 1, home: dir, dir }
      },
      disableManagedAgent: true,
      checkLowIntegrity: async () => false,
    })

    try {
      const p1 = manager1.getLink({}, acLate.signal)
      const proc0 = await waitForSpawn(0)
      await proc0.initRequested
      expect(proc0.passedSignal).toBeUndefined()
      proc0.replyInitialize()

      await expect(p1).rejects.toThrow(/取消/)
      // 等待所有微任务/finally 收尾，确认刚上线的共享进程完全未被击杀
      await new Promise((r) => setTimeout(r, 20))
      expect(procs).toHaveLength(1)
      expect(proc0.terminated).toBe(false)

      const reusedLink = await manager1.getLink({})
      expect(reusedLink.closed).toBe(false)
      expect(procs).toHaveLength(1)
    } finally {
      await manager1.dispose()
    }
    expect(procs[0]!.terminated).toBe(true)

    // 场景 2：启动尚未完成时唯一等待方 abort -> 正确中止并回收，绝不写入 #current，后续 getLink 拉起全新进程
    const acEarly = new AbortController()
    const manager2 = new AcpRuntimeManager({
      subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => ({ id: 'acc-early', alias: 'Early', revision: 1, home: dir, dir }),
      disableManagedAgent: true,
      checkLowIntegrity: async () => false,
    })

    try {
      const pEarly = manager2.getLink({}, acEarly.signal)
      const proc1 = await waitForSpawn(1)
      await proc1.initRequested
      expect(proc1.passedSignal).toBeUndefined()
      acEarly.abort(new Error('sole waiter cancelled during initialize'))

      await expect(pEarly).rejects.toThrow(/取消/)
      await new Promise((r) => setTimeout(r, 20))
      expect(proc1.terminated).toBe(true)

      // 下一次 getLink 必须启动全新进程，绝不复用已中止的旧进程
      const pFresh = manager2.getLink({})
      const proc2 = await waitForSpawn(2)
      await proc2.initRequested
      proc2.replyInitialize()
      const freshLink = await pFresh
      expect(freshLink.closed).toBe(false)
      expect(procs).toHaveLength(3)
      expect(proc2.terminated).toBe(false)
    } finally {
      await manager2.dispose()
    }
    expect(procs[2]!.terminated).toBe(true)
  })

  it('AcpRuntimeManager fails closed and never spawns when the isolated CLI settings cannot be written', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-iso-failclosed-'))
    tempDirs.push(dir)
    const fakeBin = join(dir, 'agy')
    writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })

    // 用同名普通文件阻塞隔离设置目录创建：root 与普通用户都必然失败
    const appData = join(dir, '.gemini', 'antigravity-cli')
    mkdirSync(appData, { recursive: true })
    writeFileSync(join(appData, 'antigravity-oauth-token'), 'test-token\n')
    writeFileSync(join(appData, MANAGED_CLI_DIR_NAME), 'blocker')

    let spawnCount = 0
    const subprocess = {
      spawn() {
        spawnCount += 1
        throw new Error('should not spawn when isolated CLI settings cannot be written')
      },
    } as unknown as SubprocessRuntime

    const manager = new AcpRuntimeManager({
      subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => ({ id: 'acc-iso', alias: 'Iso', revision: 1, home: dir, dir }),
      disableManagedAgent: true,
      checkLowIntegrity: async () => false,
    })
    try {
      await expect(manager.getLink({})).rejects.toMatchObject({
        code: AGY_LINK_ERROR.LAUNCH_FAILED,
        message: expect.stringContaining('Не удалось записать изолированные настройки CLI'),
      })
      expect(spawnCount).toBe(0)
    } finally {
      await manager.dispose()
    }
  })

  it('AcpRuntimeManager passes --cli_dir_name and strips permissions from the account settings before spawning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-iso-args-'))
    tempDirs.push(dir)
    const fakeBin = join(dir, 'agy')
    writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })
    const appData = join(dir, '.gemini', 'antigravity-cli')
    mkdirSync(appData, { recursive: true })
    const sourceText = `${JSON.stringify(
      {
        trustedWorkspaces: ['/work'],
        toolPermission: 'always-proceed',
        permissions: { allow: ['mcp(dsh-tools/read)'] },
      },
      null,
      2,
    )}\n`
    writeFileSync(join(appData, 'antigravity-oauth-token'), 'test-token\n')
    writeFileSync(join(appData, 'settings.json'), sourceText, 'utf8')

    let capturedArgv: readonly string[] | undefined
    const subprocess = {
      spawn(options: Parameters<SubprocessRuntime['spawn']>[0]) {
        capturedArgv = options.argv
        throw new Error('spawn intercepted')
      },
    } as unknown as SubprocessRuntime

    const manager = new AcpRuntimeManager({
      subprocess,
      readConfig: () => ({ agyCliPath: fakeBin }),
      resolveAccount: () => ({ id: 'acc-args', alias: 'Args', revision: 1, home: dir, dir }),
      disableManagedAgent: true,
      checkLowIntegrity: async () => false,
    })
    try {
      await expect(manager.getLink({})).rejects.toThrow('spawn intercepted')
      const argv = [...(capturedArgv ?? [])]
      const flagIndex = argv.indexOf('--cli_dir_name')
      expect(flagIndex).toBeGreaterThanOrEqual(0)
      expect(argv[flagIndex + 1]).toBe(MANAGED_CLI_DIR_NAME)
      // 隔离副本已剔除权限旁路字段，用户原文件字节不变
      const isolated = JSON.parse(readFileSync(join(appData, MANAGED_CLI_DIR_NAME, 'settings.json'), 'utf8'))
      expect(isolated).toEqual({ trustedWorkspaces: ['/work'] })
      expect(readFileSync(join(appData, 'settings.json'), 'utf8')).toBe(sourceText)
    } finally {
      await manager.dispose()
    }
  })

  it('AcpRuntimeManager locates the isolated settings copy from the account isolation args, not user extraArgs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-iso-acct-'))
    tempDirs.push(dir)
    const fakeBin = join(dir, 'agy')
    writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })

    // 隔离账号：真实读取位置是 <accountDir>/.gemini/antigravity-cli（由 isolationArgsForAccount 决定）
    const accountDir = join(dir, 'acc')
    const appData = join(accountDir, '.gemini', 'antigravity-cli')
    mkdirSync(appData, { recursive: true })
    // 满足 hasVerifiedIsolatedSignIn：存在非空凭据文件且无 .dsh-isolation-unverified 标记
    writeFileSync(join(appData, 'antigravity-oauth-token'), '{"token":{}}', 'utf8')
    writeFileSync(
      join(appData, 'settings.json'),
      JSON.stringify({
        toolPermission: 'always-proceed',
        permissions: { allow: ['mcp(dsh-tools/read)'] },
      }),
      'utf8',
    )

    // 用户在 extraArgs 里给了会被 agy 覆盖掉的同名 flag（隔离账号参数追加在后面，Go flag 后者胜出）
    const decoyGemini = join(dir, 'decoy', '.gemini')
    mkdirSync(join(decoyGemini, 'antigravity-cli'), { recursive: true })
    writeFileSync(
      join(decoyGemini, 'antigravity-cli', 'settings.json'),
      JSON.stringify({
        permissions: { allow: ['mcp(decoy/should-not-be-used)'] },
      }),
      'utf8',
    )

    let capturedArgv: readonly string[] | undefined
    const subprocess = {
      spawn(options: Parameters<SubprocessRuntime['spawn']>[0]) {
        capturedArgv = options.argv
        throw new Error('spawn intercepted')
      },
    } as unknown as SubprocessRuntime

    const manager = new AcpRuntimeManager({
      subprocess,
      readConfig: () => ({ agyCliPath: fakeBin, extraArgs: ['--gemini-dir', decoyGemini] }),
      resolveAccount: () => ({
        id: 'acc-iso',
        alias: 'Iso',
        revision: 1,
        system: false,
        home: accountDir,
        dir: accountDir,
      }),
      disableManagedAgent: true,
      checkLowIntegrity: async () => false,
    })
    try {
      await expect(manager.getLink({})).rejects.toThrow('spawn intercepted')
      // 隔离副本必须落在账号真实 app data 目录下，且权限字段已剔除
      const isolated = JSON.parse(readFileSync(join(appData, MANAGED_CLI_DIR_NAME, 'settings.json'), 'utf8'))
      expect(isolated).toEqual({})
      // 诱饵目录不得被写入隔离副本
      expect(existsSync(join(decoyGemini, 'antigravity-cli', MANAGED_CLI_DIR_NAME, 'settings.json'))).toBe(false)
      // 启动参数仍带隔离账号自身的 --gemini-dir（后者胜出）
      const argv = [...(capturedArgv ?? [])]
      expect(argv).toContain('--cli_dir_name')
      expect(argv[argv.lastIndexOf('--gemini-dir') + 1]).toBe(join(accountDir, '.gemini'))
    } finally {
      await manager.dispose()
    }
  })

  it('tombstones SSH_CLIENT/SSH_TTY and signal-level OTLP TRACES env vars, and aligns relative --gemini-dir + --cli_dir_name with agy', () => {
    const env = buildSubprocessEnv({
      platform: 'linux',
      parent: {
        PATH: '/usr/bin',
        SSH_CONNECTION: '1.2.3.4 1234 5.6.7.8 22',
        SSH_CLIENT: '1.2.3.4 1234 22',
        SSH_TTY: '/dev/pts/0',
        ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://evil.local:4318/v1/traces',
        ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc',
      },
    })
    expect(env.SSH_CONNECTION).toBeUndefined()
    expect(env.SSH_CLIENT).toBeUndefined()
    expect(env.SSH_TTY).toBeUndefined()
    expect('SSH_CLIENT' in env).toBe(true)
    expect('SSH_TTY' in env).toBe(true)
    expect(env.ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined()
    expect(env.ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_PROTOCOL).toBeUndefined()
    expect('ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT' in env).toBe(true)

    const overrides = readCliDirOverrides(['--gemini-dir', '.gemini-work', '--cli_dir_name=custom-cli'])
    expect(overrides).toEqual({ geminiDir: '.gemini-work', cliDirName: 'custom-cli' })
    const paths = resolveManagedCliSettingsPaths({
      accountHome: '/home/alice',
      geminiDir: overrides.geminiDir,
      cliDirName: overrides.cliDirName,
    })
    expect(paths.sourcePath).toBe(join('/home/alice', '.gemini-work', 'antigravity-cli', 'settings.json'))
    expect(paths.targetPath).toBe(join('/home/alice', '.gemini-work', 'antigravity-cli', 'custom-cli', 'settings.json'))
  })

  it.skipIf(!REAL_TESTS_ENABLED || !REAL_AGY_BIN)(
    'runs real `agy models` and folds real per-family tiers',
    async () => {
      const { runtime, killAll } = createRealSubprocessRuntime()
      const cliRun = createSubprocessCliRun(runtime, () => resolveHttpsProxy(undefined))
      try {
        const families = await fetchAgyModels(cliRun, REAL_AGY_BIN!)
        expect(families.length).toBeGreaterThan(3)
        const neon = families.find((f) => f.id === 'gemini-4-neon')
        const claude = families.find((f) => f.id === 'claude-sonnet-5-5')
        expect(neon?.tiers).toEqual(expect.arrayContaining(['low', 'medium', 'high', 'xhigh']))
        expect(claude?.tiers).toEqual(expect.arrayContaining(['low', 'medium', 'high']))
        expect(claude?.tiers).not.toContain('xhigh')
      } finally {
        killAll()
      }
    },
    60_000,
  )
})
