/**
 * CatalogStore（单一 Map 模型仓库）与 model-router（ACP 1.5+ 配置选择确认）单元测试。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentLink } from '../src/protocol/agent-link.js'
import { AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW, CatalogStore } from '../src/session/catalog-store.js'
import {
  AGY_ROUTING_ERROR,
  applySessionSelection,
  enforceDefaultAgentMode,
  selectionNeedsUpdate,
} from '../src/session/model-router.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeConfigOptions(
  currentModel: string,
  models: Array<{ value: string; name: string }>,
  thought?: { currentValue: string; values: string[] },
): SessionConfigOption[] {
  const out: SessionConfigOption[] = [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      category: 'model',
      currentValue: currentModel,
      options: models,
    },
  ]
  if (thought) {
    out.push({
      id: 'thought_level',
      name: 'Thought Level',
      type: 'select',
      category: 'thought_level',
      currentValue: thought.currentValue,
      options: thought.values.map((v) => ({ value: v, name: v.toUpperCase() })),
    })
  }
  return out
}

describe('CatalogStore unified single-Map architecture', () => {
  it('keeps ACP, CLI and disk metadata scoped by account and gateway configuration across restarts', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-scope-'))
    tempDirs.push(cacheDir)
    const original = { id: 'a', authKind: 'gateway', revision: 1, gatewayDigest: 'one' }
    const changed = { ...original, revision: 2, gatewayDigest: 'two' }
    let calls = 0
    const options = {
      cacheDir,
      loadCliModels: async () => {
        calls++
        return [{ id: 'new', name: 'New' }]
      },
    }
    const store = new CatalogStore(options)
    store.selectAccount(original)
    store.observeConfigOptions(
      makeConfigOptions('old', [{ value: 'old', name: 'Old' }], { currentValue: 'high', values: ['high'] }),
    )
    store.noteContextWindow('old', 123)
    await store.flush()
    const restored = new CatalogStore(options)
    restored.selectAccount({ ...original, revision: 0 })
    expect((await restored.listVisibleModels()).map((m) => m.id)).toEqual(['old'])
    expect(calls).toBe(0)
    store.selectAccount(changed)
    expect(store.acceptsAccount(original)).toBe(false)
    expect(store.acceptsAccount(changed)).toBe(true)
    expect((await store.listVisibleModels()).map((m) => m.id)).toEqual(['new'])
    const model = await store.resolveModel('antigravity-acp', 'old')
    expect(model.reasoning).toBeUndefined()
    expect(model.context?.contextWindow).not.toBe(123)
    for (const account of [changed, { ...original, id: 'b' }]) {
      const cold = new CatalogStore(options)
      cold.selectAccount(account)
      expect((await cold.listVisibleModels()).map((m) => m.id)).toEqual(['new'])
    }
    expect(calls).toBe(3)
  })

  it('discards an old in-flight CLI response and queued ACP save on gateway switch', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-race-'))
    tempDirs.push(cacheDir)
    const old = Promise.withResolvers<Array<{ id: string; name: string }>>()
    let calls = 0
    const store = new CatalogStore({
      cacheDir,
      loadCliModels: async () => (++calls === 1 ? old.promise : [{ id: 'new', name: 'New' }]),
    })
    store.selectAccount({ id: 'old' })
    const pending = store.refreshCliModels()
    store.observeAvailableModels({ availableModels: [{ modelId: 'old-acp' }] })
    store.selectAccount({ id: 'new' })
    await store.refreshCliModels()
    old.resolve([{ id: 'old-cli', name: 'Old' }])
    await pending
    await store.flush()
    expect((await store.listAllModels()).map((m) => m.id)).toEqual(['new'])
    const reloaded = new CatalogStore({ cacheDir })
    reloaded.selectAccount({ id: 'new' })
    expect(await reloaded.listAllModels()).toEqual([])
  })

  it('uses one model-specific source, including empty selectors, without borrowing defaults', async () => {
    const id = 'gemini-4-neon'
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-tier-'))
    tempDirs.push(cacheDir)
    const store = new CatalogStore({
      cacheDir,
      loadCliModels: async () => [{ id, name: 'Neon', tiers: ['low', 'medium', 'high', 'xhigh'] }],
    })
    const select = (values: string[]) =>
      store.observeConfigOptions(
        makeConfigOptions(id, [{ value: id, name: 'Neon' }], { currentValue: values[0] ?? '', values }),
      )
    const reasoning = async (model = id) => (await store.resolveModel('antigravity-acp', model)).reasoning
    await store.refreshCliModels(false)
    store.observeAvailableModels({ availableModels: ['low', 'high'].map((v) => ({ modelId: `${id}-${v}` })) })
    expect((await reasoning())?.efforts.map((e) => String(e.id))).toEqual(['low', 'high'])
    expect((await reasoning())?.defaultEffort).toBeUndefined()
    select(['xhigh'])
    expect(await reasoning('claude-sonnet-5-5')).toBeUndefined()
    select(['high'])
    expect((await reasoning())?.efforts.map((e) => String(e.id))).toEqual(['high'])
    select([])
    expect(await reasoning()).toBeUndefined()
    await store.flush()
    expect((await new CatalogStore({ cacheDir }).resolveModel('antigravity-acp', id)).reasoning).toBeUndefined()
    const fresh = new CatalogStore({ cacheDir, loadCliModels: async () => [{ id, name: 'Neon', tiers: ['medium'] }] })
    expect((await fresh.resolveModel('antigravity-acp', id)).reasoning?.efforts.map((e) => String(e.id))).toEqual([
      'medium',
    ])
  })
  it('merges ACP + CLI models, isolates per-model thought levels, respects hiddenModels, and caps contextWindow', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'agy-cat-'))
    tempDirs.push(cacheDir)

    let cliCalls = 0
    const store = new CatalogStore({
      cacheDir,
      readHiddenModels: () => ['claude-opus-4-6'],
      loadCliModels: async () => {
        cliCalls += 1
        return [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'medium', 'high', 'xhigh'] },
          { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', tiers: ['low', 'medium', 'high'] },
          { id: 'gemini-pro-orchestrator', name: 'Orchestrator', tiers: [] },
        ]
      },
    })

    // Observe ACP models + neon's thought_level (includes xhigh)
    store.observeConfigOptions(
      makeConfigOptions(
        'gemini-4-neon',
        [
          { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
        ],
        { currentValue: 'xhigh', values: ['low', 'medium', 'high', 'xhigh'] },
      ),
    )
    store.noteContextWindow('gemini-4-neon', 1_048_576)
    await store.flush()

    // listAllModels returns unfiltered union (ACP + CLI-only orchestrator); listVisibleModels filters hiddenModels
    const all = await store.listAllModels()
    expect(all.map((m) => m.id)).toEqual(['gemini-4-neon', 'claude-opus-4-6', 'gemini-pro-orchestrator'])
    const visible = await store.listVisibleModels()
    expect(visible.map((m) => m.id)).toEqual(['gemini-4-neon', 'gemini-pro-orchestrator'])
    expect(cliCalls).toBe(1)

    // Context window is capped at the model-family effective ceiling (Gemini 786,432 under agy 1.5.32+ OVERRIDE=100%)
    const neon = await store.resolveModel('antigravity-acp', 'gemini-4-neon')
    expect(neon.context?.contextWindow).toBe(AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW)
    expect(neon.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(neon.reasoning?.defaultEffort?.toString()).toBe('xhigh')

    // Claude does NOT inherit neon's xhigh; orchestrator with tiers=[] has NO reasoning
    const claude = await store.resolveModel('antigravity-acp', 'claude-opus-4-6')
    expect(claude.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'medium', 'high'])
    const orch = await store.resolveModel('antigravity-acp', 'gemini-pro-orchestrator')
    expect(orch.reasoning).toBeUndefined()

    // clearCliModels invalidates CLI entries/tiers without losing ACP entries or contextWindows
    store.clearCliModels()
    const reloaded = new CatalogStore({ cacheDir })
    const diskModels = await reloaded.listAllModels()
    expect(diskModels.map((m) => m.id)).toEqual(['gemini-4-neon', 'claude-opus-4-6'])
    const diskNeon = await reloaded.resolveModel('antigravity-acp', 'gemini-4-neon')
    expect(diskNeon.context?.contextWindow).toBe(AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW)
    expect(diskNeon.reasoning?.efforts.map((e) => e.id.toString())).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  it('prevents stale CLI refresh after clearCliModels epoch bump and prunes retired ACP models on forced refresh', async () => {
    let resolveFirst!: (rows: Array<{ id: string; name: string; tiers?: string[] }>) => void
    let call = 0
    const store = new CatalogStore({
      loadCliModels: async () => {
        call += 1
        if (call === 1) {
          return await new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        return [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['medium', 'high'] }]
      },
    })

    store.observeConfigOptions(
      makeConfigOptions('retired-model', [
        { value: 'retired-model', name: 'Retired' },
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      ]),
    )

    const staleRefresh = store.refreshCliModels(false)
    store.clearCliModels()
    resolveFirst([{ id: 'stale-account-model', name: 'Stale' }])
    await staleRefresh

    // Force refresh loads new account's CLI list and prunes retired-model from ACP cache
    await store.refreshCliModels(true)
    const models = await store.listAllModels()
    expect(models.map((m) => m.id)).toEqual(['gemini-4-neon'])
  })

  it('drops malformed disk cache entries (empty model name or invalid thoughtLevel options) and honors AbortSignal in resolveModel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-cat-bad-'))
    tempDirs.push(dir)
    writeFileSync(
      join(dir, 'catalog.json'),
      JSON.stringify({
        format: 3,
        models: [
          { id: 'bad-empty-name', name: '   ' },
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        ],
        thoughtLevel: {
          configId: 'thought_level',
          currentValue: 'high',
          options: [
            { value: '', name: 'EmptyId' },
            { value: 'bad-desc', name: 'BadDesc', description: 123 },
            { value: 'high', name: 'High' },
          ],
        },
        modelThoughtLevels: {
          'gemini-4-neon': {
            configId: 'thought_level',
            currentValue: 'bad-id',
            options: [{ value: '', name: '' }],
          },
        },
      }),
      'utf8',
    )

    const store = new CatalogStore({ cacheDir: dir })
    const all = await store.listAllModels()
    expect(all.map((m) => m.id)).toEqual(['gemini-4-neon'])
    const resolved = await store.resolveModel('antigravity-acp', 'gemini-4-neon')
    expect(resolved.name).toBe('Gemini 4 Neon')
    expect(resolved.reasoning).toBeUndefined()

    // resolveModel 必须及时响应 AbortSignal 并取消底层 loadCliModels
    let childAborted = false
    const slowStore = new CatalogStore({
      loadCliModels: (_force, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              childAborted = true
              reject(new Error('aborted'))
            },
            { once: true },
          )
        }),
    })
    const ac = new AbortController()
    const pending = slowStore.resolveModel('antigravity-acp', 'gemini-4-neon', ac.signal)
    setTimeout(() => ac.abort(new Error('user cancelled')), 20)
    await expect(pending).rejects.toSatisfy((err: unknown) => err instanceof LlmError && err.code === 'ABORTED')
    expect(childAborted).toBe(true)
  })
})

describe('model-router selection confirmation & default mode enforcement', () => {
  it('rejects empty setConfigOption response with MODEL_SELECTION_MISMATCH per ACP SDK contract', async () => {
    const initial = makeConfigOptions(
      'gemini-3-flash',
      [
        { value: 'gemini-3-flash', name: 'Flash' },
        { value: 'gemini-4-neon', name: 'Neon' },
      ],
      { currentValue: 'medium', values: ['low', 'medium', 'high'] },
    )
    const link = {
      async setConfigOption() {
        return {}
      },
    } as unknown as AgentLink

    await expect(
      applySessionSelection({
        link,
        sessionId: 's-1',
        configOptions: initial,
        model: 'gemini-4-neon',
        effort: 'high',
      }),
    ).rejects.toMatchObject({ code: AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH })
  })

  it('throws MODEL_SELECTION_MISMATCH on echoed model mismatch and EFFORT_UNSUPPORTED on echoed thought_level mismatch', async () => {
    const initial = makeConfigOptions(
      'gemini-3-flash',
      [
        { value: 'gemini-3-flash', name: 'Flash' },
        { value: 'gemini-4-neon', name: 'Neon' },
      ],
      { currentValue: 'medium', values: ['low', 'medium', 'high'] },
    )

    const badModelLink = {
      async setConfigOption() {
        return { configOptions: initial } // still reports gemini-3-flash
      },
    } as unknown as AgentLink

    await expect(
      applySessionSelection({
        link: badModelLink,
        sessionId: 's-1',
        configOptions: initial,
        model: 'gemini-4-neon',
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof LlmError && err.code === AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH,
    )

    const badEffortLink = {
      async setConfigOption(req: { configId: string; value: string }) {
        if (req.configId === 'model') {
          return {
            configOptions: makeConfigOptions(
              'gemini-4-neon',
              [
                { value: 'gemini-3-flash', name: 'Flash' },
                { value: 'gemini-4-neon', name: 'Neon' },
              ],
              { currentValue: 'medium', values: ['low', 'medium', 'high'] },
            ),
          }
        }
        // Agent refuses to switch thought_level to high and echoes medium
        return {
          configOptions: makeConfigOptions(
            'gemini-4-neon',
            [
              { value: 'gemini-3-flash', name: 'Flash' },
              { value: 'gemini-4-neon', name: 'Neon' },
            ],
            { currentValue: 'medium', values: ['low', 'medium', 'high'] },
          ),
        }
      },
    } as unknown as AgentLink

    await expect(
      applySessionSelection({
        link: badEffortLink,
        sessionId: 's-1',
        configOptions: initial,
        model: 'gemini-4-neon',
        effort: 'high',
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof LlmError && err.code === AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED)

    expect(selectionNeedsUpdate(initial, 'gemini-3-flash', 'medium')).toBe(false)
    expect(selectionNeedsUpdate(initial, 'gemini-3-flash', 'high')).toBe(true)
  })

  it('locks non-default agent mode back to default via session/set_mode when declared', async () => {
    const calls: Array<{ sessionId: string; modeId: string }> = []
    const link = {
      async setMode(req: { sessionId: string; modeId: string }) {
        calls.push(req)
        return {}
      },
    } as unknown as AgentLink

    await enforceDefaultAgentMode({
      link,
      sessionId: 's-1',
      modes: { currentModeId: 'auto', availableModes: [{ id: 'default' }, { id: 'auto' }] },
    })
    expect(calls).toEqual([{ sessionId: 's-1', modeId: 'default' }])

    // Already default -> no-op
    await enforceDefaultAgentMode({
      link,
      sessionId: 's-1',
      modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
    })
    expect(calls).toHaveLength(1)
  })
})
