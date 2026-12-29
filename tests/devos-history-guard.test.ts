import type { PromptResponse, RequestPermissionRequest, SessionUpdate } from '@agentclientprotocol/sdk'
import { describe, expect, it, vi } from 'vitest'
import { AGY_LINK_ERROR, AgentLinkError } from '../src/protocol/agent-link.js'
import { type HistoryGate, PromptTurn } from '../src/session/turn-runner.js'
import { isQuotaExhaustedError } from '../src/session/upstream-errors.js'

const sessionId = 'history-test'
const permission: RequestPermissionRequest = {
  sessionId,
  toolCall: { toolCallId: 'call', name: 'mcp_dsh-tools_read' },
  options: [{ kind: 'allow_once', optionId: 'allow', name: 'Разрешить' }],
}
const answer = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ответ' } } as const

// Имитируем подтверждение двух фрагментов строго по порядку, без запуска ACP и MCP.
function fixture() {
  const parts = ['начало', 'конец']
  let next = 0
  const gate = {
    get acknowledged() {
      return next === parts.length
    },
    get failed() {
      return next < 0
    },
    observe: vi.fn((text: string) => {
      next = text === parts[next] ? next + 1 : -1
    }),
    dispose: vi.fn(),
  } satisfies HistoryGate
  const rpc = Promise.withResolvers<PromptResponse>()
  const prompt = vi.fn(() => rpc.promise)
  const cancel = vi.fn(async () => undefined)
  const onTerminate = vi.fn()
  const onPromptSettled = vi.fn()
  const onConfigOptions = vi.fn()
  const onUsageUpdate = vi.fn()
  const activity = vi.fn()
  const turn = new PromptTurn(sessionId, {
    link: { prompt, cancel } as never,
    bridge: { exposedToolSchemas: () => [{ name: 'read' }], hasPending: () => true } as never,
    bridgeOwner: sessionId,
    promptTimeoutMs: 1000,
    parkSettleMs: 1,
    onTerminate,
    onPromptSettled,
    onConfigOptions,
    onUsageUpdate,
    onNativeAutoApproved: activity,
    onNativeRefusal: activity,
    onBridgePermission: activity,
  })
  const start = (signal?: AbortSignal) => turn.startPrompt([{ type: 'text', text: parts.join('') }], signal, gate)
  const update = (update: SessionUpdate) => turn.handleSessionUpdate({ sessionId, update })
  const echo = (text: string) => update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text } })
  return {
    turn,
    gate,
    rpc,
    prompt,
    cancel,
    onTerminate,
    onPromptSettled,
    onConfigOptions,
    onUsageUpdate,
    activity,
    start,
    update,
    echo,
  }
}

// Даже запоздалый успешный RPC не должен изменить уже выданную ошибку или дать повод повторить ход.
async function expectUnconfirmed(t: ReturnType<typeof fixture>) {
  expect(t.turn.phase).toBe('terminated')
  expect(t.gate.dispose).toHaveBeenCalledOnce()
  if (t.prompt.mock.calls.length) {
    t.rpc.resolve({ stopReason: 'end_turn' })
    await t.turn.settled()
    expect(t.onPromptSettled).toHaveBeenCalledExactlyOnceWith(t.turn, undefined)
  }
  expect(t.onTerminate).toHaveBeenCalledExactlyOnceWith(expect.any(String), { clean: false, historyUnconfirmed: true })
  expect(t.activity).not.toHaveBeenCalled()
  expect(t.turn.parkedCalls).toHaveLength(0)
  expect(t.turn.hasDeferredEvents).toBe(false)
  const chunk = await t.turn.nextChunk()
  expect(chunk).toMatchObject({
    type: 'finish',
    reason: { kind: 'error', failure: { code: 'AGY_HISTORY_UNCONFIRMED' } },
  })
  if (chunk?.type === 'finish' && chunk.reason.kind === 'error') {
    expect(isQuotaExhaustedError(chunk.reason.failure)).toBe(false)
    expect(chunk.reason.failure.message).not.toMatch(/начало|конец|данные RPC/)
  }
  expect(await t.turn.nextChunk()).toBeUndefined()
  expect(t.gate.dispose).toHaveBeenCalledOnce()
}

describe('PromptTurn: подтверждение загрузки истории', () => {
  it('принимает служебные обновления и синхронное эхо, освобождает шлюз до разрешения и ответа', async () => {
    const t = fixture()
    t.prompt.mockImplementationOnce(() => {
      t.echo('начало')
      return t.rpc.promise
    })
    t.start()
    t.update({ sessionUpdate: 'config_option_update', configOptions: [] })
    t.update({ sessionUpdate: 'usage_update', size: 1024, used: 0 })
    t.update({ sessionUpdate: 'session_info_update', title: 'конец' })
    t.update({ sessionUpdate: 'available_commands_update', availableCommands: [] })
    expect(t.onConfigOptions).toHaveBeenCalledExactlyOnceWith([])
    expect(t.onUsageUpdate).toHaveBeenCalledExactlyOnceWith(1024)
    expect(t.gate.observe).toHaveBeenCalledExactlyOnceWith('начало')
    expect(t.gate.dispose).not.toHaveBeenCalled()
    t.echo('конец')
    expect(t.gate.dispose).toHaveBeenCalledOnce()
    t.echo('повтор')
    expect(t.gate.observe.mock.calls).toEqual([['начало'], ['конец']])
    expect(t.turn.handleRequestPermission(permission)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(t.activity).toHaveBeenCalledExactlyOnceWith('read')
    t.update(answer)
    t.rpc.resolve({ stopReason: 'end_turn' })
    await t.turn.settled()
    expect(t.turn.phase).toBe('settled')
    expect(await t.turn.nextChunk()).toMatchObject({ type: 'block-start', blockType: 'text' })
    expect(await t.turn.nextChunk()).toMatchObject({ type: 'text-delta', text: 'ответ' })
    expect(await t.turn.nextChunk()).toMatchObject({ type: 'block-end', block: { text: 'ответ' } })
    expect(await t.turn.nextChunk()).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(t.onTerminate).not.toHaveBeenCalled()
    expect(t.gate.dispose).toHaveBeenCalledOnce()
  })

  it('не подтверждает неупорядоченное эхо и не ждёт завершения RPC', async () => {
    const t = fixture()
    t.start()
    t.echo('конец')
    t.echo('начало')
    expect(t.gate.observe).toHaveBeenCalledExactlyOnceWith('конец')
    expect(t.cancel).toHaveBeenCalledExactlyOnceWith(sessionId)
    await expectUnconfirmed(t)
  })

  it.each([
    answer,
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'мысль' } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'image', data: '', mimeType: 'image/png' } },
    { sessionUpdate: 'plan', entries: [] },
    {
      sessionUpdate: 'tool_call',
      title: 'read',
      toolCallId: 'call',
      _meta: { antigravity: { autoReview: { decision: 'approved' } } },
    },
    { sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed' },
  ] satisfies SessionUpdate[])('блокирует $sessionUpdate после частичного эха', async (event) => {
    const t = fixture()
    t.start()
    t.echo('начало')
    t.update(event)
    expect(t.cancel).toHaveBeenCalledExactlyOnceWith(sessionId)
    await expectUnconfirmed(t)
  })

  it('отменяет разрешение до разбора инструмента, даже если его запросили внутри prompt()', async () => {
    const t = fixture()
    let response: ReturnType<PromptTurn['handleRequestPermission']> | undefined
    t.prompt.mockImplementationOnce(() => {
      response = t.turn.handleRequestPermission(permission)
      return t.rpc.promise
    })
    t.start()
    expect(response).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(t.cancel).toHaveBeenCalledExactlyOnceWith(sessionId)
    await expectUnconfirmed(t)
  })

  it.each(['park', 'native', 'resume', 'results', 'finish', 'dispose'])('не разрешает обход через %s', async (kind) => {
    const t = fixture()
    t.start()
    if (kind === 'park') t.turn.handleParkedCall({ callId: 'call', name: 'read', arguments: '{}' })
    if (kind === 'native') t.turn.handleUnexpectedNativeRequest('fs/read_text_file')
    if (kind === 'resume') t.turn.resume()
    if (kind === 'results') await t.turn.deliverToolResults([{ callId: 'call', text: 'результат', isError: false }])
    if (kind === 'finish') t.turn.finishRound()
    if (kind === 'dispose') t.turn.dispose()
    expect(t.cancel).toHaveBeenCalledExactlyOnceWith(sessionId)
    await expectUnconfirmed(t)
  })

  it.each(['end_turn', 'max_tokens', 'cancelled'] as const)('не считает %s квитанцией без эха', async (stopReason) => {
    const t = fixture()
    t.start()
    t.rpc.resolve({ stopReason })
    await t.turn.settled()
    await expectUnconfirmed(t)
  })

  it.each([-32002, 429])('не разрешает повтор при ошибке RPC %i до подтверждения', async (code) => {
    const t = fixture()
    t.start()
    t.rpc.reject(
      new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'данные RPC', {
        jsonRpc: { code, message: 'Individual quota reached.' },
      }),
    )
    await t.turn.settled()
    await expectUnconfirmed(t)
  })

  it.each(['prompt', 'observe'])('закрывает шлюз при синхронном исключении в %s', async (method) => {
    const t = fixture()
    const fail = (): never => {
      throw new Error('данные RPC')
    }
    if (method === 'prompt') t.prompt.mockImplementationOnce(fail)
    else t.gate.observe.mockImplementationOnce(fail)
    t.start()
    if (method === 'observe') t.echo('начало')
    await expectUnconfirmed(t)
  })

  it('отмена после отправки не сообщает aborted и не снимает защиту при позднем ответе', async () => {
    const t = fixture()
    const controller = new AbortController()
    t.start(controller.signal)
    t.echo('начало')
    controller.abort('начало')
    t.echo('конец')
    expect(t.cancel).toHaveBeenCalledExactlyOnceWith(sessionId)
    await expectUnconfirmed(t)
  })

  it('не отправляет prompt и cancel для заранее отменённого сигнала', async () => {
    const t = fixture()
    t.start(AbortSignal.abort())
    expect(t.prompt).not.toHaveBeenCalled()
    expect(t.cancel).not.toHaveBeenCalled()
    await expectUnconfirmed(t)
  })

  it('после подтверждения сохраняет штатную отмену', async () => {
    const t = fixture()
    t.start()
    t.echo('начало')
    t.echo('конец')
    t.turn.abort('стоп')
    expect(t.onTerminate).toHaveBeenCalledExactlyOnceWith('стоп', { aborted: true })
    expect(await t.turn.nextChunk()).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
    t.rpc.resolve({ stopReason: 'cancelled' })
    await t.turn.settled()
    expect(t.gate.dispose).toHaveBeenCalledOnce()
  })
})
