import { describe, expect, it } from 'vitest'
import { isVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import { Config, LIVE_SETTING_KEYS, liveHostConfig } from '../src/settings.js'
import {
  canonicalHiddenModels,
  compareModelDisplayGroups,
  groupedQuotas,
  matchQuotaGroupForModel,
  modelDisplayGroup,
  resolveQuotaGroupForModel,
  sameHiddenModels,
} from '../src/shared/model-groups.js'
import {
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  PACKAGE_NAME,
  REMOTE_SERVICE_NAME,
  matchSettingsNamespace,
  normalizeAcpBackend,
  parseAccountIdRequest,
  parseImportRefreshTokenRequest,
  parseReadQuotaRequest,
  parseStartLoginRequest,
  parseSubmitCallbackRequest,
} from '../src/shared/rpc-contract.js'

describe('v1.0 settings schema & shared contracts', () => {
  it('Config exposes slimmed volatile fields and reflects live updates', () => {
    const parsed = Config({ hiddenModels: ['model-a'], cliQuotaEnabled: false })
    const live = liveHostConfig(parsed)
    expect(live.hiddenModels).toEqual(['model-a'])
    expect(live.acpBackend).toBe('auto')
    expect(live).not.toHaveProperty('cliQuotaEnabled')
    expect(live.resumeSessions).toBe(true)
    expect(live.autoSwitchAccountOnQuota).toBe(true)

    const next = Config({ hiddenModels: ['model-b'], acpBackend: 'cli', autoSwitchAccountOnQuota: false, cliQuotaEnabled: true })
    if (isVolatile(parsed.hiddenModels) && isVolatile(next.hiddenModels)) {
      updateVolatile(parsed.hiddenModels, next.hiddenModels)
    }
    if (isVolatile(parsed.acpBackend) && isVolatile(next.acpBackend)) {
      updateVolatile(parsed.acpBackend, next.acpBackend)
    }
    if (isVolatile(parsed.autoSwitchAccountOnQuota) && isVolatile(next.autoSwitchAccountOnQuota)) {
      updateVolatile(parsed.autoSwitchAccountOnQuota, next.autoSwitchAccountOnQuota)
    }
    expect(live.hiddenModels).toEqual(['model-b'])
    expect(live.acpBackend).toBe('cli')
    expect(live.autoSwitchAccountOnQuota).toBe(false)
    expect(LIVE_SETTING_KEYS).toContain('acpBackend')
    expect(LIVE_SETTING_KEYS).toContain('autoSwitchAccountOnQuota')
    expect(liveHostConfig(next)).not.toHaveProperty('cliQuotaEnabled')
    expect(LIVE_SETTING_KEYS).not.toContain('cliQuotaEnabled')
    expect(LIVE_SETTING_KEYS).not.toContain('proxyBypass')
    expect(LIVE_SETTING_KEYS).not.toContain('modelOverrides')
  })

  it('canonicalHiddenModels trims, deduplicates and sorts stably', () => {
    expect(canonicalHiddenModels([' b ', 'a', '', 'a', 123])).toEqual(['a', 'b'])
    expect(sameHiddenModels(['b', 'a'], ['a', 'b', 'a'])).toBe(true)
    expect(sameHiddenModels(['a'], ['b'])).toBe(false)
  })

  it('modelDisplayGroup dynamically classifies models without hardcoding sub-series', () => {
    expect(modelDisplayGroup('gemini-4-argon')).toEqual({ key: 'gemini', name: 'Gemini' })
    expect(modelDisplayGroup('gemini-4-neon')).toEqual({ key: 'gemini', name: 'Gemini' })
    expect(modelDisplayGroup('claude-opus-5-5')).toEqual({ key: 'claude', name: 'Claude' })
    expect(modelDisplayGroup('gpt-5-codex')).toEqual({ key: 'gpt', name: 'GPT' })
    expect(modelDisplayGroup('vela-2-pro')).toEqual({ key: 'vela', name: 'Vela' })
    expect(modelDisplayGroup('')).toEqual({ key: 'other', name: 'Прочее' })

    const ordered = [
      modelDisplayGroup(''),
      modelDisplayGroup('vela-2-pro'),
      modelDisplayGroup('claude-opus-5-5'),
      modelDisplayGroup('gemini-4-argon'),
    ].sort(compareModelDisplayGroups)
    expect(ordered.map((g) => g.key)).toEqual(['gemini', 'claude', 'vela', 'other'])
  })

  it('RPC contract defines unified remote.antigravity methods with strict codecs and exact arity', () => {
    expect(ANTIGRAVITY_REMOTE_INVOCATIONS.map((d) => d.id)).toEqual([
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/readQuota`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/listModels`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/listAccounts`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/startAccountLogin`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/importAccountRefreshToken`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/submitAccountCallback`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/cancelAccountLogin`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/activateAccount`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/removeAccount`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/installCli`,
    ])
    const arities = Object.fromEntries(
      ANTIGRAVITY_REMOTE_INVOCATIONS.map((d) => [d.method, d.parameters.length]),
    )
    expect(arities).toEqual({
      readQuota: 1,
      listModels: 1,
      listAccounts: 0,
      startAccountLogin: 1,
      importAccountRefreshToken: 1,
      submitAccountCallback: 1,
      cancelAccountLogin: 0,
      activateAccount: 1,
      removeAccount: 1,
      installCli: 0,
    })
    expect(parseReadQuotaRequest({ force: true, model: ' gemini-4-neon ' })).toEqual({ force: true, model: 'gemini-4-neon' })
    expect(() => parseReadQuotaRequest({ force: 'yes' })).toThrow(TypeError)
    expect(() => parseStartLoginRequest({ mode: 'relogin' })).toThrow(TypeError)
    expect(parseStartLoginRequest({ mode: 'add', alias: 'Work' })).toEqual({ mode: 'add', alias: 'Work' })
    expect(parseImportRefreshTokenRequest({ alias: 'Imported', refreshToken: '1//0e-test-token' })).toEqual({
      mode: 'add',
      alias: 'Imported',
      refreshToken: '1//0e-test-token',
    })
    expect(() => parseImportRefreshTokenRequest({ refreshToken: '   ' })).toThrow(TypeError)
    expect(() => parseImportRefreshTokenRequest({ mode: 'relogin', refreshToken: '1//0e-test-token' })).toThrow(TypeError)
    expect(parseAccountIdRequest({ id: ' acc_1 ' })).toEqual({ id: 'acc_1' })
    expect(() => parseSubmitCallbackRequest({})).toThrow(TypeError)
  })

  it('groupedQuotas is upstream-driven and resolveQuotaGroupForModel matches across 4 tiers', () => {
    const withArgon = groupedQuotas({
      status: 'ok',
      updatedAt: new Date().toISOString(),
      groups: [
        { id: 'grp_gemini', name: 'Gemini Models', buckets: [{ name: '5h', window: '5h', remainingPct: 80, disabled: false }] },
        { id: 'grp_argon', name: 'Gemini 4 Argon', buckets: [{ name: '5h', window: '5h', remainingPct: 30, disabled: false }] },
        { name: 'Vela Experimental', buckets: [{ name: '5h', window: '5h', remainingPct: 45, disabled: false }] },
        { name: 'Empty Group', buckets: [] },
      ],
    })
    expect(withArgon.map((g) => g.name)).toEqual(['Gemini Models', 'Gemini 4 Argon', 'Vela Experimental', 'Empty Group'])
    expect(resolveQuotaGroupForModel(withArgon, 'gemini-4-argon')).toMatchObject({
      matchKind: 'specific',
      group: { name: 'Gemini 4 Argon' },
    })
    expect(resolveQuotaGroupForModel(withArgon, 'gemini-4-neon')).toMatchObject({
      matchKind: 'family-fallback',
      group: { name: 'Gemini Models' },
    })
    expect(matchQuotaGroupForModel(withArgon, 'vela-2-pro')?.name).toBe('Vela Experimental')

    // 无独立 Argon 组时透明回退至 Gemini 组
    const withoutArgon = groupedQuotas({
      status: 'ok',
      updatedAt: new Date().toISOString(),
      groups: [
        { name: 'Gemini Models', buckets: [{ name: '5h', window: '5h', remainingPct: 85, disabled: false }] },
        { name: 'Claude and GPT models', buckets: [{ name: '5h', window: '5h', remainingPct: 60, disabled: false }] },
      ],
    })
    expect(resolveQuotaGroupForModel(withoutArgon, 'gemini-4-argon')).toMatchObject({
      matchKind: 'family-fallback',
      group: { name: 'Gemini Models' },
    })
    expect(resolveQuotaGroupForModel(withoutArgon, 'claude-opus-5-5')).toMatchObject({
      matchKind: 'family-fallback',
      group: { name: 'Claude and GPT models' },
    })

    // L1 上游显式声明 models 列表优先于词元匹配（且支持去档位后缀）
    const explicit = groupedQuotas({
      status: 'ok',
      updatedAt: new Date().toISOString(),
      groups: [
        { name: 'Gemini Models', buckets: [{ name: '5h', window: '5h', remainingPct: 90, disabled: false }] },
        {
          id: 'special_pool',
          name: 'Special Pool',
          models: ['gemini-4-argon'],
          buckets: [{ name: '5h', window: '5h', remainingPct: 50, disabled: false }],
        },
      ],
    })
    expect(resolveQuotaGroupForModel(explicit, 'gemini-4-argon-high')).toMatchObject({
      matchKind: 'exact',
      group: { id: 'special_pool', name: 'Special Pool' },
    })

    expect(matchSettingsNamespace([{ ns: 'include:llm-antigravity-acp', revision: 2 }])?.ns).toBe('include:llm-antigravity-acp')
    expect(matchSettingsNamespace([{ ns: 'llm-antigravity-acp', revision: 1 }])?.ns).toBe('llm-antigravity-acp')
    expect(matchSettingsNamespace([{ ns: 'custom:row', plugin: PACKAGE_NAME, revision: 3 }])?.ns).toBe('custom:row')

    expect(normalizeAcpBackend(undefined)).toBe('auto')
    expect(normalizeAcpBackend('invalid')).toBe('auto')
    expect(normalizeAcpBackend('standalone')).toBe('standalone')
    expect(normalizeAcpBackend('cli')).toBe('cli')
  })
})
