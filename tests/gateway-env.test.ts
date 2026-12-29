import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type SubprocessRuntime, scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, vi } from 'vitest'
import { createAgyAuthDriver } from '../src/accounts/agy-auth-driver.js'
import { launchAcpAgent } from '../src/protocol/agent-stream.js'
import { createSubprocessCliRun } from '../src/runtime/cli-runner.js'
import { buildSubprocessEnv } from '../src/runtime/process-env.js'

describe('isolated gateway subprocess environment', () => {
  it('removes inherited gateway and auth overrides without disrupting proxy or interactive login', () => {
    const overrides = {
      AGY_LLM_GATEWAY_URL: 'https://host.invalid',
      AGY_LLM_GATEWAY_HEADERS: 'X-Example: dummy',
      AGY_LLM_GATEWAY_API_KEY: 'dummy',
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai',
      AGY_LLM_GATEWAY_PROXY_URL: 'http://host-proxy.invalid',
      AGY_LLM_GATEWAY_FUTURE_OPTION: 'unexpected',
      AGY_ACP_ENABLE_GATEWAY_AUTH: '1',
      AGY_ADC_AUTH: '1',
      AGY_CDE_ENTERPRISE_AUTH: '1',
      AGY_CDE_SEAMLESS_AUTH: '1',
      CLOUD_CODE_URL: 'https://host.invalid',
      GOOGLE_GEMINI_BASE_URL: 'https://host.invalid',
      GEMINI_API_KEY: 'dummy',
      GOOGLE_API_KEY: 'dummy',
      GOOGLE_APPLICATION_CREDENTIALS: '/host/credentials',
      GOOGLE_OAUTH_ACCESS_TOKEN: 'dummy',
      CLOUDSDK_AUTH_ACCESS_TOKEN: 'dummy',
      CLOUDSDK_CONFIG: '/host/cloud',
      AGY_UNIFIED_LOGIN: 'true',
      GEMINI_HOME: '/host/gemini',
      GEMINI_CLI_HOME: '/host/gemini-cli',
      XDG_CONFIG_HOME: '/host/config',
      XDG_CACHE_HOME: '/host/cache',
      XDG_DATA_HOME: '/host/data',
      XDG_STATE_HOME: '/host/state',
    }
    const parent = { ...overrides, HTTPS_PROXY: 'http://proxy.invalid:8080' }
    const env = buildSubprocessEnv({
      homeDir: '/account',
      platform: 'linux',
      parent,
      extraEnv: { SSH_CONNECTION: '1' },
    })
    for (const key of Object.keys(overrides)) {
      expect(Object.hasOwn(env, key), key).toBe(true)
      expect(env[key], key).toBeUndefined()
    }
    expect(env.HTTPS_PROXY).toBe(parent.HTTPS_PROXY)
    expect(env.SSH_CONNECTION).toBe('1')
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(Object.hasOwn(buildSubprocessEnv({ parent }), 'AGY_LLM_GATEWAY_URL')).toBe(false)
  })

  it('uses case-insensitive tombstones for Windows childEnv, including mixed-case and duplicate keys', () => {
    const parent = { AgY_Llm_Gateway_Url: 'a', agy_llm_gateway_url: 'b', AgY_AdC_Auth: '1', Path: 'C:\\bin' }
    const env = buildSubprocessEnv({ parent, platform: 'win32', homeDir: 'C:\\account' })
    const merged = new Map<string, string | undefined>()
    for (const [key, value] of [...Object.entries(parent), ...Object.entries(env)]) merged.set(key.toUpperCase(), value)
    expect(merged.get('AGY_LLM_GATEWAY_URL')).toBeUndefined()
    expect(merged.get('AGY_ADC_AUTH')).toBeUndefined()
    expect(merged.get('PATH')).toBe('C:\\bin')
    expect(merged.get('USERPROFILE')).toBe('C:\\account')
    expect(merged.get('APPDATA')).toBe('C:\\account\\AppData\\Roaming')
    expect(merged.get('LOCALAPPDATA')).toBe('C:\\account\\AppData\\Local')
  })

  it('clears ambient routing at the login, models and ACP spawn boundaries after DSH parent scrubbing', async () => {
    const homeDir = mkdtempSync(join(tmpdir(), 'dsh-gateway-env-'))
    try {
      vi.stubEnv('AGY_LLM_GATEWAY_URL', 'https://host.invalid')
      vi.stubEnv('AGY_LLM_GATEWAY_MODELS', 'host-only')
      const base = scrubbedParentEnv()
      expect(base.AGY_LLM_GATEWAY_URL).toBe('https://host.invalid')
      expect(base.AGY_LLM_GATEWAY_MODELS).toBe('host-only')
      const calls: Array<{ command: string; env: NodeJS.ProcessEnv }> = []
      const subprocess = {
        spawn(spec: Parameters<SubprocessRuntime['spawn']>[0]) {
          calls.push({ command: String(spec.argv[1]), env: { ...base, ...spec.env } })
          return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: {} }
        },
      } as unknown as SubprocessRuntime
      const executable = join(homeDir, 'agy')
      const driver = createAgyAuthDriver({ subprocess, resolveCliPath: () => executable })
      await driver.probeAccountStatus({ accountDir: homeDir })
      await createSubprocessCliRun(subprocess)({ argv: [executable, 'models'], homeDir })
      launchAcpAgent(subprocess, { executable, extraArgs: ['acp'], homeDir, tmpDir: homeDir })
      expect(calls.map((call) => call.command)).toEqual(['login', 'models', 'acp'])
      for (const { command, env } of calls) {
        expect(env.HOME, command).toBe(homeDir)
        expect(env.AGY_LLM_GATEWAY_URL, command).toBeUndefined()
        expect(env.AGY_LLM_GATEWAY_MODELS, command).toBeUndefined()
      }
    } finally {
      vi.unstubAllEnvs()
      rmSync(homeDir, { recursive: true, force: true })
    }
  })
})
