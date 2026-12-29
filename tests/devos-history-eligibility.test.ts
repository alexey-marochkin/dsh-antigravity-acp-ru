import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type RequestMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { HumanTurns } from '../src/session/human-turn.js'
import { SessionCoordinator } from '../src/session/session-coordinator.js'
import { outputHash, prefixHash, routeFingerprint } from '../src/session/session-reuse.js'
import { type SessionMapEntry, SessionStore } from '../src/session/session-store.js'
import { createMockAgentLink, type GenerateOptions } from './helpers/session-fixtures.js'

const route = { provider: 'antigravity-acp', model: 'test' }
const sessionId = 'local' as NonNullable<GenerateOptions['sessionId']>
const key = `${sessionId}::chat`
const account = 'acc_local'
const first = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Вопрос' }] })
const answer = createAssistantMessage({ source: route, content: [{ type: 'text', text: 'Ответ' }] })
const current = createUserMessage({ source: { kind: 'user' }, content: first.content })
const options = { ...route, sessionId, messages: [first, answer, current] }
const checkpoint = createUserMessage({ source: { kind: 'compact-checkpoint' } as never, content: answer.content })
const result = createToolResultMessage({ callId: ToolCallId('test'), content: answer.content, isError: false })
const previous: SessionMapEntry = {
  cwd: '/work',
  sessionId: 'old-acp',
  accountId: account,
  routeVersion: 5,
  route: routeFingerprint(route),
  sentCount: 1,
  sentHash: prefixHash([first]),
  outputHash: outputHash(answer.content),
  updatedAt: 100,
}

// Заполняем только кэш синтетической карты и журнал текущего хода, без диска и транспорта.
async function fixture(entry?: SessionMapEntry, started = 200) {
  const rows: Record<string, SessionMapEntry> = entry ? { [key]: entry } : {}
  const save = vi.fn()
  const store = new SessionStore({ load: async () => rows, save })
  await store.get(key)
  const turns = new HumanTurns()
  turns.observe(sessionId, { type: 'turn/start', seq: SessionSeq(1), time: started, data: { turn: 2 } })
  turns.observe(sessionId, {
    type: 'user/message',
    seq: SessionSeq(2),
    time: started + 1,
    data: current,
    surfaceOp: 'append',
  })
  const verify = vi.fn(turns.isNew.bind(turns))
  const coordinator = new SessionCoordinator(previous.cwd, store, verify)
  const decide = (cwd = previous.cwd) =>
    coordinator.decide({
      key,
      options,
      cwd,
      hasPriorHistory: true,
      resumeEnabled: true,
      currentAccountId: account,
      hasValidBridgeScope: () => true,
    })
  const can = (messages: RequestMessage[] = options.messages) =>
    coordinator.canRestoreHistory(key, { ...options, messages }, account)
  return { coordinator, store, save, turns, verify, decide, can }
}

it('проверяет право на восстановление до возможного -32002 от resume, не меняя карту', async () => {
  const { decide, can, store, save, verify } = await fixture(previous)
  expect((await decide()).kind).toBe('resume')
  expect(can()).toBe(true)
  expect(verify).toHaveBeenCalledWith(sessionId, current.id, previous.updatedAt)
  await store.flush()
  expect(store.peek(key)).toEqual(previous)
  expect(save).not.toHaveBeenCalled()
})

it('не путает момент сброса в decide с маркером отправленного запроса', async () => {
  const { decide, can, store, save, verify } = await fixture(previous)
  expect((await decide('/other')).kind).toBe('reset-fresh')
  const reset = store.peek(key)
  expect(reset?.resetPending).toBe(true)
  expect(reset?.updatedAt).toBeGreaterThan(200)
  expect(can()).toBe(true)
  expect(verify).toHaveBeenLastCalledWith(sessionId, current.id, 0)
  await store.flush()
  expect(store.peek(key)).toEqual(reset)
  expect(save).toHaveBeenCalledTimes(1)
})

it.each([
  { ...previous, inFlight: true, resetPending: true },
  { ...previous, routeVersion: 4, accountId: `${account}::cli`, resetPending: true },
])('для защищённой v$routeVersion требует начала хода строго после отметки, в том числе со сводкой', async (entry) => {
  for (const started of [99, 100, 101]) {
    const { can, verify } = await fixture(entry, started)
    expect(can([checkpoint, current])).toBe(started > entry.updatedAt)
    expect(verify).toHaveBeenCalledWith(sessionId, current.id, entry.updatedAt)
  }
  expect((await fixture({ ...entry, updatedAt: 0 })).can()).toBe(false)
})

it('не принимает уже отправленный ввод даже с подтверждением и новой служебной записью', async () => {
  const { can } = await fixture({
    ...previous,
    resetPending: true,
    sentCount: options.messages.length,
    sentHash: prefixHash(options.messages),
  })
  expect(can([...options.messages, createSystemMessage('Снимок')])).toBe(false)
})

it('отличает подтверждённые шесть прежних запросов без ответов от чужой истории', async () => {
  const old = Array.from({ length: 6 }, (_, index) =>
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: `${index}`.repeat(100_000) }],
    }),
  )
  const { can, coordinator, turns } = await fixture({
    ...previous,
    sentCount: old.length,
    sentHash: prefixHash(old),
    inFlight: true,
  })
  expect(can([...old, current])).toBe(true)
  expect(can([first, ...old.slice(1), current])).toBe(false)
  expect((await fixture()).can([...old, current])).toBe(false)
  expect(coordinator.isCurrentInput(sessionId, current.id)).toBe(true)
  expect(coordinator.isCurrentInput(sessionId, first.id)).toBe(false)
  turns.release(sessionId)
  expect(coordinator.isCurrentInput(sessionId, current.id)).toBe(false)
})

it('не заменяет проверку карточки совпадением чата и подтверждением человека', async () => {
  for (const patch of [
    { accountId: undefined },
    { accountId: 'other' },
    { accountId: `${account}::cli` },
    { routeVersion: 3 },
    { routeVersion: 6 },
    { routeVersion: 4 },
    { routeVersion: 4, accountId: 'other::cli' },
    { routeVersion: 4, accountId: `${account}::standalone` },
  ]) {
    expect((await fixture({ ...previous, ...patch })).can(), JSON.stringify(patch)).toBe(false)
  }
})

it('без строки в карте требует подтверждённый ответ этого провайдера и отсутствие чужой активной карточки', async () => {
  const { coordinator, decide, can, verify, save } = await fixture()
  expect((await decide()).kind).toBe('reset-fresh')
  expect(can()).toBe(true)
  expect(verify).toHaveBeenLastCalledWith(sessionId, current.id, 0)
  for (const provider of ['other', '']) {
    expect(can([{ ...answer, source: { ...answer.source, provider } }, current])).toBe(false)
  }
  const anonymous = { ...answer, source: { ...answer.source, provider: '' } }
  expect(
    coordinator.canRestoreHistory(key, { ...options, provider: '', messages: [anonymous, current] }, account),
  ).toBe(false)
  expect(coordinator.canRestoreHistory(key, options, `${account}::standalone`)).toBe(false)
  expect(can([checkpoint, current])).toBe(false)
  expect(can([result, current])).toBe(false)
  coordinator.registerNew({
    key,
    sessionId: 'foreign',
    accountId: 'other',
    link: createMockAgentLink(),
    options,
    systemViaMeta: false,
  })
  expect(can()).toBe(false)
  expect(coordinator.getLive(key)?.sessionId).toBe('foreign')
  expect(save).not.toHaveBeenCalled()
})

it('требует обычный чат, действующий журнал, хранилище и идентификатор карточки', async () => {
  const { coordinator, turns, store, verify, can } = await fixture(previous)
  expect(new SessionCoordinator(previous.cwd, store).canRestoreHistory(key, options, account)).toBe(false)
  expect(new SessionCoordinator(previous.cwd, undefined, verify).canRestoreHistory(key, options, account)).toBe(false)
  expect(coordinator.canRestoreHistory('other::chat', options, account)).toBe(false)
  expect(coordinator.canRestoreHistory(key, { ...options, sessionId: undefined }, account)).toBe(false)
  expect(coordinator.canRestoreHistory(key, { ...options, purpose: 'compaction' }, account)).toBe(false)
  expect(coordinator.canRestoreHistory(key, options, '')).toBe(false)
  expect(can([createSystemMessage('Снимок'), current])).toBe(false)
  expect(can([answer, first])).toBe(false)
  expect(can([...options.messages, createSystemMessage('Снимок')])).toBe(true)
  turns.release(sessionId)
  expect(can()).toBe(false)
})

it('не разрешает повтор, служебный триггер, дубликат, результат, ответ или сводку вместо ввода', async () => {
  const { can } = await fixture(previous)
  for (const kind of ['retry', 'goal', 'schedule', 'session-auto-resume', 'agent-message']) {
    expect(can([answer, { ...current, source: { kind } as never }])).toBe(false)
  }
  for (const trailing of [current, result, answer, checkpoint]) expect(can([...options.messages, trailing])).toBe(false)
})
