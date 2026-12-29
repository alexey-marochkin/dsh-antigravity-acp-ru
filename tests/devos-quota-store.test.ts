import { describe, expect, it, vi } from 'vitest'
import { QuotaStore } from '../src/remote/quota-store.js'
import type { CliRun } from '../src/runtime/cli-runner.js'

const profile = { id: 'a', alias: 'A', home: '/test/a', dir: '/test/a', revision: 1, authKind: 'oauth' as const }
const request = { accountId: profile.id, mode: 'sync' as const, force: true }

/** Имитирует JSON-ответ официального CLI, не открывая ни процесс, ни хранилище аккаунтов. */
function usage(fraction: number) {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: { groups: [{ name: 'Gemini Models', buckets: [{ name: '5h', remaining_fraction: fraction }] }] },
      },
    }),
    stderr: '',
  }
}

/** Собирает хранилище только в памяти, как общий источник данных интерфейса и переключения. */
function fixture(run: CliRun) {
  const onQuotaUpdated = vi.fn()
  const store = new QuotaStore({
    accounts: { active: () => profile, resolve: (id) => (id === profile.id ? profile : undefined) },
    resolveCli: () => ({ run, cliPath: 'mock-agy' }),
    onQuotaUpdated,
  })
  return { store, onQuotaUpdated }
}

describe('Синхронный опрос QuotaStore перед автоматическим переключением', () => {
  it('обходит тёплый кэш и не подменяет ошибку старым положительным остатком', async () => {
    const run = vi
      .fn<CliRun>()
      .mockResolvedValueOnce(usage(1))
      .mockResolvedValueOnce(usage(0))
      .mockRejectedValueOnce(new Error('timeout'))
    const { store } = fixture(run)
    expect((await store.read()).groups[0]?.buckets[0]?.remainingPct).toBe(100)
    expect((await store.read(request)).groups[0]?.buckets[0]?.remainingPct).toBe(0)
    expect(await store.read(request)).toMatchObject({ status: 'error', groups: [] })
    expect(run).toHaveBeenCalledTimes(3)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ homeDir: profile.home }))
    store.dispose()
  })

  it.each(['invalidate', 'dispose'] as const)('не выдаёт запоздавший снимок за свежий после %s', async (action) => {
    const reading = Promise.withResolvers<ReturnType<typeof usage>>()
    const run = vi.fn(() => reading.promise)
    const { store, onQuotaUpdated } = fixture(run)
    const pending = Promise.all([store.read(), store.read(request), store.read(request)])
    if (action === 'invalidate') store.invalidate(profile.id)
    else store.dispose()
    reading.resolve(usage(1))
    for (const result of await pending) expect(result.stale).toBe(true)
    expect(run).toHaveBeenCalledTimes(1)
    expect(onQuotaUpdated).not.toHaveBeenCalled()
    store.dispose()
  })
})
