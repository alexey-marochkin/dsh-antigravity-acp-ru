import { mkdtempDisposableSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { AccountsManager } from '../src/accounts/manager.js'
import { QuotaStore, type QuotaStoreOptions } from '../src/remote/quota-store.js'
import { AntigravityRemoteService } from '../src/remote/service.js'
import { fetchAgyModels, fetchAgyUsage, isRegionUnavailable } from '../src/runtime/agy-usage.js'
import type { CliRun, CliRunResult } from '../src/runtime/cli-runner.js'
import { isQuotaExhaustedError } from '../src/session/upstream-errors.js'
import { evaluateModelQuota } from '../src/shared/model-groups.js'
import { type ModelQuotaMode, parseQuotaSnapshot, type QuotaSnapshot } from '../src/shared/rpc-contract.js'

const profile = {
  id: 'a',
  alias: 'A',
  home: '/isolated/a/.native-cli',
  dir: '/isolated/a',
  revision: 1,
  authKind: 'oauth' as const,
}
const other = { ...profile, id: 'b', home: '/isolated/b', dir: '/isolated/b' }
const accounts = { active: () => profile, resolve: (id: string) => [profile, other].find((item) => item.id === id) }
const httpQuota: QuotaSnapshot = {
  status: 'ok',
  updatedAt: new Date().toISOString(),
  plan: 'HTTP',
  groups: [{ name: 'Gemini', models: ['gemini-test'], buckets: [{ name: '5h', remainingPct: 60, disabled: false }] }],
}
const cliResult = {
  exitCode: 0,
  stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { plan_name: 'CLI', groups: [] } } }),
  stderr: '',
}
const region =
  'Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.'

/** Изолированные заглушки обоих источников, без запуска процессов и обращения к сети. */
function fixture(options: Partial<QuotaStoreOptions> = {}) {
  const loadHttpQuota = vi.fn<NonNullable<QuotaStoreOptions['loadHttpQuota']>>().mockResolvedValue(httpQuota)
  const run = vi.fn<CliRun>().mockResolvedValue(cliResult)
  const resolveCli = vi.fn(() => ({ run, cliPath: 'mock-agy' }))
  const onQuotaUpdated = vi.fn()
  const store = new QuotaStore({
    accounts,
    modelQuotaMode: 'acp',
    loadHttpQuota,
    resolveCli,
    onQuotaUpdated,
    ...options,
  })
  return { store, loadHttpQuota, run, resolveCli, onQuotaUpdated }
}

describe('Раздельные источники квоты', () => {
  it('передаёт только HOME выбранного аккаунта и не ищет CLI в режиме ACP', async () => {
    const { store, loadHttpQuota, run, resolveCli } = fixture()
    expect(await store.read({ accountId: other.id })).toMatchObject({ plan: 'HTTP', accountId: other.id })
    expect(await store.read()).toMatchObject({ plan: 'HTTP', accountId: profile.id })
    expect(loadHttpQuota.mock.calls.map(([home]) => home)).toEqual([other.home, profile.home])
    store.setModelQuotaMode('acp')
    expect(await store.read({ mode: 'swr' })).toMatchObject({ plan: 'HTTP', stale: false, refreshing: false })
    expect(resolveCli).not.toHaveBeenCalled()
    store.setModelQuotaMode('cli')
    expect(await store.read()).toMatchObject({ status: 'ok', plan: 'CLI' })
    expect(run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ argv: ['mock-agy', 'usage', '--json'], homeDir: profile.home }),
    )
    expect(loadHttpQuota).toHaveBeenCalledTimes(2)
    const old = store.read({ mode: 'swr' })
    store.setModelQuotaMode('acp')
    store.setModelQuotaMode('cli')
    expect(await old).toMatchObject({ stale: true, groups: [] })
    expect(await store.read({ mode: 'swr' })).toMatchObject({ status: 'loading', groups: [] })
    store.dispose()
  })

  it.each(['sync', 'swr'] as const)('не переключает источник при отсутствии клиента (%s)', async (mode) => {
    const acp = fixture({ loadHttpQuota: undefined })
    expect(await acp.store.read({ mode })).toMatchObject({ status: 'error', error: { code: 'request-failed' } })
    expect(acp.resolveCli).not.toHaveBeenCalled()
    const cli = fixture({ modelQuotaMode: 'cli', resolveCli: () => undefined })
    expect(await cli.store.read({ mode })).toMatchObject({ status: 'error', error: { code: 'cli-missing' } })
    expect(cli.loadHttpQuota).not.toHaveBeenCalled()
    acp.store.dispose()
    cli.store.dispose()
  })

  it('не переносит старые показатели при смене рабочего HOME одной карточки', async () => {
    const card = { ...profile }
    const { store, loadHttpQuota, onQuotaUpdated } = fixture({ accounts: { active: () => card, resolve: () => card } })
    await store.read()
    card.home = card.dir
    const delayed = Promise.withResolvers<QuotaSnapshot>()
    loadHttpQuota.mockReturnValueOnce(delayed.promise)
    expect(await store.read({ mode: 'swr' })).toMatchObject({ status: 'loading', groups: [] })
    const reading = store.read()
    delayed.reject(new Error('timeout'))
    expect(await reading).toMatchObject({ status: 'error', groups: [] })
    expect(onQuotaUpdated).toHaveBeenLastCalledWith(card.id, expect.objectContaining({ status: 'error', groups: [] }))
    expect(loadHttpQuota.mock.calls.map(([home]) => home)).toEqual([profile.home, profile.dir])
    store.dispose()
  })

  it.each([{ home: '' }, { id: 'system' }, { system: true }])(
    'не использует системную карточку или пустой HOME: %o',
    async (invalid) => {
      const card = { ...profile, ...invalid }
      const { store, resolveCli, loadHttpQuota } = fixture({ accounts: { active: () => card, resolve: () => card } })
      expect((await store.read()).error?.code).toBe('account-missing')
      store.setModelQuotaMode('cli')
      expect((await store.read({ mode: 'swr' })).error?.code).toBe('account-missing')
      expect(resolveCli).not.toHaveBeenCalled()
      expect(loadHttpQuota).not.toHaveBeenCalled()
      store.dispose()
    },
  )

  it.each([{ authKind: 'gateway' as const }, { gatewayDigest: 'digest' }, { gatewayHost: 'gw.invalid' }])(
    'не опрашивает шлюз ни в одном режиме: %o',
    async (gateway) => {
      const card = { ...profile, ...gateway }
      const { store, resolveCli, loadHttpQuota } = fixture({ accounts: { active: () => card, resolve: () => card } })
      for (const mode of ['acp', 'cli'] as const) {
        store.setModelQuotaMode(mode)
        expect((await store.read()).error?.code).toBe('gateway-unsupported')
        expect((await store.read({ accountId: card.id, mode: 'swr' })).error?.code).toBe('gateway-unsupported')
      }
      expect(resolveCli).not.toHaveBeenCalled()
      expect(loadHttpQuota).not.toHaveBeenCalled()
      store.dispose()
    },
  )

  it('не повторяет запрос после превращения профиля в шлюз во время обновления', async () => {
    const card = { ...profile, gatewayDigest: '' }
    const { store, loadHttpQuota, onQuotaUpdated } = fixture({ accounts: { active: () => card, resolve: () => card } })
    const delayed = Promise.withResolvers<QuotaSnapshot>()
    loadHttpQuota.mockReturnValueOnce(delayed.promise)
    await store.read({ mode: 'swr' })
    await store.read({ mode: 'swr', force: true })
    const forced = store.read({ force: true })
    card.gatewayDigest = 'gateway'
    card.revision++
    delayed.resolve(httpQuota)
    expect(await forced).toMatchObject({ groups: [], error: { code: 'gateway-unsupported' } })
    expect(loadHttpQuota).toHaveBeenCalledTimes(1)
    expect(onQuotaUpdated).not.toHaveBeenCalled()
    store.dispose()
  })

  it('отменяет зависшие HTTP-чтения и очередь принудительного обновления без запуска CLI', async () => {
    const { store, loadHttpQuota, resolveCli, onQuotaUpdated } = fixture()
    const delayed = Promise.withResolvers<QuotaSnapshot>()
    loadHttpQuota.mockReturnValueOnce(delayed.promise)
    const pending = Promise.all([store.read(), store.read({ force: true })])
    await store.read({ mode: 'swr', force: true })
    store.setModelQuotaMode('cli')
    expect(loadHttpQuota.mock.calls[0]?.[1].aborted).toBe(true)
    for (const result of await pending) expect(result).toMatchObject({ status: 'error', stale: true, groups: [] })
    expect(resolveCli).not.toHaveBeenCalled()
    expect(onQuotaUpdated).not.toHaveBeenCalled()
    expect(await store.read()).toMatchObject({ plan: 'CLI' })
    delayed.resolve(httpQuota)
    expect(await store.read({ mode: 'swr' })).toMatchObject({ plan: 'CLI', stale: false })
    expect(onQuotaUpdated).toHaveBeenCalledTimes(1)
    store.dispose()
  })

  it('запоздалый отказ CLI не появляется после перехода на ACP', async () => {
    const { store, loadHttpQuota, resolveCli, run, onQuotaUpdated } = fixture({ modelQuotaMode: 'cli' })
    const delayed = Promise.withResolvers<CliRunResult>()
    run.mockReturnValueOnce(delayed.promise)
    await store.read({ mode: 'swr' })
    await store.read({ mode: 'swr', force: true })
    const count = resolveCli.mock.calls.length
    store.setModelQuotaMode('acp')
    expect(run.mock.calls[0]?.[0].signal?.aborted).toBe(true)
    delayed.resolve({ exitCode: 1, stdout: '', stderr: region })
    expect(await store.read()).toMatchObject({ status: 'ok', plan: 'HTTP' })
    expect(resolveCli).toHaveBeenCalledTimes(count)
    expect(loadHttpQuota).toHaveBeenCalledTimes(1)
    expect(onQuotaUpdated).toHaveBeenCalledExactlyOnceWith(profile.id, expect.objectContaining({ plan: 'HTTP' }))
    store.dispose()
  })

  it('региональный отказ CLI не вызывает HTTP и не выдаёт предыдущие показатели за свежие', async () => {
    const { store, run, loadHttpQuota } = fixture({ modelQuotaMode: 'cli' })
    run.mockResolvedValueOnce({
      ...cliResult,
      stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: httpQuota.groups } } }),
    })
    run.mockResolvedValueOnce({ exitCode: 1, stderr: region, stdout: '' })
    await store.read()
    expect(await store.read({ force: true })).toMatchObject({
      status: 'error',
      groups: [],
      error: { code: 'region-unavailable' },
    })
    expect(await store.read({ mode: 'swr' })).toMatchObject({
      status: 'error',
      stale: true,
      groups: [{ name: 'Gemini' }],
      error: { code: 'region-unavailable' },
    })
    expect(loadHttpQuota).not.toHaveBeenCalled()
    store.dispose()
  })

  it('оставляет старые показатели с ошибкой только в SWR и событиях, не для автосмены', async () => {
    const { store, resolveCli, loadHttpQuota, onQuotaUpdated } = fixture()
    await store.read()
    loadHttpQuota.mockRejectedValueOnce(new Error('timeout'))
    const reading = store.read({ force: true })
    expect(await store.read({ mode: 'swr' })).toMatchObject({ plan: 'HTTP', refreshing: true })
    expect(await reading).toMatchObject({ status: 'error', groups: [] })
    const stale = await store.read({ mode: 'swr' })
    expect(stale).toMatchObject({
      status: 'error',
      stale: true,
      refreshing: false,
      groups: httpQuota.groups,
      error: { code: 'request-failed' },
    })
    expect(onQuotaUpdated).toHaveBeenLastCalledWith(profile.id, stale)
    expect(evaluateModelQuota(stale, 'gemini-test')).toBeUndefined()
    expect(loadHttpQuota).toHaveBeenCalledTimes(2)
    expect(resolveCli).not.toHaveBeenCalled()
    await store.read({ force: true })
    expect(await store.read({ mode: 'swr' })).toMatchObject({ status: 'ok', stale: false })
    store.dispose()
  })

  it('при отказе во входе убирает старые проценты из события, SWR и диска', async () => {
    using cache = mkdtempDisposableSync(join(tmpdir(), 'devos-quota-rejected-'))
    const disk = () => JSON.parse(readFileSync(join(cache.path, 'quota-snapshots.json'), 'utf8'))
    const { store, loadHttpQuota, onQuotaUpdated } = fixture({ cacheDir: cache.path })
    try {
      await store.read()
      await vi.waitFor(() => expect(disk().entries.a.snapshot.plan).toBe('HTTP'))
      loadHttpQuota.mockResolvedValueOnce({
        status: 'error',
        groups: [],
        updatedAt: new Date().toISOString(),
        error: { code: 'token-missing', messageKey: 'rpc.quota.acpOwner', message: 'Отказ' },
      })
      await store.read({ force: true })
      const denied = await store.read({ mode: 'swr' })
      expect(denied).toMatchObject({ status: 'error', groups: [], stale: false })
      expect(onQuotaUpdated).toHaveBeenLastCalledWith(profile.id, denied)
      await vi.waitFor(() => expect(disk().entries).toEqual({}))
      loadHttpQuota.mockRejectedValueOnce(new Error('timeout'))
      await store.read({ force: true })
      expect((await store.read({ mode: 'swr' })).groups).toEqual([])
    } finally {
      store.dispose()
    }
  })

  it('восстанавливает диск только для исходного режима и очищает его при переключении', async () => {
    using cache = mkdtempDisposableSync(join(tmpdir(), 'devos-quota-mode-'))
    const disk = () => JSON.parse(readFileSync(join(cache.path, 'quota-snapshots.json'), 'utf8'))
    const first = fixture({ cacheDir: cache.path })
    await first.store.read()
    await vi.waitFor(() => expect(disk().entries.a.snapshot.plan).toBe('HTTP'))
    first.store.dispose()
    const acp = fixture({ cacheDir: cache.path })
    acp.loadHttpQuota.mockReturnValueOnce(Promise.withResolvers<QuotaSnapshot>().promise)
    expect(await acp.store.read({ mode: 'swr' })).toMatchObject({ plan: 'HTTP', stale: true, refreshing: true })
    acp.store.dispose()
    const cli = fixture({ cacheDir: cache.path, modelQuotaMode: 'cli' })
    cli.run.mockReturnValueOnce(Promise.withResolvers<CliRunResult>().promise)
    expect(await cli.store.read({ mode: 'swr' })).toMatchObject({ status: 'loading', groups: [] })
    cli.store.setModelQuotaMode('acp')
    await vi.waitFor(() => expect(disk().entries).toEqual({}))
    cli.store.dispose()
  })

  it('инвалидирует все квоты и каталог через RPC и снимает подписку при выгрузке', async () => {
    let change!: (mode: ModelQuotaMode) => void
    let service!: AntigravityRemoteService
    const release = vi.fn()
    const scope = new Context().plugin((ctx) => {
      service = new AntigravityRemoteService(ctx, {
        accounts: { ...accounts, subscribe: () => vi.fn() } as unknown as AccountsManager,
        modelQuotaMode: 'acp',
        loadHttpQuota: async () => httpQuota,
        bindModelQuotaMode: (callback) => {
          change = callback
          return release
        },
        listModels: async () => ({ status: 'ok', models: [] }),
        installCli: async () => ({ installed: false, message: 'unused' }),
      })
    })
    await scope
    try {
      expect((await service.readQuota()).plan).toBe('HTTP')
      const stream = service.watchEvents()
      const first = stream.next()
      change('acp')
      change('cli')
      expect((await first).value).toEqual({ kind: 'quota-invalidated', timestamp: expect.any(Number) })
      expect((await stream.next()).value).toEqual({ kind: 'models-changed', timestamp: expect.any(Number) })
      expect((await service.readQuota()).error?.code).toBe('cli-missing')
      expect((await stream.next()).value).toMatchObject({ kind: 'quota-updated', accountId: profile.id })
      await stream.return()
    } finally {
      await scope.dispose()
    }
    expect(release).toHaveBeenCalledTimes(1)
  })
})

describe('Региональная недоступность Antigravity', () => {
  it.each(['stderr', 'stdout', 'json', 'throw'])(
    'отделяет отказ по региону от исчерпания квоты и потери входа: %s',
    async (channel) => {
      const run: CliRun = async () => {
        if (channel === 'throw') throw new Error(region)
        return {
          exitCode: 1,
          stderr: channel === 'stderr' ? region : '',
          stdout: channel === 'json' ? JSON.stringify({ error: region }) : channel === 'stdout' ? region : '',
        }
      }
      const quota = parseQuotaSnapshot(await fetchAgyUsage(run, 'mock-agy'))
      expect(quota).toMatchObject({
        status: 'error',
        groups: [],
        error: {
          code: 'region-unavailable',
          message: 'Google сообщил, что запрос квоты недоступен в текущем регионе.',
          messageKey: 'rpc.quota.regionUnavailable',
        },
      })
      expect(isQuotaExhaustedError(quota.error)).toBe(false)
      await expect(fetchAgyModels(run, 'mock-agy')).rejects.toMatchObject({
        code: 'region-unavailable',
        message: 'rpc.quota.regionUnavailable',
      })
    },
  )

  it.each(['Error: Eligibility check failed', 'HTTP 429: Rate limit exceeded', 'Authentication required'])(
    'не угадывает регион: %s',
    (message) => {
      expect(isRegionUnavailable(message)).toBe(false)
    },
  )
})
