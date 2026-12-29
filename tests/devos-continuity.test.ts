import { join } from 'node:path'
import type { PromptRequest } from '@agentclientprotocol/sdk'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type RequestMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type BridgeParkedCall, McpToolBridge } from '../src/bridge/mcp-bridge.js'
import type { AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { AntigravityAcpAdapter } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { evaluateCompactionForkSource, SessionCoordinator } from '../src/session/session-coordinator.js'
import {
  ContinuationState,
  corePrefixHash,
  coreSkeletonPrefixHash,
  outputHash,
  prefixHash,
  ROUTE_FINGERPRINT_VERSION,
  reusableSessionKey,
  routeFingerprint,
} from '../src/session/session-reuse.js'
import { type SessionMapEntry, SessionStore } from '../src/session/session-store.js'
import { collectAdapterStream, createMockAgentLink, type GenerateOptions } from './helpers/session-fixtures.js'

const route = { provider: 'antigravity-acp', model: 'gemini-4-neon' }
const sessionId = 'dsh-local' as GenerateOptions['sessionId']
const key = 'dsh-local::chat'
const cwd = join(process.cwd(), 'workspace')
const profile = join(process.cwd(), 'fake-profile')
const account = 'acc_work'

// Одинаковый текст не делает два разных человеческих сообщения повтором.
function user(text = 'выполни') {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

const first = user()
const next = user()
const answer = createAssistantMessage({ content: [{ type: 'text', text: 'ready' }], source: route })
const callId = ToolCallId('t')
const call = createAssistantMessage({
  content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
  source: route,
})
const result = createToolResultMessage({ callId, content: [{ type: 'text', text: 'ok' }], isError: false })
const checkpoint = createUserMessage({
  content: [{ type: 'text', text: 'итог' }],
  source: { kind: 'compact-checkpoint' } as never,
})
const notice = createUserMessage({
  content: [{ type: 'text', text: 'время' }],
  source: { kind: 'time-context' } as never,
})
const marker: SessionMapEntry = {
  sessionId: 'old-acp',
  accountId: account,
  cwd,
  sentCount: 1,
  sentHash: prefixHash([first]),
  route: routeFingerprint(route),
  routeVersion: 5,
  outputHash: outputHash([]),
  updatedAt: 1234,
  inFlight: true,
}

// Без профилей и транспорта: имитируем перечитывание уже зафиксированного маркера.
function setup(entry?: SessionMapEntry, verify?: (id: string, message: string, since: number) => boolean) {
  const entries: Record<string, SessionMapEntry> = entry ? { [key]: entry } : {}
  const store = new SessionStore({ load: async () => entries, save: vi.fn() })
  const coordinator = new SessionCoordinator(cwd, store, verify)
  const decide = (messages: RequestMessage[], extra: Partial<Parameters<SessionCoordinator['decide']>[0]> = {}) =>
    coordinator.decide({
      key,
      options: { ...route, messages, sessionId },
      hasPriorHistory: true,
      resumeEnabled: true,
      currentAccountId: account,
      hasValidBridgeScope: () => true,
      ...extra,
    })
  return { coordinator, store, decide }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('DevOS: защита от повторной отправки', () => {
  it('доставляет результаты в живой prompt и выставляет resetPending только после финального ответа', async () => {
    const { store } = setup()
    const updates = vi.spyOn(store, 'set')
    const secondCall = ToolCallId('t-2')
    let handlers: AgentLinkHandlers
    let park: (input: BridgeParkedCall) => void
    let pending: { id: string; resolve(): void } | undefined
    const prompt = vi.fn(async (request: PromptRequest) => {
      for (const id of [callId, secondCall]) {
        const { promise, resolve } = Promise.withResolvers<void>()
        pending = { id, resolve }
        park({ callId: id, name: 'read', arguments: '{}' })
        await promise
      }
      await handlers.onSessionUpdate?.({
        sessionId: request.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'готово' } },
      })
      return { stopReason: 'end_turn' as const }
    })
    const link = createMockAgentLink({ prompt })
    const adapter = new AntigravityAcpAdapter({
      cwd,
      catalog: new CatalogStore(),
      sessionStore: store,
      getLink: async (h) => {
        handlers = h
        return link
      },
      recycleLink: async () => {},
      readSettings: () => ({ bridgeParkSettleMs: 1, idleRecycleMs: 0 }),
    })
    // Заменяем только транспорт MCP. Запуск HTTP-сервера и сетевой обмен не нужны.
    const bridge = McpToolBridge.prototype
    vi.spyOn(bridge, 'start').mockResolvedValue(undefined)
    vi.spyOn(bridge, 'acpRegistration').mockReturnValue([])
    vi.spyOn(bridge, 'onParked').mockImplementation((_owner, listener) => {
      park = listener!
      return () => {}
    })
    vi.spyOn(bridge, 'hasPending').mockImplementation((id) => pending?.id === id)
    const deliveries = vi.spyOn(bridge, 'deliverResults').mockImplementation(async (results) => {
      expect(results.map((item) => item.callId)).toEqual([pending?.id])
      pending?.resolve()
      pending = undefined
    })
    const tools = [{ name: 'read', description: 'Файл', parameters: { type: 'object' } }]
    const run = (messages: RequestMessage[]) => collectAdapterStream(adapter, { ...route, sessionId, messages, tools })
    try {
      const step1 = await run([first])
      expect(step1.finishKind).toBe('tool-calls')
      const compressed = [checkpoint, createAssistantMessage({ source: route, content: step1.blocks }), result]
      const step2 = await run(compressed)
      expect(step2.finishKind).toBe('tool-calls')
      const intermediate = await store.get(key)
      expect(intermediate?.inFlight).toBe(true)
      expect(intermediate?.resetPending).toBeUndefined()
      const step3 = await run([
        ...compressed,
        createAssistantMessage({ source: route, content: step2.blocks }),
        createToolResultMessage({ callId: secondCall, content: [{ type: 'text', text: 'ok-2' }], isError: false }),
      ])
      expect(step3).toMatchObject({ finishKind: 'stop', text: 'готово' })
      expect(prompt).toHaveBeenCalledOnce()
      expect(deliveries).toHaveBeenCalledTimes(2)
      expect(updates).toHaveBeenCalledOnce()
      expect(updates).toHaveBeenCalledWith(
        key,
        expect.objectContaining({ resetPending: true, outputHash: outputHash(step3.blocks) }),
      )
      const final = await store.get(key)
      expect(final?.inFlight).toBeUndefined()
      expect(final?.resetPending).toBe(true)
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })

  it('передаёт ответ только живому ожидающему вызову после полного сжатия, не повторяя prompt', () => {
    const history = [first, answer, next]
    const state = new ContinuationState({ ...route, messages: history })
    const emitted = [{ type: 'text' as const, text: 'читаю' }, ...call.content]
    for (const block of emitted) state.emitted(block)
    const full = createAssistantMessage({ content: emitted, source: route })
    const options = { ...route, messages: [checkpoint, full, result, notice] }
    expect(state.hasNewCheckpoint(options.messages)).toBe(true)
    expect(state.accepts(options, 1)).toBe(true)
    expect(state.collectMidTurnHostMessages(options, 1)).toEqual([notice])
    expect(new ContinuationState(options).hasNewCheckpoint(options.messages)).toBe(false)

    for (const messages of [
      [full, result],
      [checkpoint, call, result],
      [checkpoint, full, { ...result, toolCallId: ToolCallId('другой') }],
      [checkpoint, full, result, result],
      [checkpoint, full, { ...result, id: first.id }],
      [checkpoint, { ...full, source: { ...full.source, provider: 'other' } }, result],
      [checkpoint, user(), full, result],
      [user(), checkpoint, full, result],
      [checkpoint, full, user(), result],
      [checkpoint, full, result, user()],
      [full, checkpoint, result],
    ]) {
      const count = messages.filter((message) => message.role === 'tool').length
      expect(state.accepts({ ...route, messages }, count)).toBe(false)
    }
  })

  it('фиксирует весь текущий запрос, а не курсор прошлого хода, до начала prompt', async () => {
    const { coordinator, store, decide } = setup()
    const messages = [first, answer, next]
    const live = coordinator.registerNew({
      key,
      link: createMockAgentLink(),
      sessionId: marker.sessionId,
      accountId: account,
      accountRevision: 1,
      options: { ...route, messages: [first] },
      systemViaMeta: false,
    })
    const critical = vi.spyOn(store, 'setCritical')
    await coordinator.markInFlightBeforePrompt(live, messages)
    expect(ROUTE_FINGERPRINT_VERSION).toBe(5)
    expect(reusableSessionKey({ sessionId })).toBe(key)
    expect(critical).toHaveBeenCalledWith(
      key,
      expect.objectContaining({
        inFlight: true,
        routeVersion: 5,
        sentCount: messages.length,
        sentHash: prefixHash(messages),
        coreSentCount: messages.length,
        coreSentHash: corePrefixHash(messages),
        coreSkeletonHash: coreSkeletonPrefixHash(messages),
      }),
    )
    const saved = await store.get(key)
    expect(await decide(messages, { currentAccountRevision: 2 })).toMatchObject({ kind: 'unrecoverable' })
    coordinator.drop(key, false, { allowFreshRetry: true })
    expect(await decide(messages)).toMatchObject({ kind: 'unrecoverable' })
    expect(await store.get(key)).toEqual(saved)
  })

  it('не продолжает после отказа критической записи', async () => {
    const { coordinator, store } = setup()
    const live = coordinator.registerNew({
      key,
      link: createMockAgentLink(),
      sessionId: marker.sessionId,
      options: { ...route, messages: [first] },
      systemViaMeta: false,
    })
    vi.spyOn(store, 'setCritical').mockRejectedValueOnce(new Error('не записано'))
    await expect(coordinator.markInFlightBeforePrompt(live, [first])).rejects.toThrow('не записано')
  })

  it('не считает новый id инструмента, повторный id человека или служебный триггер новым запросом', async () => {
    const entry = { ...marker, resetPending: true }
    const { coordinator, store, decide } = setup(entry)
    coordinator.markAllowFreshRetry(key)
    for (const messages of [
      [first],
      [first, first],
      [first, notice],
      [first, call, result],
      [first, next, call],
      [first, next, result],
      [first, { ...next, id: undefined } as unknown as RequestMessage],
      [first, { role: 'user' as const, content: next.content }],
      ...['retry', 'schedule', 'goal', 'im', 'webhook', 'session-auto-resume', 'agent-message'].map((kind) => [
        first,
        { ...next, source: { kind } as never },
      ]),
    ]) {
      expect(
        await decide(messages, {
          hasPriorHistory: false,
          lastAssistantForeign: true,
          isSeededSession: true,
          currentAccountId: 'other',
          resumeEnabled: false,
        }),
      ).toMatchObject({ kind: 'unrecoverable' })
    }
    expect(await decide([first, call, result, next, notice])).toMatchObject({ kind: 'reset-fresh' })
    expect(await store.get(key)).toEqual(entry)
  })

  it('после сжатия принимает только подтверждённый новый ход с тем же id и без вызовов инструмента', async () => {
    const verify = vi.fn((_id: string, message: string, _since: number) => message === next.id)
    const { decide, store } = setup(marker, verify)
    expect(await decide([checkpoint, first])).toMatchObject({ kind: 'unrecoverable' })
    expect(await decide([checkpoint, next, call, result])).toMatchObject({ kind: 'unrecoverable' })
    expect(await decide([checkpoint, next, notice])).toMatchObject({ kind: 'reset-fresh' })
    expect(verify).toHaveBeenLastCalledWith(sessionId, next.id, marker.updatedAt)
    expect(await store.get(key)).toEqual(marker)
    for (const input of [
      [checkpoint, next],
      [first, checkpoint, next],
      [checkpoint, next, checkpoint],
    ]) {
      expect(await setup(marker).decide(input)).toMatchObject({ kind: 'unrecoverable' })
    }
    expect(await setup({ ...marker, updatedAt: 0 }, verify).decide([checkpoint, next])).toMatchObject({
      kind: 'unrecoverable',
    })
    expect(await setup(marker, () => false).decide([first, next])).toMatchObject({ kind: 'unrecoverable' })
  })

  it('не принимает прежнюю контрольную точку за новый ввод и не пропускает чужой результат', async () => {
    const sent = [checkpoint, first]
    const { decide } = setup({
      ...marker,
      inFlight: false,
      sentCount: sent.length,
      sentHash: prefixHash(sent),
      outputHash: outputHash(answer.content),
    })
    expect(await decide(sent)).toMatchObject({ kind: 'unrecoverable' })
    const another = { ...checkpoint, id: user().id }
    expect(await decide([...sent, answer, another, result])).toMatchObject({ kind: 'unrecoverable' })
    expect(await decide([...sent, answer, another, next])).toMatchObject({ kind: 'reset-fresh' })
  })

  it('не снимает защиту для обычного сброса, но отличает доказанный отказ по квоте', async () => {
    const { coordinator, store, decide } = setup(marker)
    await store.get(key)
    coordinator.markResetPending(key, { allowFreshRetry: true })
    expect(await store.get(key)).toEqual(marker)
    expect(await decide([first])).toMatchObject({ kind: 'unrecoverable' })
    coordinator.markResetPending(key, { confirmedQuotaRefusal: true, allowFreshRetry: true })
    expect((await store.get(key))?.inFlight).toBeUndefined()
    expect(await decide([first])).toMatchObject({ kind: 'reset-fresh' })
  })

  it('при утрате привязки запрашивает подтверждение нового сообщения у DSH с нулевой границей', async () => {
    const verify = vi.fn(() => true)
    const { decide } = setup(undefined, verify)
    expect(await decide([first, call, result])).toMatchObject({ kind: 'unrecoverable' })
    expect(await decide([first, answer, next])).toMatchObject({ kind: 'reset-fresh' })
    expect(verify).toHaveBeenCalledWith(sessionId, next.id, 0)
  })
})

// Фиксированный вектор develop 1.2.13: системный слот, фоновый снимок, запрос, вызов и результат.
const oldPrefix = [
  { role: 'system', id: 's', content: [{ type: 'text', text: 'system' }] },
  {
    role: 'user',
    id: 'n',
    source: { kind: 'runtime-context', form: 'snapshot' },
    content: [{ type: 'text', text: 'now' }],
  },
  { ...user('demo'), id: 'u' },
  { ...call, id: 'a' },
  { ...result, id: 'r' },
] as unknown as RequestMessage[]
const legacy: SessionMapEntry = {
  ...marker,
  cwd: process.cwd(),
  accountId: `${account}::cli`,
  inFlight: false,
  routeVersion: 4,
  sentCount: oldPrefix.length,
  sentHash: '8b2c1b5b2c670512b588bad701fe0df8154f5c12bed9ce252a39aa563715f3cd',
  outputHash: '2ee3dd7715441be0e6403d87bacc8e78635e6413a8716e59233bcf212d147d2c',
}
const compact: GenerateOptions = { ...route, sessionId, purpose: 'compaction', messages: [...oldPrefix, answer, next] }

describe('DevOS: привязки предыдущих версий', () => {
  it('передаёт в session/fork текущий cwd DSH без MCP и не возобновляет родительскую сессию', async () => {
    vi.stubEnv('DSH_PROFILE_DIR', profile)
    const entry = { ...legacy, cwd: profile }
    const { store } = setup(entry)
    let handlers: AgentLinkHandlers
    const prompt = vi.fn(async (request: PromptRequest) => {
      await handlers.onSessionUpdate?.({
        sessionId: request.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'резюме' } },
      })
      return { stopReason: 'end_turn' as const }
    })
    const link = createMockAgentLink({ supportsForkSession: () => true, prompt })
    const fork = vi.spyOn(link, 'forkSession')
    const resume = vi.spyOn(link, 'resumeSession')
    const catalog = new CatalogStore()
    catalog.selectAccount({ id: account })
    const adapter = new AntigravityAcpAdapter({
      catalog,
      sessionStore: store,
      resolveSessionCwd: () => cwd,
      resolveAccount: () => ({ id: account }),
      getLink: async (h) => {
        handlers = h
        return link
      },
      recycleLink: async () => {},
      readSettings: () => ({ idleRecycleMs: 0 }),
    })
    try {
      expect(await collectAdapterStream(adapter, compact)).toMatchObject({ text: 'резюме', finishKind: 'stop' })
      expect(fork.mock.calls[0]?.[0]).toMatchObject({ sessionId: entry.sessionId, cwd, mcpServers: [] })
      expect(resume).not.toHaveBeenCalled()
      expect(prompt.mock.calls[0]?.[0].sessionId).toBe('acp-fork-1')
      expect(await store.get(key)).toEqual(entry)
    } finally {
      await adapter.dispose()
      await store.close()
    }
  })

  it('разрешает v4 только для временного сжатия по полному префиксу и ответу, без изменения привязки', async () => {
    vi.stubEnv('DSH_PROFILE_DIR', profile)
    for (const oldCwd of [process.cwd(), profile]) {
      const entry = { ...legacy, cwd: oldCwd }
      const { coordinator, store, decide } = setup(entry)
      expect(
        await coordinator.resolveCompactionForkSource({
          sourceKey: key,
          options: compact,
          resumeEnabled: true,
          currentAccountId: account,
        }),
      ).toEqual({ ok: true, source: { sessionId: entry.sessionId, needsConfigUpdate: false } })
      expect(await store.get(key)).toEqual(entry)
      expect(await decide(compact.messages)).toMatchObject({ kind: 'reset-fresh' })
      expect(await decide([...oldPrefix, answer, result])).toMatchObject({ kind: 'unrecoverable' })
    }
  })

  it('не доверяет другим аккаунтам, каталогам, версиям, сокращениям и неизвестному исходу', () => {
    vi.stubEnv('DSH_PROFILE_DIR', profile)
    for (const patch of [
      { accountId: account },
      { accountId: undefined },
      { accountId: 'other::cli' },
      { cwd },
      { cwd: join(profile, 'other') },
      { inFlight: true },
      { cancelled: true },
      { resetPending: true },
      { routeVersion: 3 },
      { outputHash: undefined },
      { outputHash: outputHash([]) },
      { sentHash: prefixHash(oldPrefix) },
    ]) {
      expect(evaluateCompactionForkSource({ ...legacy, ...patch }, compact, cwd, account).ok).toBe(false)
    }
    for (const options of [
      { ...compact, purpose: undefined },
      { ...compact, system: 'other' },
      { ...compact, messages: [...oldPrefix, next] },
      { ...compact, messages: [...oldPrefix.slice(1), answer, next] },
      { ...compact, messages: [...oldPrefix, call, next] },
      { ...compact, messages: [...oldPrefix, answer, result, next] },
      { ...compact, messages: [...oldPrefix, { ...answer, source: { ...answer.source, provider: 'other' } }, next] },
    ]) {
      expect(evaluateCompactionForkSource(legacy, options, cwd, account).ok).toBe(false)
    }
    expect(evaluateCompactionForkSource(legacy, compact, cwd).ok).toBe(false)
  })

  it('допускает только новый человеческий ввод для старого диалога, в том числе после сжатия', async () => {
    for (const routeVersion of [3, 4]) {
      const entry = { ...legacy, routeVersion }
      const { decide } = setup(entry, (_id, message) => message === next.id)
      expect(await decide([checkpoint, first], { hasPriorHistory: false })).toMatchObject({ kind: 'unrecoverable' })
      expect(await decide([checkpoint, next], { hasPriorHistory: false })).toMatchObject({ kind: 'reset-fresh' })
      expect(await decide([...oldPrefix, answer, next])).toMatchObject({ kind: 'reset-fresh' })
    }
    const { decide } = setup({ ...legacy, inFlight: true })
    expect(await decide(oldPrefix)).toMatchObject({ kind: 'unrecoverable' })
    expect(await decide([...oldPrefix, next])).toMatchObject({ kind: 'reset-fresh' })
  })
})
