import { describe, expect, it, vi } from 'vitest'
import { AccountQuotaFailover } from '../src/accounts/failover.js'
import type { AccountsSnapshot } from '../src/accounts/manager.js'
import { QUOTA_CACHE_MS } from '../src/runtime/agy-usage.js'
import type { AccountView, QuotaBucket, QuotaSnapshot } from '../src/shared/rpc-contract.js'

const model = 'gemini-4-neon-high'
const request = { failedAccountId: 'a', model }

/** Подставляет данные agy usage без запуска процесса, чтения настроек и авторизации. */
function quota(...limits: Array<number | Partial<QuotaBucket>>): QuotaSnapshot {
  return {
    status: 'ok',
    updatedAt: new Date().toISOString(),
    groups: [
      {
        name: 'Gemini Models',
        buckets: limits.map((limit, index) => ({
          name: `window-${index}`,
          disabled: false,
          ...(typeof limit === 'number' ? { remainingPct: limit } : limit),
        })),
      },
    ],
  }
}

/** Имитирует снимки AccountsManager и синхронное переключение без настоящих профилей. */
function fixture(ids: string[], read: (id: string) => Promise<QuotaSnapshot>) {
  let activeAccountId = 'a'
  const rows = new Map(
    ids.map((id) => [
      id,
      {
        id,
        alias: `Профиль ${id}`,
        ready: true,
        active: id === 'a',
        createdAt: 1,
        authKind: 'oauth',
      } as AccountView,
    ]),
  )
  const revisions = new Map<string, number>()
  const snapshot = (): AccountsSnapshot => ({
    activeAccountId,
    accounts: [...rows.values()].map((row) => ({ ...row, active: row.id === activeAccountId })),
    auth: { phase: 'idle' },
  })
  const activate = vi.fn((id: string) => {
    activeAccountId = id
    return { snapshot: snapshot(), message: '' }
  })
  const resolve = (id: string) => {
    const row = rows.get(id)
    return row && { ...row, revision: revisions.get(id) ?? 0, dir: `/test/${id}`, home: `/test/${id}` }
  }
  const fetchQuota = vi.fn(read)
  const invalidateQuotaCache = vi.fn()
  const engine = new AccountQuotaFailover({
    accounts: { snapshot, activate, resolve },
    fetchQuota,
    invalidateQuotaCache,
  })
  return { rows, revisions, activate, fetchQuota, invalidateQuotaCache, engine }
}

describe('Переключение управляемых аккаунтов по квоте', () => {
  it('выбирает максимальный минимум по окнам модели, затем среднее; не возвращается к уже испробованным', async () => {
    const profiles: Record<string, QuotaSnapshot> = {
      b: quota(95, 10),
      c: quota(70, 80),
      d: quota({ remainingFraction: 0.7 }, 90),
      e: quota(0, 100),
    }
    const h = fixture(['a', ...Object.keys(profiles)], async (id) => profiles[id]!)
    expect(await h.engine.failover({ ...request, failedAccountId: 'a::cli' })).toMatchObject({
      fromAccountId: 'a',
      toAccountId: 'd',
      toAlias: 'Профиль d',
      remainingPct: 70,
      coalesced: false,
    })
    expect(h.invalidateQuotaCache).toHaveBeenCalledWith('a')
    expect(h.fetchQuota.mock.calls).toEqual(['b', 'c', 'd', 'e'].map((id) => [id, { force: true }]))
    expect(
      await h.engine.failover({ failedAccountId: 'd', model, excludeAccountIds: new Set(['a::cli', 'c']) }),
    ).toMatchObject({ toAccountId: 'b', remainingPct: 10 })
    expect(h.activate.mock.calls).toEqual([['d'], ['b']])
    expect(h.fetchQuota).toHaveBeenCalledTimes(6)
  })

  it('предпочитает явную группу модели, не переносит остаток другой группы или модели', async () => {
    const wrong = quota(100)
    wrong.groups[0]!.models = ['gemini-4-argon']
    const best = quota(0)
    best.groups.push({ ...quota(51).groups[0]!, name: 'Общий пул', models: ['gemini-4-neon'] })
    const foreign = quota(100)
    foreign.groups[0]!.name = 'Claude and GPT models'
    const h = fixture(['a', 'b', 'c', 'd'], async (id) => (id === 'b' ? wrong : id === 'c' ? best : foreign))
    expect(await h.engine.failover(request)).toMatchObject({ toAccountId: 'c', remainingPct: 51 })
  })

  it('сравнивает счётчики как количества, не выдавая их за проценты', async () => {
    const h = fixture(['a', 'b', 'c'], async (id) => quota({ remainingAmount: id === 'b' ? 101 : 202 }))
    const switched = await h.engine.failover(request)
    expect(switched?.toAccountId).toBe('c')
    expect(switched?.remainingPct).toBeUndefined()
  })

  it('не выбирает профиль наугад при сбое, неактуальных данных или неизвестном остатке', async () => {
    const bad: QuotaSnapshot[] = [
      { ...quota(98), stale: true },
      { ...quota(98), refreshing: true },
      { ...quota(98), status: 'loading' },
      { ...quota(98), status: 'error', error: { code: 'request-failed', message: 'timeout' } },
      { ...quota(98), updatedAt: 'invalid' },
      { ...quota(98), updatedAt: new Date(Date.now() - QUOTA_CACHE_MS).toISOString() },
      { ...quota(98), updatedAt: new Date(Date.now() + 60_000).toISOString() },
      { ...quota(98), accountId: 'unrelated' },
      { ...quota(98), requestedModel: 'claude-sonnet-5-5' },
      quota(70, {}),
      quota(99, { remainingAmount: 0 }),
      quota({ disabled: true, remainingPct: 100 }),
      quota(0),
      quota(101),
      quota(Number.NaN),
      quota(),
    ]
    const h = fixture(['a', 'failure', ...bad.map((_, i) => String(i))], async (id) => {
      if (id === 'failure') throw new Error('Временный отказ')
      return bad[Number(id)]!
    })
    expect(await h.engine.failover(request)).toBeUndefined()
    expect(h.activate).not.toHaveBeenCalled()
  })

  it('не опрашивает шлюзы, system, неготовые и уже испробованные профили', async () => {
    const h = fixture(['a', 'gateway', 'system', 'primary', 'pending', 'tried', 'legacy'], async () => quota(100))
    h.rows.get('gateway')!.authKind = 'gateway'
    h.rows.get('pending')!.ready = false
    Object.assign(h.rows.get('legacy')!, { system: true })
    expect(await h.engine.failover({ ...request, excludeAccountIds: new Set(['tried::cli']) })).toBeUndefined()
    expect(h.fetchQuota).not.toHaveBeenCalled()
    expect(h.activate).not.toHaveBeenCalled()
  })

  it('без установленного изолированного OAuth-источника не начинает переключение', async () => {
    const h = fixture(['a', 'b'], async () => quota(100))
    expect(await h.engine.failover({ model })).toBeUndefined()
    h.rows.get('a')!.authKind = 'gateway'
    expect(await h.engine.failover(request)).toBeUndefined()
    expect(h.fetchQuota).not.toHaveBeenCalled()
    expect(h.activate).not.toHaveBeenCalled()
  })

  it('при одновременных отказах запрашивает квоты и активирует подходящий аккаунт один раз', async () => {
    const h = fixture(['a', 'b', 'c'], async (id) => quota(id === 'b' ? 40 : 90))
    const results = await Promise.all([h.engine.failover(request), h.engine.failover(request)])
    expect(results).toMatchObject([
      { toAccountId: 'c', coalesced: false },
      { toAccountId: 'c', coalesced: true },
    ])
    expect(h.fetchQuota).toHaveBeenCalledTimes(2)
    expect(h.activate).toHaveBeenCalledTimes(1)
  })

  it('отмена одного чата не прерывает общий опрос для другого', async () => {
    const controller = new AbortController()
    const reading = Promise.withResolvers<QuotaSnapshot>()
    const h = fixture(['a', 'b'], () => reading.promise)
    const first = h.engine.failover({ ...request, signal: controller.signal })
    const second = h.engine.failover(request)
    controller.abort()
    expect(await first).toBeUndefined()
    reading.resolve(quota(37))
    expect(await second).toMatchObject({ toAccountId: 'b', remainingPct: 37 })
    expect(h.fetchQuota).toHaveBeenCalledTimes(1)
    expect(h.activate).toHaveBeenCalledTimes(1)
  })

  it('игнорирует результаты для удалённого, сменившего тип или повторно авторизованного профиля', async () => {
    const h = fixture(['a', 'b', 'c', 'd', 'e'], async (id) => {
      await Promise.resolve()
      if (id === 'b') h.rows.delete('b')
      if (id === 'c') h.revisions.set('c', 1)
      if (id === 'd') h.rows.get('d')!.authKind = 'gateway'
      return quota(id === 'e' ? 10 : 99)
    })
    expect(await h.engine.failover(request)).toMatchObject({ toAccountId: 'e' })
  })

  it('не отменяет ручной выбор шлюза во время опроса', async () => {
    const h = fixture(['a', 'b', 'gw'], async () => {
      h.activate('gw')
      return quota(99)
    })
    h.rows.get('gw')!.authKind = 'gateway'
    expect(await h.engine.failover(request)).toBeUndefined()
    expect(h.activate.mock.calls).toEqual([['gw']])
  })

  it('по отмене сразу прекращает ожидание; поздний снимок не активирует профиль', async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const reading = Promise.withResolvers<QuotaSnapshot>()
    const h = fixture(['a', 'b'], () => {
      started.resolve()
      return reading.promise
    })
    const pending = h.engine.failover({ ...request, signal: controller.signal })
    await started.promise
    controller.abort()
    expect(await pending).toBeUndefined()
    reading.resolve(quota(90))
    expect(await h.engine.failover({ ...request, signal: controller.signal })).toBeUndefined()
    expect(h.activate).not.toHaveBeenCalled()
    expect(h.fetchQuota).toHaveBeenCalledTimes(1)
  })
})
