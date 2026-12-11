import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ProxyConfigError,
  ambientProxyEnv,
  buildProxyEnv,
  createLiveProxiedFetch,
  createProxiedFetch,
  matchesBypass,
  normalizeProxyUrl,
  resolveHttpsProxy,
} from '../src/runtime/proxy.js'
import { buildSubprocessEnv, isolatedHomeEnv, resolveNoopBrowserCommand } from '../src/runtime/process-env.js'
import {
  AGY_BINARY_ERROR,
  assertValidVersion,
  defaultAgentArgs,
  ensureAgentBinary,
  isAgyCliExecutable,
  pickExecutablePath,
  resolveAgentArgs,
  resolveEffectiveBackendSync,
  resolveInstallRoot,
  versionCachePaths,
} from '../src/runtime/binary.js'
import { agyCliCandidates } from '../src/runtime/agy-cli.js'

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

    const env = buildProxyEnv({ url: 'http://127.0.0.1:7890' })
    expect(env?.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env?.NO_PROXY).toContain('127.0.0.1')
    expect(ambientProxyEnv({ HTTPS_PROXY: 'http://proxy.local:8080' })?.https_proxy).toBe('http://proxy.local:8080')
    expect(resolveHttpsProxy(undefined, { HTTPS_PROXY: 'http://proxy.local:8080' })?.url).toBe('http://proxy.local:8080')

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
    expect(winHome.GEMINI_HOME).toBe(join('C:\\Users\\alice', '.gemini'))
    expect(winHome.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('true')
    expect(winHome.AGY_ACP_FORCE_FILE_STORAGE).toBe('1')
    expect(winHome.HOMEDRIVE).toBe('C:')
    expect(winHome.HOMEPATH).toBe('\\Users\\alice')
    expect(winHome.APPDATA).toBe(join(winHome.USERPROFILE!, 'AppData', 'Roaming'))
    expect(winHome.LOCALAPPDATA).toBe(join(winHome.USERPROFILE!, 'AppData', 'Local'))
    expect(winHome.DBUS_SESSION_BUS_ADDRESS).toBeUndefined()

    const binaryDir = join(tmpdir(), 'agy')
    const tmpDir = join(tmpdir(), 'run1')
    const homeDir = join(tmpdir(), 'accounts', 'acc1')
    const parentPath = join(tmpdir(), 'bin')
    const env = buildSubprocessEnv({
      binaryDir,
      tmpDir,
      homeDir,
      proxy: { url: 'http://127.0.0.1:7890' },
      parent: { PATH: parentPath, DSH_SECRET: 'must-not-leak', HTTPS_PROXY: 'http://old:8080' },
    })
    expect(env.DSH_SECRET).toBeUndefined()
    expect(env.BROWSER).toBeUndefined()
    expect(env.HOME).toBe(homeDir)
    expect(env.TMPDIR).toBe(tmpDir)
    expect(env.PATH).toBe([binaryDir, parentPath].join(delimiter))
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')

    const noBrowserWin = buildSubprocessEnv({
      disableBrowser: true,
      platform: 'win32',
      parent: { SystemRoot: 'C:\\Windows', BROWSER: 'C:\\Program Files\\Chrome\\chrome.exe' },
    })
    expect(noBrowserWin.BROWSER).toBe(resolveNoopBrowserCommand('win32', 'C:\\Windows'))
    expect(noBrowserWin.BROWSER?.toLowerCase()).toMatch(/\\system32\\(systray|rundll32)\.exe$/)

    const noBrowserLinux = buildSubprocessEnv({
      disableBrowser: true,
      platform: 'linux',
      parent: { BROWSER: 'xdg-open' },
    })
    expect(noBrowserLinux.BROWSER).toMatch(/^\/(?:usr\/)?bin\/true$/)
  })

  it('locates ACP binary from config, env, versioned cache, and local agy CLI fallback without downloading', async () => {
    expect(() => assertValidVersion('../evil')).toThrow()
    expect(pickExecutablePath(['sub/agy_acp_server.par', 'agy_acp_server.par'], 'posix')).toBe('agy_acp_server.par')
    expect(resolveInstallRoot({ LOCALAPPDATA: 'C:\\Local' }, 'win32', 'C:\\Users\\u')).toContain('dsh-antigravity-host')

    const dir = mkdtempSync(join(tmpdir(), 'agy-bin-'))
    tempDirs.push(dir)
    const { extractDir } = versionCachePaths(dir, '1.5.0')
    mkdirSync(extractDir, { recursive: true })
    const bin = join(extractDir, 'agy_acp_server.par')
    writeFileSync(bin, '#!/bin/sh\n')

    const found = await ensureAgentBinary({ cacheDir: dir, version: '1.5.0', platform: 'linux', arch: 'x64', env: {}, home: dir })
    expect(found).toEqual({ executablePath: bin, source: 'cache', version: '1.5.0' })

    // 缓存缺失且 PATH / 默认目录均无 agy 时明确报错
    await expect(
      ensureAgentBinary({ cacheDir: dir, version: '9.9.9', platform: 'linux', arch: 'x64', env: {}, home: dir }),
    ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.BINARY_MISSING })

    // 缓存缺失但默认安装目录（~/.local/bin/agy）存在时自动回退到本机 agy CLI
    const localBinDir = join(dir, '.local', 'bin')
    mkdirSync(localBinDir, { recursive: true })
    const localAgy = join(localBinDir, 'agy')
    writeFileSync(localAgy, '#!/bin/sh\n')
    const fromDefaultCli = await ensureAgentBinary({
      cacheDir: dir,
      version: '9.9.9',
      platform: 'linux',
      arch: 'x64',
      env: {},
      home: dir,
    })
    expect(fromDefaultCli).toEqual({ executablePath: localAgy, source: 'cli' })

    // PATH 中的 agy 优先于默认安装目录
    const pathBinDir = join(dir, 'path-bin')
    mkdirSync(pathBinDir, { recursive: true })
    const pathAgy = join(pathBinDir, process.platform === 'win32' ? 'agy.exe' : 'agy')
    writeFileSync(pathAgy, '#!/bin/sh\n')
    const fromPathCli = await ensureAgentBinary({
      cacheDir: dir,
      version: '9.9.9',
      platform: process.platform,
      arch: 'x64',
      env: { PATH: pathBinDir },
      home: dir,
    })
    expect(fromPathCli).toEqual({ executablePath: pathAgy, source: 'cli' })

    // 显式 cliPath（对应 config.agyCliPath）优先于 PATH
    const customAgy = join(dir, 'custom-dir', 'agy')
    mkdirSync(join(dir, 'custom-dir'), { recursive: true })
    writeFileSync(customAgy, '#!/bin/sh\n')
    const fromCliPath = await ensureAgentBinary({
      cacheDir: dir,
      cliPath: customAgy,
      version: '9.9.9',
      platform: 'linux',
      arch: 'x64',
      env: { PATH: pathBinDir },
      home: dir,
    })
    expect(fromCliPath).toEqual({ executablePath: customAgy, source: 'cli' })

    // AGY_ACP_BIN 指向 agy 时保留 source=env
    const fromEnvAgy = await ensureAgentBinary({
      cacheDir: dir,
      version: '9.9.9',
      platform: 'darwin',
      arch: 'arm64',
      env: { AGY_ACP_BIN: localAgy },
      home: dir,
    })
    expect(fromEnvAgy).toEqual({ executablePath: localAgy, source: 'env' })

    // Режим backend='cli' выбирает официальный agy CLI даже при наличии кэша standalone 1.5.0
    const forcedCli = await ensureAgentBinary({
      backend: 'cli',
      cacheDir: dir,
      version: '1.5.0',
      platform: 'linux',
      arch: 'x64',
      env: {},
      home: dir,
    })
    expect(forcedCli).toEqual({ executablePath: localAgy, source: 'cli' })

    // Режим backend='standalone' не откатывается на agy CLI при отсутствии кэша и игнорирует AGY_ACP_BIN, указывающий на agy
    await expect(
      ensureAgentBinary({
        backend: 'standalone',
        cacheDir: dir,
        version: '9.9.9',
        platform: 'linux',
        arch: 'x64',
        env: { AGY_ACP_BIN: localAgy },
        home: dir,
      }),
    ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.BINARY_MISSING })

    // Режим backend='cli' выдаёт ошибку при отсутствии agy CLI, даже если кэш standalone 1.5.0 присутствует
    const noCliHome = mkdtempSync(join(tmpdir(), 'agy-nocli-'))
    tempDirs.push(noCliHome)
    await expect(
      ensureAgentBinary({
        backend: 'cli',
        cacheDir: dir,
        version: '1.5.0',
        platform: 'linux',
        arch: 'x64',
        env: { PATH: '' },
        home: noCliHome,
      }),
    ).rejects.toMatchObject({ code: AGY_BINARY_ERROR.BINARY_MISSING })

    // 统一 agy CLI 与旧版独立 agy_acp_server 的参数区分
    expect(isAgyCliExecutable('/Users/alice/.local/bin/agy')).toBe(true)
    expect(isAgyCliExecutable('C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe')).toBe(true)
    expect(isAgyCliExecutable('/usr/local/bin/antigravity')).toBe(true)
    expect(isAgyCliExecutable('C:\\tools\\antigravity.exe')).toBe(true)
    expect(isAgyCliExecutable('/opt/agy/agy_acp_server.par')).toBe(false)
    expect(defaultAgentArgs('linux', '/usr/local/bin/agy')).toEqual(['acp'])
    expect(defaultAgentArgs('darwin', '/Users/alice/.local/bin/agy')).toEqual(['acp'])
    expect(defaultAgentArgs('linux', '/opt/agy/agy_acp_server.par')).toEqual(['--uid='])
    expect(resolveAgentArgs('/root/.local/bin/agy', undefined, 'linux')).toEqual(['acp'])
    expect(resolveAgentArgs('/root/.local/bin/agy', ['--disable-telemetry'], 'linux')).toEqual(['acp', '--disable-telemetry'])
    expect(resolveAgentArgs('/root/.local/bin/agy', ['acp', '--disable-telemetry'], 'linux')).toEqual(['acp', '--disable-telemetry'])
    expect(resolveAgentArgs('/opt/agy/agy_acp_server.par', ['--foo'], 'linux')).toEqual(['--uid=', '--foo'])
    expect(resolveAgentArgs('/opt/agy/agy_acp_server.par', ['--foo'], 'darwin')).toEqual(['--foo'])
  })

  it('ищет CLI в PATH без запуска', () => {
    expect(agyCliCandidates({ PATH: '/usr/local/bin' }, '/home/u', undefined, 'linux')[0]).toBe('/usr/local/bin/agy')
  })

  it('resolveEffectiveBackendSync повторяет правила ensureAgentBinary для auto, standalone, cli, binaryPath и AGY_ACP_BIN', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-backend-sync-'))
    tempDirs.push(dir)
    const { extractDir } = versionCachePaths(dir, '1.5.2')
    mkdirSync(extractDir, { recursive: true })
    const serverBin = join(extractDir, process.platform === 'win32' ? 'agy_acp_server.exe' : 'agy_acp_server.par')
    const cliDir = join(dir, 'path-cli')
    const noCliHome = join(dir, 'empty-home')
    mkdirSync(cliDir, { recursive: true })
    mkdirSync(noCliHome, { recursive: true })
    const cliBin = join(cliDir, process.platform === 'win32' ? 'agy.exe' : 'agy')
    writeFileSync(cliBin, '#!/bin/sh\n')

    // Только CLI в режиме auto -> cli
    expect(resolveEffectiveBackendSync({
      backend: 'auto', cacheDir: dir, version: '1.5.2', platform: process.platform, arch: process.arch,
      env: { PATH: cliDir }, home: noCliHome,
    })).toBe('cli')

    // Режим standalone без сервера в кэше -> none (даже если CLI установлен)
    expect(resolveEffectiveBackendSync({
      backend: 'standalone', cacheDir: dir, version: '1.5.2', platform: process.platform, arch: process.arch,
      env: { PATH: cliDir, AGY_ACP_BIN: cliBin }, home: noCliHome,
    })).toBe('none')

    // Появляется отдельный сервер -> auto выбирает standalone, а cli остаётся cli
    writeFileSync(serverBin, '#!/bin/sh\n')
    expect(resolveEffectiveBackendSync({
      backend: 'auto', cacheDir: dir, version: '1.5.2', platform: process.platform, arch: process.arch,
      env: { PATH: cliDir }, home: noCliHome,
    })).toBe('standalone')
    expect(resolveEffectiveBackendSync({
      backend: 'cli', cacheDir: dir, version: '1.5.2', platform: process.platform, arch: process.arch,
      env: { PATH: cliDir }, home: noCliHome,
    })).toBe('cli')

    // Режим cli без установленного CLI -> none (даже с кэшем standalone)
    expect(resolveEffectiveBackendSync({
      backend: 'cli', cacheDir: dir, version: '1.5.2', platform: process.platform, arch: process.arch,
      env: { PATH: '' }, home: noCliHome,
    })).toBe('none')

    // binaryPath и AGY_ACP_BIN определяют бэкенд по типу исполняемого файла
    expect(resolveEffectiveBackendSync({
      backend: 'auto', binaryPath: cliBin, cacheDir: dir, platform: process.platform, arch: process.arch, env: {}, home: noCliHome,
    })).toBe('cli')
    expect(resolveEffectiveBackendSync({
      backend: 'auto', binaryPath: serverBin, cacheDir: dir, platform: process.platform, arch: process.arch, env: {}, home: noCliHome,
    })).toBe('standalone')
    expect(resolveEffectiveBackendSync({
      backend: 'auto', binaryPath: join(dir, 'missing'), cacheDir: dir, platform: process.platform, arch: process.arch, env: {}, home: noCliHome,
    })).toBe('none')
    expect(resolveEffectiveBackendSync({
      backend: 'auto', cacheDir: dir, version: '9.9.9', platform: process.platform, arch: process.arch, env: { AGY_ACP_BIN: cliBin }, home: noCliHome,
    })).toBe('cli')
  })
})
