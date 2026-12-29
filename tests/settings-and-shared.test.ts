import { isVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import { describe, expect, it } from 'vitest'
import { parseAgyUsage } from '../src/runtime/agy-usage.js'
import { Config, LIVE_SETTING_KEYS, liveHostConfig } from '../src/settings.js'
import {
  canonicalHiddenModels,
  compareModelDisplayGroups,
  groupedQuotas,
  modelDisplayGroup,
  resolveQuotaGroupForModel,
  sameHiddenModels,
} from '../src/shared/model-groups.js'
import {
  ANTIGRAVITY_REMOTE_INVOCATIONS,
  matchSettingsNamespace,
  normalizeModelQuotaMode,
  PACKAGE_NAME,
  parseAccountIdRequest,
  parseAccountsResult,
  parseAntigravityEvent,
  parseImportRefreshTokenRequest,
  parseInstallCliResult,
  parseListModelsRequest,
  parseMaintainStorageRequest,
  parseModelsResult,
  parseQuotaSnapshot,
  parseReadQuotaRequest,
  parseStartLoginRequest,
  parseStorageStatsResult,
  parseSubmitCallbackRequest,
  REMOTE_SERVICE_NAME,
} from '../src/shared/rpc-contract.js'
import { createStrictUsageEnvelope, loadVerifiedContractEnvelope } from './contracts/snapshot-loader.js'

describe('v1.0 settings schema & shared contracts', () => {
  it('Config exposes slimmed volatile fields and reflects live updates', () => {
    const parsed = Config({ hiddenModels: ['model-a'], resumeSessions: true })
    const live = liveHostConfig(parsed)
    expect(live.modelQuotaMode).toBe('acp')
    expect(liveHostConfig({ acpBackend: 'cli' }).modelQuotaMode).toBe('acp')
    expect(normalizeModelQuotaMode('unknown')).toBe('acp')
    expect(() => Config(JSON.parse('{"modelQuotaMode":"standalone"}'))).toThrow()
    expect(live.hiddenModels).toEqual(['model-a'])
    expect(live.resumeSessions).toBe(true)
    expect(live.showComposerQuota).toBe(true)
    expect(live.quotaPillStyle).toBe('bars')
    expect(live.quotaPillPlacement).toBe('input-right')
    expect(live.autoSwitchAccountOnQuota).toBe(true)
    expect(live.enableNativeImageGeneration).toBe(false)

    const next = Config({
      modelQuotaMode: 'cli',
      hiddenModels: ['model-b'],
      resumeSessions: false,
      showComposerQuota: false,
      autoSwitchAccountOnQuota: false,
      quotaPillStyle: 'compact',
      quotaPillPlacement: 'composer-dock',
      enableNativeImageGeneration: true,
    })
    for (const key of [
      'modelQuotaMode',
      'hiddenModels',
      'resumeSessions',
      'showComposerQuota',
      'enableNativeImageGeneration',
      'autoSwitchAccountOnQuota',
      'quotaPillStyle',
      'quotaPillPlacement',
    ] as const) {
      if (isVolatile(parsed[key]) && isVolatile(next[key])) {
        updateVolatile(parsed[key], next[key])
      }
    }
    expect(live.hiddenModels).toEqual(['model-b'])
    expect(live.modelQuotaMode).toBe('cli')
    expect(LIVE_SETTING_KEYS).toContain('modelQuotaMode')
    expect(live.resumeSessions).toBe(false)
    expect(live.showComposerQuota).toBe(false)
    expect(live.autoSwitchAccountOnQuota).toBe(false)
    expect(live.quotaPillStyle).toBe('compact')
    expect(live.quotaPillPlacement).toBe('composer-dock')
    expect(live.enableNativeImageGeneration).toBe(true)
    expect(LIVE_SETTING_KEYS).toContain('showComposerQuota')
    expect(LIVE_SETTING_KEYS).toContain('enableNativeImageGeneration')
    expect(LIVE_SETTING_KEYS).not.toContain('proxyBypass')
    expect(LIVE_SETTING_KEYS).not.toContain('modelOverrides')
    expect(LIVE_SETTING_KEYS).not.toContain('cliQuotaEnabled')
    expect(LIVE_SETTING_KEYS).not.toContain('cliCreditsEnabled')
    expect(LIVE_SETTING_KEYS).not.toContain('agentMode')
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
    expect(modelDisplayGroup('')).toEqual({ key: 'other', name: '其它' })

    const ordered = [
      modelDisplayGroup(''),
      modelDisplayGroup('vela-2-pro'),
      modelDisplayGroup('claude-opus-5-5'),
      modelDisplayGroup('gemini-4-argon'),
    ].sort(compareModelDisplayGroups)
    expect(ordered.map((g) => g.key)).toEqual(['gemini', 'claude', 'vela', 'other'])
  })

  it('RPC contract defines unified remote:antigravity methods with strict codecs and exact arity', () => {
    expect(ANTIGRAVITY_REMOTE_INVOCATIONS.map((d) => d.id)).toEqual([
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/readQuota`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/listModels`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/listAccounts`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/startAccountLogin`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/importAccountRefreshToken`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/importAccountGateway`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/syncAccountHostGateway`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/setAccountAutoSync`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/submitAccountCallback`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/cancelAccountLogin`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/activateAccount`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/removeAccount`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/installCli`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/getStorageStats`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/maintainStorage`,
      `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/watchEvents`,
    ])
    const arities = Object.fromEntries(ANTIGRAVITY_REMOTE_INVOCATIONS.map((d) => [d.method, d.parameters.length]))
    expect(arities).toEqual({
      readQuota: 1,
      listModels: 1,
      listAccounts: 0,
      startAccountLogin: 1,
      importAccountRefreshToken: 1,
      importAccountGateway: 1,
      syncAccountHostGateway: 1,
      setAccountAutoSync: 1,
      submitAccountCallback: 1,
      cancelAccountLogin: 0,
      activateAccount: 1,
      removeAccount: 1,
      installCli: 0,
      getStorageStats: 0,
      maintainStorage: 1,
      watchEvents: 0,
    })
    const watchDesc = ANTIGRAVITY_REMOTE_INVOCATIONS.find((d) => d.method === 'watchEvents')
    expect(watchDesc?.mode).toBe('stream')
    expect(watchDesc?.cancellation).toEqual({ parameter: 'signal' })

    expect(parseListModelsRequest(undefined)).toBeUndefined()
    expect(parseListModelsRequest({ force: true })).toEqual({ force: true })
    expect(() => parseListModelsRequest({ force: 'true' })).toThrow(TypeError)
    expect(parseModelsResult({ status: 'ok', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] })).toEqual({
      status: 'ok',
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    })
    expect(() => parseModelsResult({ status: 'ok', models: [{ id: 123, name: 'bad' }] })).toThrow(TypeError)
    expect(
      parseQuotaSnapshot({
        status: 'ok',
        updatedAt: '2026-12-14T00:00:00Z',
        groups: [{ name: 'Gemini', buckets: [{ name: '5h', remainingPct: 80, disabled: false }] }],
      }),
    ).toMatchObject({ status: 'ok' })
    expect(parseReadQuotaRequest({ force: true, mode: 'swr', accountId: 'acc-1' })).toEqual({
      force: true,
      mode: 'swr',
      accountId: 'acc-1',
    })
    expect(() => parseReadQuotaRequest({ mode: 'bogus' })).toThrow(TypeError)
    expect(
      parseQuotaSnapshot({
        status: 'loading',
        accountId: 'acc-1',
        updatedAt: '2026-12-18T00:00:00Z',
        groups: [],
        stale: true,
        refreshing: true,
      }),
    ).toMatchObject({ status: 'loading', accountId: 'acc-1', stale: true, refreshing: true })
    expect(
      parseAntigravityEvent({
        kind: 'quota-updated',
        accountId: 'acc-1',
        snapshot: {
          status: 'ok',
          accountId: 'acc-1',
          updatedAt: '2026-12-18T00:00:00Z',
          groups: [{ name: 'Gemini', buckets: [{ name: '5h', remainingPct: 90, disabled: false }] }],
        },
        timestamp: 1234,
      }),
    ).toMatchObject({ kind: 'quota-updated', accountId: 'acc-1', snapshot: { status: 'ok' } })
    expect(() =>
      parseQuotaSnapshot({
        status: 'ok',
        updatedAt: '2026-12-14T00:00:00Z',
        groups: [{ name: 'Gemini', buckets: [{ name: '5h', disabled: 'no' }] }],
      }),
    ).toThrow(TypeError)
    expect(
      parseAccountsResult({
        accounts: [
          {
            id: 'acc_1',
            alias: 'alice@example.com',
            email: 'alice@example.com',
            active: true,
            ready: true,
            createdAt: 1,
          },
        ],
        activeAccountId: 'acc_1',
        auth: { phase: 'idle' },
        cliInstalled: true,
      }),
    ).toMatchObject({ activeAccountId: 'acc_1' })
    expect(
      parseAccountsResult({
        accounts: [],
        activeAccountId: null,
        auth: { phase: 'idle' },
        cliInstalled: true,
      }),
    ).toMatchObject({ activeAccountId: null, accounts: [] })
    expect(() =>
      parseAccountsResult({
        accounts: [],
        activeAccountId: null,
        auth: { phase: 'bogus-phase' },
        cliInstalled: true,
      }),
    ).toThrow(TypeError)
    expect(parseInstallCliResult({ installed: true, message: 'ok' })).toEqual({ installed: true, message: 'ok' })
    expect(() => parseInstallCliResult({ installed: 'yes', message: 'ok' })).toThrow(TypeError)
    expect(parseAntigravityEvent({ kind: 'accounts-changed', accountId: 'acc-1', timestamp: 100 })).toEqual({
      kind: 'accounts-changed',
      accountId: 'acc-1',
      timestamp: 100,
    })
    expect(
      parseAntigravityEvent({
        kind: 'cli-install-progress',
        message: '下载 1.6.3… 48.0 MB / 318.0 MB (15%)',
        installProgress: {
          phase: 'downloading',
          version: '1.6.3',
          downloadedBytes: 50_331_648,
          totalBytes: 333_447_168,
          percent: 15,
          bytesPerSecond: 1_887_436,
        },
        timestamp: 200,
      }),
    ).toEqual({
      kind: 'cli-install-progress',
      message: '下载 1.6.3… 48.0 MB / 318.0 MB (15%)',
      installProgress: {
        phase: 'downloading',
        version: '1.6.3',
        downloadedBytes: 50_331_648,
        totalBytes: 333_447_168,
        percent: 15,
        bytesPerSecond: 1_887_436,
      },
      timestamp: 200,
    })
    expect(() => parseAntigravityEvent({ kind: 'cli-install-progress', message: 123, timestamp: 200 })).toThrow(
      TypeError,
    )
    expect(() =>
      parseAntigravityEvent({
        kind: 'cli-install-progress',
        installProgress: { phase: 'downloading', percent: 101 },
        timestamp: 200,
      }),
    ).toThrow(TypeError)
    expect(() =>
      parseAntigravityEvent({
        kind: 'cli-install-progress',
        installProgress: { phase: 'bogus' },
        timestamp: 200,
      }),
    ).toThrow(TypeError)
    expect(() => parseAntigravityEvent({ kind: 'unknown', timestamp: 100 })).toThrow(TypeError)
    expect(parseMaintainStorageRequest({ action: 'compact' })).toEqual({ action: 'compact' })
    expect(parseMaintainStorageRequest({ action: 'clean-old' })).toEqual({ action: 'clean-old' })
    expect(() => parseMaintainStorageRequest({ action: 'drop-all' })).toThrow(TypeError)
    expect(parseStorageStatsResult({ status: 'ok', count: 12, totalSize: '4.2 MB' })).toEqual({
      status: 'ok',
      count: 12,
      totalSize: '4.2 MB',
    })
    expect(parseReadQuotaRequest({ force: true, model: ' gemini-4-neon ' })).toEqual({
      force: true,
      model: 'gemini-4-neon',
    })
    expect(() => parseReadQuotaRequest({ force: 'yes' })).toThrow(TypeError)
    expect(() => parseStartLoginRequest({ mode: 'relogin' })).toThrow(TypeError)
    expect(parseStartLoginRequest({ mode: 'add', alias: 'Work' })).toEqual({ mode: 'add', alias: 'Work' })
    expect(parseImportRefreshTokenRequest({ alias: 'Imported', refreshToken: '1//0e-test-token' })).toEqual({
      mode: 'add',
      alias: 'Imported',
      refreshToken: '1//0e-test-token',
    })
    expect(() => parseImportRefreshTokenRequest({ refreshToken: '   ' })).toThrow(TypeError)
    expect(() => parseImportRefreshTokenRequest({ mode: 'relogin', refreshToken: '1//0e-test-token' })).toThrow(
      TypeError,
    )
    expect(parseAccountIdRequest({ id: ' acc_1 ' })).toEqual({ id: 'acc_1' })
    expect(() => parseSubmitCallbackRequest({})).toThrow(TypeError)
  })

  it('retains display-only matching on the signed usage snapshot', () => {
    const { snapshot } = loadVerifiedContractEnvelope()
    const groups = groupedQuotas(parseAgyUsage(createStrictUsageEnvelope(snapshot)))
    expect(resolveQuotaGroupForModel(groups, 'gemini-4-neon-high')?.group).toBe(groups[0])
    expect(resolveQuotaGroupForModel(groups, 'claude-sonnet-5-5-high')?.group).toBe(groups[1])
  })

  it('groupedQuotas is upstream-driven and resolveQuotaGroupForModel matches across 4 tiers', () => {
    const withArgon = groupedQuotas({
      status: 'ok',
      updatedAt: new Date().toISOString(),
      groups: [
        {
          id: 'grp_gemini',
          name: 'Gemini Models',
          buckets: [{ name: '5h', window: '5h', remainingPct: 80, disabled: false }],
        },
        {
          id: 'grp_argon',
          name: 'Gemini 4 Argon',
          buckets: [{ name: '5h', window: '5h', remainingPct: 30, disabled: false }],
        },
        { name: 'Vela Experimental', buckets: [{ name: '5h', window: '5h', remainingPct: 45, disabled: false }] },
        { name: 'Empty Group', buckets: [] },
      ],
    })
    expect(withArgon.map((g) => g.name)).toEqual([
      'Gemini Models',
      'Gemini 4 Argon',
      'Vela Experimental',
      'Empty Group',
    ])
    expect(resolveQuotaGroupForModel(withArgon, 'gemini-4-argon')).toMatchObject({
      matchKind: 'specific',
      group: { name: 'Gemini 4 Argon' },
    })
    expect(resolveQuotaGroupForModel(withArgon, 'gemini-4-neon')).toMatchObject({
      matchKind: 'family-fallback',
      group: { name: 'Gemini Models' },
    })
    expect(resolveQuotaGroupForModel(withArgon, 'vela-2-pro')?.group.name).toBe('Vela Experimental')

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

    expect(matchSettingsNamespace([{ ns: 'include:llm-antigravity-acp', revision: 2 }])?.ns).toBe(
      'include:llm-antigravity-acp',
    )
    expect(matchSettingsNamespace([{ ns: 'llm-antigravity-acp', revision: 1 }])?.ns).toBe('llm-antigravity-acp')
    expect(matchSettingsNamespace([{ ns: 'custom:row', revision: 3 }])).toBeUndefined()
  })
})
