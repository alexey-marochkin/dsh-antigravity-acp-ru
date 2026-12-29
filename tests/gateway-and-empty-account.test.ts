// @vitest-environment happy-dom
import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type AgyAuthDriver, createAgyAuthDriver } from '../src/accounts/agy-auth-driver.js'
import {
  buildManualGatewayConfig,
  parseAndValidateGatewayConfig,
  parseGatewayConfigJsonText,
  readHostGatewayConfig,
  readVerifiedGatewayConfig,
  writeIsolatedGatewayConfig,
} from '../src/accounts/gateway-config.js'
import {
  clearIsolationUnverified,
  ensureAccountSubdirs,
  hasIsolatedStoreFile,
  hasVerifiedIsolatedSignIn,
  markIsolationUnverified,
} from '../src/accounts/isolation.js'
import { AccountsManager } from '../src/accounts/manager.js'
import { createStaticTranslator } from '../src/client/i18n.js'
import { QuotaDetails, summarizeModelQuota } from '../src/client/quota-view.js'
import type { AntigravityClientApi } from '../src/client/remote.js'
import { AccountsTab } from '../src/client/settings/AccountsTab.js'
import { ModelsTab } from '../src/client/settings/ModelsTab.js'
import { AGY_ADAPTER_ERROR } from '../src/core/errors.js'
import { QuotaStore } from '../src/remote/quota-store.js'
import { agyCliCandidates, createSubprocessCliRun, fetchAgyModels } from '../src/runtime/agy-cli.js'
import { userConfigPathOf } from '../src/runtime/agy-paths.js'
import { fetchAgyUsage } from '../src/runtime/agy-usage.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import type { AccountsResult, QuotaSnapshot } from '../src/shared/rpc-contract.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function writeHostConfig(hostHome: string, payload: unknown, mtimeOffsetSec = 0): string {
  const path = userConfigPathOf(hostHome)
  mkdirSync(join(hostHome, '.gemini', 'config'), { recursive: true })
  writeFileSync(path, typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2), 'utf8')
  if (mtimeOffsetSec !== 0) {
    const t = new Date(Date.now() + mtimeOffsetSec * 1000)
    utimesSync(path, t, t)
  }
  return path
}

function makeStubAuthDriver(impl?: Partial<AgyAuthDriver>): AgyAuthDriver {
  return {
    startInteractiveLogin:
      impl?.startInteractiveLogin ??
      (async () => {
        throw new Error('not implemented in gateway test')
      }),
    probeAccountStatus:
      impl?.probeAccountStatus ??
      (async ({ accountDir }) => {
        const gw = accountDir ? readVerifiedGatewayConfig(accountDir) : undefined
        if (gw) return { signedIn: true, authKind: 'gateway', gatewayUrl: gw.url }
        return { signedIn: false }
      }),
  }
}

describe('Enterprise LLM Gateway isolation, sync, quota degradation & empty-account catalog', () => {
  it('bounds both gateway readers by byte size, including valid JSON with trailing padding', () => {
    const home = makeTempDir('dsh-gw-limit-')
    const json = JSON.stringify({ gateway: { enabled: true, url: 'https://gw.example.com' } })
    const limit = 256 * 1024
    writeHostConfig(home, json.padEnd(limit))
    expect(readHostGatewayConfig(home)?.summary.host).toBe('gw.example.com')
    expect(readVerifiedGatewayConfig(home)?.host).toBe('gw.example.com')
    writeHostConfig(home, json.padEnd(limit + 1))
    expect(readHostGatewayConfig(home)).toBeUndefined()
    expect(readVerifiedGatewayConfig(home)).toBeUndefined()
  })

  it('ignores agy plugin-migration config.json and strictly validates gateway.enabled + http(s) url', async () => {
    const accDir = makeTempDir('dsh-gw-iso-')
    ensureAccountSubdirs(accDir)
    mkdirSync(join(accDir, '.gemini', 'config'), { recursive: true })

    // 1. Official agy automatically writes plugin enablement migration into config.json on normal OAuth dirs
    writeFileSync(userConfigPathOf(accDir), JSON.stringify({ plugins: { enabled: ['default-plugin'] } }), 'utf8')
    expect(readVerifiedGatewayConfig(accDir)).toBeUndefined()
    expect(hasIsolatedStoreFile(accDir)).toBe(false)
    expect(hasVerifiedIsolatedSignIn(accDir)).toBe(false)

    // 2. gateway.enabled=false must also be treated as NOT signed in
    writeFileSync(
      userConfigPathOf(accDir),
      JSON.stringify({ gateway: { enabled: false, url: 'https://gw.example.com' } }),
      'utf8',
    )
    expect(readVerifiedGatewayConfig(accDir)).toBeUndefined()
    expect(hasVerifiedIsolatedSignIn(accDir)).toBe(false)

    // 3. Valid gateway config passes isolation check, while .dsh-isolation-unverified enforces fail-closed
    const parsed = parseAndValidateGatewayConfig({
      gateway: {
        enabled: true,
        url: 'https://user:secret@gw.example.com/v1?token=leak',
        apiKey: 'sk-super-secret',
        wireProtocol: 'genai',
      },
      models: { defaultModelId: 'gemini-4-helium' },
      unrelatedHostPref: true,
    })
    expect(parsed.config).not.toHaveProperty('unrelatedHostPref')
    expect(parsed.summary.host).toBe('gw.example.com')
    expect(parsed.summary.url).toBe('https://gw.example.com/v1')
    expect(parsed.summary.url).not.toContain('secret')
    expect(parsed.summary.url).not.toContain('leak')
    expect(parsed.summary.defaultModelId).toBe('gemini-4-helium')
    expect(parsed.summary.hasApiKey).toBe(true)

    markIsolationUnverified(accDir)
    await writeIsolatedGatewayConfig(accDir, parsed.config)
    expect(hasIsolatedStoreFile(accDir)).toBe(true)
    expect(hasVerifiedIsolatedSignIn(accDir)).toBe(false)
    clearIsolationUnverified(accDir)
    expect(hasVerifiedIsolatedSignIn(accDir)).toBe(true)

    // 4. Rejects non-HTTP(S) URLs, symlinks in isolated dir, and invalid JSON text
    expect(() => buildManualGatewayConfig({ url: 'file:///etc/passwd' })).toThrow(/http:\/\/ 或 https:\/\//)
    expect(() => parseGatewayConfigJsonText('{"gateway":{"enabled":false,"url":"https://a.test"}}')).toThrow(
      /gateway\.enabled/,
    )
    // Pasted JSON omitting gateway.enabled defaults to true cleanly
    const pasted = parseGatewayConfigJsonText('{"gateway":{"url":"https://paste.example.com","apiKey":"k"}}')
    expect(pasted.config.gateway.enabled).toBe(true)
    expect(pasted.summary.host).toBe('paste.example.com')

    // Symlinked config.json inside isolated account dir must be rejected
    const symAccDir = makeTempDir('dsh-gw-sym-')
    const outside = makeTempDir('dsh-gw-outside-')
    const outsideTarget = join(outside, 'config.json')
    writeFileSync(outsideTarget, JSON.stringify(parsed.config), 'utf8')
    if (process.platform === 'win32') {
      // Junction не требует Developer Mode и проверяет выход через промежуточный каталог.
      mkdirSync(join(symAccDir, '.gemini'), { recursive: true })
      symlinkSync(outside, join(symAccDir, '.gemini', 'config'), 'junction')
    } else {
      mkdirSync(join(symAccDir, '.gemini', 'config'), { recursive: true })
      symlinkSync(outsideTarget, userConfigPathOf(symAccDir))
    }
    expect(readVerifiedGatewayConfig(symAccDir)).toBeUndefined()
    expect(readHostGatewayConfig(symAccDir)?.summary.digest).toBe(parsed.summary.digest)
  })

  it('AgyAuthDriver.probeAccountStatus parses Enterprise LLM Gateway status output', async () => {
    const accDir = makeTempDir('dsh-gw-driver-')
    const fakeSubprocess = {
      spawn: () => ({
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate: () => undefined,
        waitForExit: async () => undefined,
        collected: {
          stdout: { readFrom: () => ({ text: 'Signed in via Enterprise LLM Gateway (https://cc-gw.example.com).\n' }) },
          stderr: { readFrom: () => ({ text: '' }) },
        },
      }),
    } as unknown as SubprocessRuntime

    const driver = createAgyAuthDriver({ subprocess: fakeSubprocess, resolveCliPath: () => '/usr/bin/agy' })
    expect(await driver.probeAccountStatus({ accountDir: accDir })).toEqual({
      signedIn: true,
      authKind: 'gateway',
      gatewayUrl: 'https://cc-gw.example.com',
    })
  })

  it('rejects OAuth and mismatched effective gateway routes on both import and auto-sync', async () => {
    const hostHomeDir = makeTempDir('dsh-gw-probe-host-')
    const baseDir = makeTempDir('dsh-gw-probe-')
    const probe = vi.fn(makeStubAuthDriver().probeAccountStatus)
    const manager = new AccountsManager({
      baseDir,
      hostHomeDir,
      authDriver: makeStubAuthDriver({ probeAccountStatus: probe }),
    })
    writeHostConfig(hostHomeDir, { gateway: { enabled: true, url: 'https://a.invalid/v1' } })
    probe.mockResolvedValueOnce({ signedIn: true, authKind: 'oauth' })
    await expect(manager.importGatewayConfig({ source: 'host' })).rejects.toThrow(/未识别/)
    probe.mockResolvedValueOnce({ signedIn: true, authKind: 'gateway', gatewayUrl: 'https://a.invalid/v2' })
    await expect(manager.importGatewayConfig({ source: 'host' })).rejects.toThrow(/未识别/)
    expect(manager.snapshot().accounts).toHaveLength(0)
    await manager.importGatewayConfig({ source: 'host', autoSyncHostConfig: true })
    const initial = manager.active()!
    writeHostConfig(hostHomeDir, { gateway: { enabled: true, url: 'https://b.invalid' } }, 5)
    probe.mockResolvedValueOnce({ signedIn: true, authKind: 'gateway', gatewayUrl: 'https://unrelated.invalid' })
    expect(await manager.syncHostGatewayIfNeeded()).toEqual({ synced: false })
    expect(manager.active()).toEqual(initial)
    expect((await manager.syncHostGatewayIfNeeded()).synced).toBe(true)
    await manager.dispose()
  })

  it('never replaces an existing directory across gateway and OAuth authentication kinds', async () => {
    const baseDir = makeTempDir('dsh-gw-guard-')
    const hostHomeDir = makeTempDir('dsh-gw-guard-host-')
    writeHostConfig(hostHomeDir, { gateway: { enabled: true, url: 'https://host.invalid' } })
    const dir = join(baseDir, 'oauth')
    const conversations = join(dir, '.gemini', 'antigravity-cli', 'conversations')
    mkdirSync(conversations, { recursive: true })
    const history = join(conversations, 'keep.db')
    writeFileSync(history, 'history')
    writeFileSync(join(baseDir, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ id: 'oauth', dir }] }))
    const manager = new AccountsManager({ baseDir, hostHomeDir, authDriver: makeStubAuthDriver() })
    await expect(manager.syncHostGateway('oauth')).rejects.toThrow(/认证类型/)
    await expect(manager.importGatewayConfig({ source: 'host', mode: 'relogin', id: 'oauth' })).rejects.toThrow(
      /认证类型/,
    )
    expect(readFileSync(history, 'utf8')).toBe('history')
    expect(manager.snapshot().accounts[0]).toMatchObject({ authKind: 'oauth', ready: false })
    expect(manager.resolve('oauth')).toBeUndefined()
    const { snapshot } = await manager.importGatewayConfig({ source: 'host' })
    const id = snapshot.accounts.find((row) => row.authKind === 'gateway')!.id
    await expect(manager.startLogin({ mode: 'relogin', id })).rejects.toThrow(/认证类型/)
    await expect(manager.importRefreshToken({ mode: 'relogin', id, refreshToken: 'dummy-only' })).rejects.toThrow(
      /认证类型/,
    )
    expect(manager.resolve(id)?.gatewayHost).toBe('host.invalid')
    await manager.dispose()
  })

  it('binds the cached stat signature to the config actually probed, including changes during auto-sync', async () => {
    const hostHomeDir = makeTempDir('dsh-gw-change-host-')
    const baseDir = makeTempDir('dsh-gw-change-')
    const change = (name: string, offset: number) =>
      writeHostConfig(hostHomeDir, { gateway: { enabled: true, url: `https://${name}.invalid` } }, offset)
    change('one', 0)
    const driver = makeStubAuthDriver()
    const probe = vi.fn(driver.probeAccountStatus)
    const manager = new AccountsManager({
      baseDir,
      hostHomeDir,
      authDriver: makeStubAuthDriver({ probeAccountStatus: probe }),
    })
    probe.mockImplementationOnce(async (opts) => {
      change('two', 5)
      return driver.probeAccountStatus(opts)
    })
    await manager.importGatewayConfig({ source: 'host', autoSyncHostConfig: true })
    expect(manager.active()?.gatewayHost).toBe('one.invalid')
    probe.mockImplementationOnce(async (opts) => {
      change('three', 10)
      return driver.probeAccountStatus(opts)
    })
    expect((await manager.syncHostGatewayIfNeeded()).synced).toBe(false)
    expect(manager.active()?.gatewayHost).toBe('one.invalid')
    expect((await manager.syncHostGatewayIfNeeded()).synced).toBe(true)
    expect(manager.active()?.gatewayHost).toBe('three.invalid')
    expect(probe).toHaveBeenCalledTimes(3)
    await manager.dispose()
  })

  it.each(['disable', 'edit', 'remove'])('invalidates an uncooperative in-flight sync on %s', async (action) => {
    const baseDir = makeTempDir('dsh-gw-race-')
    const hostHomeDir = makeTempDir('dsh-gw-race-host-')
    const driver = makeStubAuthDriver()
    const probe = vi.fn(driver.probeAccountStatus)
    const manager = new AccountsManager({
      baseDir,
      hostHomeDir,
      authDriver: makeStubAuthDriver({ probeAccountStatus: probe }),
    })
    writeHostConfig(hostHomeDir, { gateway: { enabled: true, url: 'https://first.invalid' } })
    await manager.importGatewayConfig({ source: 'host', autoSyncHostConfig: true })
    const { id, dir } = manager.active()!
    writeHostConfig(hostHomeDir, { gateway: { enabled: true, url: 'https://stale.invalid' } }, 5)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    probe.mockImplementationOnce(async (opts) => {
      started.resolve()
      await release.promise
      return driver.probeAccountStatus(opts)
    })
    const inflight = manager.syncHostGatewayIfNeeded()
    await started.promise
    if (action === 'disable') await manager.setAutoSyncHostConfig(id, false)
    if (action === 'edit')
      await manager.importGatewayConfig({ mode: 'relogin', id, source: 'manual', url: 'https://manual.invalid' })
    if (action === 'remove') await manager.remove(id)
    release.resolve()
    expect(await inflight).toEqual({ synced: false })
    if (action === 'disable')
      expect(manager.active()).toMatchObject({ gatewayHost: 'first.invalid', autoSyncHostConfig: false })
    if (action === 'edit') {
      expect(await manager.syncHostGatewayIfNeeded()).toEqual({ synced: false })
      expect(manager.active()).toMatchObject({ gatewayHost: 'manual.invalid', autoSyncHostConfig: false })
    }
    if (action === 'remove') expect(existsSync(dir)).toBe(false)
    await manager.dispose()
  })

  it('AccountsManager supports host import, manual/JSON import, manual sync, and fail-closed auto-sync while preserving conversations', async () => {
    const baseDir = makeTempDir('dsh-gw-mgr-')
    const hostHome = makeTempDir('dsh-gw-host-')
    let probeShouldFail = false
    const events: Array<{ kind: string; accountId: string }> = []

    writeHostConfig(hostHome, {
      gateway: {
        enabled: true,
        url: 'https://gw-one.example.com',
        apiKey: 'sk-secret-1',
        wireProtocol: 'genai',
      },
      models: { defaultModelId: 'gemini-4-helium' },
      telemetry: { disabled: false },
    })

    const manager = new AccountsManager({
      baseDir,
      hostHomeDir: hostHome,
      authDriver: makeStubAuthDriver({
        probeAccountStatus: async ({ accountDir }) => {
          if (probeShouldFail) return { signedIn: false, error: 'gateway unreachable' }
          const gw = accountDir ? readVerifiedGatewayConfig(accountDir) : undefined
          return gw ? { signedIn: true, authKind: 'gateway', gatewayUrl: gw.url } : { signedIn: false }
        },
      }),
    })
    manager.subscribe((ev) => events.push(ev))

    // Настройки хоста не читаются до явного выбора пользователя.
    const initialSnap = manager.snapshot()
    expect(initialSnap.hostGateway).toBeUndefined()
    const imported = await manager.importGatewayConfig({ source: 'host', autoSyncHostConfig: true })
    expect(imported.snapshot.hostGateway).toEqual({
      url: 'https://gw-one.example.com',
      host: 'gw-one.example.com',
      wireProtocol: 'genai',
      defaultModelId: 'gemini-4-helium',
    })
    expect(JSON.stringify(imported.snapshot)).not.toContain('sk-secret-1')
    expect(imported.snapshot.accounts).toHaveLength(1)
    const gwAcc = imported.snapshot.accounts[0]!
    expect(gwAcc.authKind).toBe('gateway')
    expect(gwAcc.alias).toBe('Gateway (gw-one.example.com)')
    expect(gwAcc.autoSyncHostConfig).toBe(true)
    expect(gwAcc.active).toBe(true)
    expect(gwAcc.ready).toBe(true)
    expect(gwAcc.hostSyncOutOfDate).toBeUndefined()

    const resolved1 = manager.active()!
    expect(resolved1.authKind).toBe('gateway')
    const isolatedRaw = JSON.parse(readFileSync(userConfigPathOf(resolved1.dir), 'utf8')) as Record<string, unknown>
    expect(isolatedRaw).not.toHaveProperty('telemetry')

    // Plant a conversation file inside the isolated account dir to verify sync never wipes history
    const convDir = join(resolved1.dir, '.gemini', 'antigravity-cli', 'conversations')
    mkdirSync(convDir, { recursive: true })
    const convFile = join(convDir, 'keep-me.db')
    writeFileSync(convFile, 'history-payload', 'utf8')

    // 3. Auto-sync fast path when host file hasn't changed
    expect(await manager.syncHostGatewayIfNeeded()).toEqual({ synced: false })

    // 4. cc-switch updates host config.json -> auto-sync detects change, updates in place, bumps revision, preserves conversations
    writeHostConfig(
      hostHome,
      {
        gateway: {
          enabled: true,
          url: 'https://gw-two.example.com',
          apiKey: 'sk-secret-2',
          wireProtocol: 'genai',
        },
        models: { defaultModelId: 'gemini-4-neon' },
      },
      5,
    )
    expect(manager.snapshot().accounts[0]?.hostSyncOutOfDate).toBe(true)
    const syncRes = await manager.syncHostGatewayIfNeeded()
    expect(syncRes).toEqual({ synced: true, accountId: gwAcc.id })
    const resolved2 = manager.active()!
    expect(resolved2.revision).toBeGreaterThan(resolved1.revision)
    expect(resolved2.gatewayHost).toBe('gw-two.example.com')
    expect(existsSync(convFile)).toBe(true)
    expect(readFileSync(convFile, 'utf8')).toBe('history-payload')
    expect(manager.snapshot().accounts[0]?.alias).toBe('Gateway (gw-two.example.com)')
    expect(manager.snapshot().accounts[0]?.hostSyncOutOfDate).toBeUndefined()

    // 5. Fail-closed auto-sync: broken JSON or failing probe must NOT overwrite working isolated config
    writeHostConfig(hostHome, '{broken-json', 10)
    expect(await manager.syncHostGatewayIfNeeded()).toEqual({ synced: false })
    expect(readVerifiedGatewayConfig(resolved2.dir)?.host).toBe('gw-two.example.com')

    writeHostConfig(hostHome, { gateway: { enabled: true, url: 'https://gw-bad.example.com', apiKey: 'sk-bad' } }, 15)
    probeShouldFail = true
    expect(await manager.syncHostGatewayIfNeeded()).toEqual({ synced: false })
    expect(readVerifiedGatewayConfig(resolved2.dir)?.host).toBe('gw-two.example.com')
    probeShouldFail = false

    // 6. Toggle auto-sync OFF -> auto-sync does nothing, manual syncHostGateway updates cleanly
    await manager.setAutoSyncHostConfig(gwAcc.id, false)
    expect(manager.snapshot().accounts[0]?.autoSyncHostConfig).toBe(false)
    expect(manager.snapshot().hostGateway).toBeUndefined()
    expect(await manager.syncHostGatewayIfNeeded()).toEqual({ synced: false })

    const manualSync = await manager.syncHostGateway(gwAcc.id)
    expect(manualSync.messageKey).toBe('rpc.auth.gatewaySynced')
    expect(manager.snapshot().accounts[0]?.gatewayHost).toBe('gw-bad.example.com')

    // Calling manual sync again when already identical short-circuits cleanly
    const upToDate = await manager.syncHostGateway(gwAcc.id)
    expect(upToDate.messageKey).toBe('rpc.auth.gatewaySyncUpToDate')

    // 7. Manual form import & JSON paste import
    const manualImported = await manager.importGatewayConfig({
      source: 'manual',
      alias: 'Custom GW',
      url: 'https://manual.example.com',
      apiKey: 'sk-manual',
      wireProtocol: 'genai',
      defaultModelId: 'gemini-4-helium',
    })
    const manualAcc = manualImported.snapshot.accounts.find((a) => a.alias === 'Custom GW')
    expect(manualAcc?.authKind).toBe('gateway')
    expect(manualAcc?.autoSyncHostConfig).toBe(false)

    const jsonImported = await manager.importGatewayConfig({
      source: 'json',
      configJson: JSON.stringify({
        gateway: { url: 'https://json.example.com', apiKey: 'sk-json' },
      }),
    })
    expect(jsonImported.snapshot.accounts.some((a) => a.gatewayHost === 'json.example.com')).toBe(true)

    expect(readHostGatewayConfig(hostHome)?.summary.host).toBe('gw-bad.example.com')
    expect(events.some((e) => e.kind === 'login' && e.accountId === gwAcc.id)).toBe(true)
    await manager.dispose()
  })

  it('maps agy usage gateway exit 2 to gateway-unsupported and QuotaStore short-circuits without spawning CLI', async () => {
    const usageSnap = await fetchAgyUsage(
      async () => ({
        exitCode: 2,
        stdout: '',
        stderr: 'Error: usage is not available with an Enterprise LLM Gateway\n',
      }),
      '/usr/bin/agy',
    )
    expect(usageSnap.status).toBe('error')
    expect(usageSnap.error?.code).toBe('gateway-unsupported')
    expect(usageSnap.error?.messageKey).toBe('rpc.quota.gatewayUnsupported')

    const baseDir = makeTempDir('dsh-gw-qstore-')
    const hostHome = makeTempDir('dsh-gw-qhost-')
    writeHostConfig(hostHome, {
      gateway: { enabled: true, url: 'https://gw-q.example.com', apiKey: 'sk-q' },
    })
    const manager = new AccountsManager({
      baseDir,
      hostHomeDir: hostHome,
      authDriver: makeStubAuthDriver(),
    })
    await manager.importGatewayConfig({ source: 'host' })

    const cliRunSpy = vi.fn()
    const quotaStore = new QuotaStore({
      accounts: manager,
      resolveCli: () => ({ run: cliRunSpy, cliPath: '/usr/bin/agy' }),
    })

    const swr = await quotaStore.read({ mode: 'swr' })
    const sync = await quotaStore.read({ mode: 'sync' })
    expect(swr.error?.code).toBe('gateway-unsupported')
    expect(sync.error?.code).toBe('gateway-unsupported')
    expect(cliRunSpy).not.toHaveBeenCalled()

    quotaStore.dispose()
    await manager.dispose()
  })

  it('AntigravityAcpAdapter.listModels throws clear LlmError when no account is configured instead of returning []', async () => {
    const catalog = new CatalogStore({
      loadCliModels: async () => [{ id: 'gemini-4-helium', name: 'Gemini 4 Helium' }],
    })
    let hasAccount = false
    const beforeResolveAccount = vi.fn(async () => undefined)
    const adapter = new AntigravityAcpAdapter({
      catalog,
      getLink: async () => {
        throw new Error('unused')
      },
      recycleLink: async () => undefined,
      resolveAccount: () => (hasAccount ? { id: 'acc-1', authKind: 'gateway' } : undefined),
      beforeResolveAccount,
      readSettings: () => ({}),
    })

    await expect(adapter.listModels('antigravity-acp')).rejects.toMatchObject({
      name: LlmError.name,
      code: AGY_ADAPTER_ERROR.NO_ACCOUNT,
    })
    expect(beforeResolveAccount).toHaveBeenCalledTimes(1)

    hasAccount = true
    const models = await adapter.listModels('antigravity-acp')
    expect(models.map((m) => m.id)).toContain('gemini-4-helium')
    await adapter.dispose()
  })

  it('UI renders host gateway banner, gateway import/sync controls, no-account ModelsTab CTA, and neutral gateway quota', async () => {
    const t = createStaticTranslator('zh')
    const gwQuota: QuotaSnapshot = {
      status: 'error',
      updatedAt: new Date().toISOString(),
      groups: [],
      error: {
        code: 'gateway-unsupported',
        message: 'Enterprise LLM Gateway 账号不支持官方额度查询（额度由网关侧管理）',
        messageKey: 'rpc.quota.gatewayUnsupported',
      },
    }
    const summary = summarizeModelQuota(gwQuota, 'gemini-4-helium', t)
    expect(summary.failed).toBe(false)
    expect(summary.tone).not.toBe('error')
    expect(summary.value).toBe('网关模式')

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      // 1. QuotaDetails renders neutral muted text (not red error notice)
      await act(async () => {
        root.render(React.createElement(QuotaDetails, { data: gwQuota, t }))
      })
      expect(container.textContent).toContain('Enterprise LLM Gateway')
      expect(container.querySelector('[role="alert"]')).toBeNull()

      // 2. ModelsTab shows explicit no-account empty state with Go to Accounts action
      const goToAccounts = vi.fn()
      await act(async () => {
        root.render(
          React.createElement(ModelsTab, {
            models: [],
            hiddenModels: [],
            disabled: false,
            noAccount: true,
            loading: false,
            refreshing: false,
            onGoToAccounts: goToAccounts,
            onToggle: () => undefined,
            onRefresh: () => undefined,
            t,
          }),
        )
      })
      expect(container.textContent).toContain('尚未配置账号')
      const ctaBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('前往账号页'))
      expect(ctaBtn).toBeTruthy()
      await act(async () => {
        ctaBtn?.click()
      })
      expect(goToAccounts).toHaveBeenCalledTimes(1)

      // 3. AccountsTab shows detected host gateway banner, gateway card with sync + auto-sync toggle
      let accountsState: AccountsResult = {
        accounts: [],
        activeAccountId: null,
        auth: { phase: 'idle' },
        cliInstalled: true,
        hostGateway: { url: 'https://cc.example.com', host: 'cc.example.com', defaultModelId: 'gemini-4-helium' },
      }
      const importAccountGateway = vi.fn(async () => {
        accountsState = {
          ...accountsState,
          accounts: [
            {
              id: 'gw-1',
              alias: 'Gateway (cc.example.com)',
              authKind: 'gateway',
              gatewayHost: 'cc.example.com',
              gatewayUrl: 'https://cc.example.com',
              autoSyncHostConfig: true,
              hostSyncOutOfDate: true,
              active: true,
              ready: true,
              createdAt: 1,
            },
          ],
          activeAccountId: 'gw-1',
          auth: { phase: 'done', message: '网关账号导入成功' },
        }
        return accountsState
      })
      const syncAccountHostGateway = vi.fn(async () => {
        accountsState = {
          ...accountsState,
          accounts: accountsState.accounts.map((a) => ({ ...a, hostSyncOutOfDate: false })),
          message: '已从本机同步',
        }
        return accountsState
      })
      const setAccountAutoSync = vi.fn(async (_id: string, enabled: boolean) => {
        accountsState = {
          ...accountsState,
          accounts: accountsState.accounts.map((a) => ({ ...a, autoSyncHostConfig: enabled })),
          message: enabled ? '已开启' : '已关闭',
        }
        return accountsState
      })

      const api = {
        readCurrentQuota: async () => gwQuota,
        readAccountQuota: async () => gwQuota,
        getCachedCurrentQuota: () => null,
        getCachedAccountQuota: () => null,
        subscribeCurrentQuota: () => () => undefined,
        subscribeAccountQuota: () => () => undefined,
        notifyAccountChanged: () => undefined,
        subscribeAccountChanged: () => () => undefined,
        subscribeHostEvents: () => () => undefined,
        startEventStream: () => () => undefined,
        isEventStreamConnected: () => false,
        subscribeStreamReconnected: () => () => undefined,
        getQuotaPillSettings: () => undefined,
        setQuotaPillSettings: () => undefined,
        subscribeQuotaPillSettings: () => () => undefined,
        getActiveAccount: () => undefined,
        subscribeActiveAccount: () => () => undefined,
        listModels: async () => ({ status: 'ok' as const, models: [] }),
        listAccounts: async () => accountsState,
        startAccountLogin: async () => accountsState,
        importAccountRefreshToken: async () => accountsState,
        importAccountGateway,
        syncAccountHostGateway,
        setAccountAutoSync,
        submitAccountCallback: async () => accountsState,
        cancelAccountLogin: async () => accountsState,
        activateAccount: async () => accountsState,
        removeAccount: async () => accountsState,
        installCli: async () => ({ installed: true, message: 'ok' }),
        getStorageStats: async () => ({ status: 'ok' as const, count: 0, totalSize: '0 B' }),
        maintainStorage: async () => ({ status: 'ok' as const, count: 0, totalSize: '0 B' }),
      } satisfies AntigravityClientApi

      await act(async () => {
        root.render(React.createElement(AccountsTab, { api, active: true, t }))
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(container.textContent).toContain('cc.example.com')
      const importHostBtn = [...container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('导入本机网关配置'),
      )
      expect(importHostBtn).toBeTruthy()
      await act(async () => {
        importHostBtn?.click()
      })
      expect(importAccountGateway).toHaveBeenCalledWith({
        mode: 'add',
        source: 'host',
        autoSyncHostConfig: false,
      })
      expect(container.textContent).toContain('Gateway (cc.example.com)')
      expect(container.textContent).toContain('本机有更新')

      const syncBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('从本机同步'))
      expect(syncBtn).toBeTruthy()
      await act(async () => {
        syncBtn?.click()
      })
      expect(syncAccountHostGateway).not.toHaveBeenCalled()
      const confirmSync = [...container.querySelectorAll('button')].find(
        (b) => b.textContent === t('accounts.confirmReplaceGateway'),
      )
      expect(confirmSync).toBeTruthy()
      await act(async () => {
        confirmSync?.click()
      })
      expect(syncAccountHostGateway).toHaveBeenCalledWith('gw-1')

      const autoSyncSwitch = container.querySelector<HTMLButtonElement>('button[role="switch"]')
      expect(autoSyncSwitch).toBeTruthy()
      await act(async () => {
        autoSyncSwitch?.click()
      })
      expect(setAccountAutoSync).toHaveBeenCalledWith('gw-1', false)
    } finally {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    }
  })

  const realAgyPath =
    process.env.AGY_REAL_ACP === '1'
      ? agyCliCandidates(process.env, homedir()).find((candidate) => existsSync(candidate))
      : undefined
  it.skipIf(!realAgyPath)(
    'real agy binary verifies isolated gateway import end-to-end (login --status, models, usage --json)',
    async () => {
      const cliPath = realAgyPath!
      const realSubprocess: SubprocessRuntime = {
        spawn(spec) {
          const [cmd, ...args] = spec.argv
          const mergedEnv: Record<string, string> = {}
          for (const [k, v] of Object.entries(process.env)) {
            if (typeof v === 'string') mergedEnv[k] = v
          }
          for (const [k, v] of Object.entries(spec.env ?? {})) {
            if (v === undefined) delete mergedEnv[k]
            else mergedEnv[k] = v
          }
          const child = spawn(cmd!, args, { cwd: spec.cwd, env: mergedEnv, stdio: ['ignore', 'pipe', 'pipe'] })
          let stdoutText = ''
          let stderrText = ''
          child.stdout?.on('data', (chunk) => {
            stdoutText += chunk.toString('utf8')
          })
          child.stderr?.on('data', (chunk) => {
            stderrText += chunk.toString('utf8')
          })
          const done = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
            child.on('error', reject)
            child.on('close', (exitCode, signal) => resolve({ exitCode, signal }))
          })
          return {
            done,
            terminate: () => {
              child.kill('SIGTERM')
            },
            waitForExit: async () => {
              await done.catch(() => undefined)
            },
            collected: {
              stdout: { readFrom: () => ({ text: stdoutText }) },
              stderr: { readFrom: () => ({ text: stderrText }) },
            },
          } as unknown as ReturnType<SubprocessRuntime['spawn']>
        },
      } as SubprocessRuntime

      const baseDir = makeTempDir('dsh-gw-real-base-')
      const hostHome = makeTempDir('dsh-gw-real-host-')
      writeHostConfig(hostHome, {
        gateway: {
          enabled: true,
          url: 'https://gateway.example.invalid/v1/org(test)/?region=local',
          apiKey: 'sk-zero-token-check',
          wireProtocol: 'genai',
        },
        models: { defaultModelId: 'gemini-4-helium' },
      })

      const driver = createAgyAuthDriver({ subprocess: realSubprocess, resolveCliPath: () => cliPath })
      const manager = new AccountsManager({ baseDir, hostHomeDir: hostHome, authDriver: driver })
      const imported = await manager.importGatewayConfig({ source: 'host', autoSyncHostConfig: true })
      expect(imported.snapshot.accounts).toHaveLength(1)
      expect(imported.snapshot.accounts[0]?.authKind).toBe('gateway')
      expect(imported.snapshot.accounts[0]?.ready).toBe(true)

      const active = manager.active()!
      const cliRun = createSubprocessCliRun(realSubprocess, () => undefined)
      const models = await fetchAgyModels(cliRun, cliPath, active.dir)
      expect(models.some((m) => m.id === 'gemini-4-helium')).toBe(true)

      writeHostConfig(
        hostHome,
        {
          gateway: { enabled: true, url: 'https://second.example.invalid', wireProtocol: 'genai' },
          models: { defaultModelId: 'gateway-after-switch' },
        },
        5,
      )
      expect((await manager.syncHostGatewayIfNeeded()).synced).toBe(true)
      const switched = manager.active()!
      expect(switched.gatewayHost).toBe('second.example.invalid')
      expect(switched.gatewayDigest).not.toBe(active.gatewayDigest)
      const nextModels = await fetchAgyModels(cliRun, cliPath, switched.dir)
      expect(nextModels.map((m) => m.id)).toContain('gateway-after-switch')
      expect(nextModels.map((m) => m.id)).not.toContain('gemini-4-helium')

      const usage = await fetchAgyUsage(cliRun, cliPath, active.dir)
      expect(usage.status).toBe('error')
      expect(usage.error?.code).toBe('gateway-unsupported')
      await manager.dispose()
    },
    30_000,
  )
})
