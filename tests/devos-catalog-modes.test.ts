import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CatalogStore } from '../src/session/catalog-store.js'
import { PROVIDER_ID } from '../src/shared/rpc-contract.js'
import { linkTestFile } from './helpers/link-test-file.js'
import { createTempDirTracker } from './helpers/session-fixtures.js'

const dirs = createTempDirTracker()
afterEach(() => dirs.cleanup())
const a = { id: 'alice', authKind: 'oauth', revision: 0 }
const b = { ...a, id: 'bob' }
const carbon = 'gemini-4-carbon'
const cli = [{ id: 'cli-only', name: 'CLI', tiers: ['low'] }]
const legacy = {
  format: 4,
  accountId: `${a.id}::cli`,
  acpVersion: '1.5.2',
  models: [
    {
      id: carbon,
      name: 'Carbon',
      contextWindow: 1_048_576,
      thoughtLevel: {
        configId: 'thought_level',
        currentValue: 'high',
        options: [
          { value: 'high', name: 'High' },
          { value: 'low', name: 'Low' },
          { value: '', name: 'Invalid' },
        ],
      },
    },
    { id: 'other', name: 'Other', contextWindow: 64_000 },
  ],
}

// Воспроизводим путь DevOS 1.2.13 независимо от реализации импортёра.
function legacyFile(dir: string, accountId = legacy.accountId, version = legacy.acpVersion): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([accountId, version]))
    .digest('hex')
  mkdirSync(join(dir, 'catalogs'), { recursive: true })
  return join(dir, 'catalogs', `${hash}.json`)
}

// Получаем полный список без зависимости от языка отображаемых имён.
async function ids(store: CatalogStore): Promise<string[]> {
  return (await store.listAllModels()).map((model) => model.id)
}

describe('Каталог моделей ACP и CLI', () => {
  it('в ACP не запускает agy models даже без кэша, при запросе неизвестной модели или сокращении каталога', async () => {
    const loadCliModels = vi.fn(async () => cli)
    const store = new CatalogStore({ modelQuotaMode: 'acp', loadCliModels })
    store.selectAccount(a)
    expect(await store.listVisibleModels()).toEqual([])
    expect((await store.resolveModel(PROVIDER_ID, 'unknown')).name).toBe('unknown')
    await store.refreshCliModels(true)
    store.observeAvailableModels({ availableModels: [{ modelId: carbon }, { modelId: 'other' }] })
    store.observeConfigOptions([
      {
        id: 'model',
        category: 'model',
        name: 'Model',
        type: 'select',
        currentValue: carbon,
        options: [{ value: carbon, name: 'Carbon' }],
      },
    ])
    expect(store.shrinkDetected).toBe(true)
    expect(await ids(store)).toEqual([carbon, 'other'])
    expect(loadCliModels).not.toHaveBeenCalled()
  })

  it('переключает режимы без запроса и уведомления, после явной сверки CLI сохраняет данные ACP', async () => {
    const loadCliModels = vi.fn(async () => cli)
    const onCatalogChanged = vi.fn()
    const store = new CatalogStore({ modelQuotaMode: 'acp', loadCliModels, onCatalogChanged })
    store.selectAccount(a)
    store.observeAvailableModels({ availableModels: [{ modelId: `${carbon}-high` }] })
    store.noteContextWindow(carbon, 77_777)
    onCatalogChanged.mockClear()
    store.setModelQuotaMode('cli')
    expect(onCatalogChanged).not.toHaveBeenCalled()
    expect(loadCliModels).not.toHaveBeenCalled()
    expect(await ids(store)).toEqual([carbon, 'cli-only'])
    store.setModelQuotaMode('cli')
    expect(await ids(store)).toEqual([carbon, 'cli-only'])
    expect(loadCliModels).toHaveBeenCalledTimes(1)
    await store.refreshCliModels(true)
    expect(await ids(store)).toEqual(['cli-only'])
    onCatalogChanged.mockClear()
    store.setModelQuotaMode('acp')
    expect(await ids(store)).toEqual([carbon])
    expect((await store.resolveModel(PROVIDER_ID, 'cli-only')).reasoning).toBeUndefined()
    const model = await store.resolveModel(PROVIDER_ID, carbon)
    expect(model.context?.contextWindow).toBe(77_777)
    expect(model.reasoning?.efforts.map((e) => String(e.id))).toEqual(['high'])
    expect(loadCliModels).toHaveBeenCalledTimes(2)
    expect(onCatalogChanged).not.toHaveBeenCalled()
  })

  it('отменяет текущий CLI и ожидающий его force, не принимает поздний ответ после CLI → ACP → CLI', async () => {
    const late = Promise.withResolvers<typeof cli>()
    const loadCliModels = vi.fn((_force?: boolean, _signal?: AbortSignal) => late.promise)
    const onCatalogChanged = vi.fn()
    const store = new CatalogStore({ loadCliModels, onCatalogChanged })
    const passive = store.refreshCliModels(false)
    const forced = store.refreshCliModels(true)
    store.setModelQuotaMode('acp')
    expect(loadCliModels.mock.calls[0]?.[1]?.aborted).toBe(true)
    store.setModelQuotaMode('cli')
    late.resolve(cli)
    await Promise.all([passive, forced])
    expect(await store.listCachedModels()).toEqual([])
    expect(loadCliModels).toHaveBeenCalledTimes(1)
    expect(onCatalogChanged).not.toHaveBeenCalled()
  })

  it('не выдаёт запоздалый результат другой карточке и не возвращает новой модели старому запросу', async () => {
    const entered = Promise.withResolvers<void>()
    const late = Promise.withResolvers<typeof cli>()
    const loadCliModels = vi
      .fn(async () => cli)
      .mockImplementationOnce(() => {
        entered.resolve()
        return late.promise
      })
    const store = new CatalogStore({ modelQuotaMode: 'cli', loadCliModels })
    store.selectAccount(a)
    const pending = store.listVisibleModels()
    await entered.promise
    store.selectAccount(b)
    expect(await ids(store)).toEqual(['cli-only'])
    late.resolve([{ id: 'alice-only', name: 'Alice', tiers: ['high'] }])
    expect(await pending).toEqual([])
    expect(await ids(store)).toEqual(['cli-only'])
    expect(loadCliModels).toHaveBeenCalledTimes(2)
  })

  it.each(['empty', 'failure', 'region-unavailable'])(
    'сохраняет последний результат при ошибке CLI: %s',
    async (kind) => {
      const loadCliModels = vi
        .fn(async () => cli)
        .mockImplementationOnce(async () => cli)
        .mockImplementationOnce(async () => {
          if (kind === 'empty') return []
          throw Object.assign(new Error('внутренний текст процесса'), { code: kind })
        })
      const store = new CatalogStore({ modelQuotaMode: 'cli', loadCliModels })
      await store.refreshCliModels(true)
      const failure = store.refreshCliModels(true)
      await expect(failure).rejects.toMatchObject({
        code: kind === 'region-unavailable' ? kind : 'cli-models-unavailable',
      })
      await expect(failure).rejects.not.toThrow('внутренний текст процесса')
      expect(store.cliRefreshError).toMatchObject({
        code: kind === 'region-unavailable' ? kind : 'cli-models-unavailable',
      })
      expect((await store.listCachedModels()).map((model) => model.id)).toEqual(['cli-only'])
      expect(await ids(store)).toEqual(['cli-only'])
      expect(loadCliModels).toHaveBeenCalledTimes(2)
      store.setModelQuotaMode('acp')
      expect(store.cliRefreshError).toBeUndefined()
    },
  )

  it('без активной карточки и при чтении кэша после сбоя не вызывает CLI повторно', async () => {
    const loadCliModels = vi.fn(async () => [])
    const store = new CatalogStore({ modelQuotaMode: 'cli', loadCliModels })
    store.selectAccount(undefined)
    expect(await ids(store)).toEqual([])
    store.selectAccount(a)
    await expect(store.refreshCliModels(true)).rejects.toMatchObject({ code: 'cli-models-unavailable' })
    expect(await store.listCachedModels()).toEqual([])
    expect(await ids(store)).toEqual([])
    await store.resolveModel(PROVIDER_ID, 'unknown')
    expect(loadCliModels).toHaveBeenCalledTimes(1)
  })

  it('сообщает об отказе при первом автоматическом чтении и не переносит ошибку на другую карточку', async () => {
    const loadCliModels = vi.fn(async () => cli).mockResolvedValueOnce([])
    const store = new CatalogStore({ modelQuotaMode: 'cli', loadCliModels })
    store.selectAccount(a)
    expect(await ids(store)).toEqual([])
    expect(store.cliRefreshError).toMatchObject({ code: 'cli-models-unavailable' })
    store.selectAccount(b)
    expect(store.cliRefreshError).toBeUndefined()
    expect(await ids(store)).toEqual(['cli-only'])
    expect(loadCliModels).toHaveBeenCalledTimes(2)
  })

  it('при старте CLI дополняет кэш ACP, а после сбоя ждёт явного повтора', async () => {
    const cacheDir = dirs.create()
    const acp = new CatalogStore({ cacheDir, modelQuotaMode: 'acp' })
    acp.selectAccount(a)
    acp.observeAvailableModels({ availableModels: [{ modelId: carbon }] })
    await acp.flush()
    const loadCliModels = vi
      .fn(async () => cli)
      .mockRejectedValueOnce(Object.assign(new Error('внутренний текст процесса'), { code: 'region-unavailable' }))
    const store = new CatalogStore({ cacheDir, modelQuotaMode: 'cli', loadCliModels })
    store.selectAccount(a)
    expect(store.cliRefreshError).toBeUndefined()
    expect(await ids(store)).toEqual([carbon])
    expect(store.cliRefreshError).toMatchObject({ code: 'region-unavailable' })
    expect(store.cliRefreshError?.message).not.toContain('внутренний текст процесса')
    expect(loadCliModels).toHaveBeenCalledTimes(1)
    await Promise.all([store.listVisibleModels(), store.resolveModel(PROVIDER_ID, 'unknown')])
    expect(loadCliModels).toHaveBeenCalledTimes(1)
    await store.refreshCliModels(true)
    expect(store.cliRefreshError).toBeUndefined()
    expect(await ids(store)).toEqual(['cli-only'])
    store.setModelQuotaMode('acp')
    expect(await ids(store)).toEqual([carbon])
    store.setModelQuotaMode('cli')
    expect(await ids(store)).toEqual([carbon, 'cli-only'])
    expect(loadCliModels).toHaveBeenCalledTimes(3)
  })
})

describe('Кэш каталога DevOS', () => {
  it('после смены режима во время чтения диска не запускает CLI от имени ACP и заново видит старый снимок', async () => {
    const cacheDir = dirs.create()
    writeFileSync(legacyFile(cacheDir), JSON.stringify(legacy))
    const loadCliModels = vi.fn(async () => cli)
    const store = new CatalogStore({ cacheDir, modelQuotaMode: 'acp', loadCliModels })
    store.selectAccount(a)
    const pending = Promise.all([store.listAllModels(), store.resolveModel(PROVIDER_ID, carbon)])
    store.setModelQuotaMode('cli')
    await pending
    expect(loadCliModels).not.toHaveBeenCalled()
    expect(await ids(store)).toEqual(['cli-only'])
    store.setModelQuotaMode('acp')
    expect(await ids(store)).toEqual([carbon, 'other'])
    expect(loadCliModels).toHaveBeenCalledTimes(1)
  })

  it('читает снимок 1.2.13 только в ACP и только для активной карточки, не меняет оригинал', async () => {
    const cacheDir = dirs.create()
    const path = legacyFile(cacheDir)
    writeFileSync(path, JSON.stringify(legacy))
    const loadCliModels = vi.fn(async () => [])
    const store = new CatalogStore({
      cacheDir,
      modelQuotaMode: 'cli',
      readHiddenModels: () => ['other'],
      loadCliModels,
    })
    store.selectAccount(a)
    expect(await store.listCachedModels()).toEqual([])
    store.setModelQuotaMode('acp')
    expect(await ids(store)).toEqual([carbon, 'other'])
    expect((await store.listVisibleModels()).map((m) => m.id)).toEqual([carbon])
    const model = await store.resolveModel(PROVIDER_ID, carbon)
    expect(model.context?.contextWindow).toBe(786_432)
    expect(model.reasoning?.efforts.map((e) => String(e.id))).toEqual(['low', 'high'])
    expect(String(model.reasoning?.defaultEffort)).toBe('high')
    expect((await store.resolveModel(PROVIDER_ID, 'other')).context?.contextWindow).toBe(64_000)
    // Служебная проверка не заменяет выбранный пользователем уровень, пока тот доступен.
    store.observeConfigOptions(
      [
        {
          type: 'select',
          id: 'thought_level',
          category: 'thought_level',
          name: 'Thought Level',
          currentValue: 'low',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      { authoritative: false, modelId: carbon },
    )
    store.noteContextWindow(carbon, 512_000)
    await store.flush()
    expect(readFileSync(path, 'utf8')).toBe(JSON.stringify(legacy))
    store.selectAccount(b)
    expect(await ids(store)).toEqual([])
    store.selectAccount(a)
    const restored = await store.resolveModel(PROVIDER_ID, carbon)
    expect(restored.context?.contextWindow).toBe(512_000)
    expect(String(restored.reasoning?.defaultEffort)).toBe('high')
    expect(loadCliModels).not.toHaveBeenCalled()
  })

  it('не смешивает снимок 1.2.13 с подходящим современным кэшем', async () => {
    const cacheDir = dirs.create()
    writeFileSync(legacyFile(cacheDir), JSON.stringify(legacy))
    writeFileSync(
      join(cacheDir, 'catalog.json'),
      JSON.stringify({
        format: 3,
        scope: JSON.stringify([a.id, a.authKind, null]),
        models: [{ id: 'current', name: 'Current' }],
      }),
    )
    const store = new CatalogStore({ cacheDir, modelQuotaMode: 'acp' })
    store.selectAccount(a)
    expect(await ids(store)).toEqual(['current'])
    expect((await store.resolveModel(PROVIDER_ID, carbon)).reasoning).toBeUndefined()
  })

  it('не доверяет общему файлу, неверным путям, standalone, шлюзу, другой учётке и ложным полям', async () => {
    const cacheDir = dirs.create()
    writeFileSync(join(cacheDir, 'catalog.json'), JSON.stringify({ format: 3, models: legacy.models }))
    for (const target of [
      legacyFile(cacheDir, a.id),
      legacyFile(cacheDir, 'other::cli'),
      legacyFile(cacheDir, legacy.accountId, '1.6.0'),
    ]) {
      writeFileSync(target, JSON.stringify(legacy))
    }
    for (const fields of [
      undefined,
      { accountId: a.id },
      { accountId: 'other::cli' },
      { acpVersion: '1.6.0' },
      { format: 3 },
    ]) {
      if (fields) writeFileSync(legacyFile(cacheDir), JSON.stringify({ ...legacy, ...fields }))
      const store = new CatalogStore({ cacheDir, modelQuotaMode: 'acp' })
      store.selectAccount(a)
      expect(await ids(store)).toEqual([])
    }
    writeFileSync(legacyFile(cacheDir), JSON.stringify(legacy))
    const store = new CatalogStore({ cacheDir, modelQuotaMode: 'acp' })
    for (const account of [undefined, b, { ...a, authKind: 'gateway' }, { ...a, gatewayDigest: 'digest' }]) {
      store.selectAccount(account)
      expect(await ids(store)).toEqual([])
    }
  })

  it('отклоняет подмену файла и каталога ссылками', async () => {
    const outside = legacyFile(dirs.create())
    writeFileSync(outside, JSON.stringify(legacy))
    const linked = dirs.create()
    linkTestFile(outside, join(linked, 'catalogs'))
    const hardLinked = dirs.create()
    const another = legacyFile(dirs.create())
    writeFileSync(another, JSON.stringify(legacy))
    linkSync(another, legacyFile(hardLinked))
    for (const cacheDir of [linked, hardLinked]) {
      const store = new CatalogStore({ cacheDir, modelQuotaMode: 'acp' })
      store.selectAccount(a)
      expect(await ids(store)).toEqual([])
    }
  })

  it('не теряет свежие наблюдения A → B → A и не возрождает кэш после повторного входа', async () => {
    const cacheDir = dirs.create()
    const store = new CatalogStore({ cacheDir, modelQuotaMode: 'acp' })
    store.selectAccount(a)
    store.observeAvailableModels({ availableModels: [{ modelId: 'first' }] })
    store.noteContextWindow('first', 54_321)
    store.selectAccount(b)
    store.observeAvailableModels({ availableModels: [{ modelId: 'second' }] })
    store.selectAccount(a)
    expect(await ids(store)).toEqual(['first'])
    expect((await store.resolveModel(PROVIDER_ID, 'first')).context?.contextWindow).toBe(54_321)
    const relogin = { ...a, revision: 1 }
    store.selectAccount(relogin)
    expect(store.acceptsAccount(a)).toBe(false)
    expect(await ids(store)).toEqual([])
    store.selectAccount(b)
    expect(await ids(store)).toEqual(['second'])
    store.selectAccount(relogin)
    expect(await ids(store)).toEqual([])
    store.observeAvailableModels({ availableModels: [{ modelId: 'confirmed' }] })
    await store.flush()
    store.selectAccount(b)
    store.selectAccount(relogin)
    expect(await ids(store)).toEqual(['confirmed'])
  })
})
