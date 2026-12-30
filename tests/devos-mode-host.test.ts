import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { isVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { apply, Config } from '../src/index.js'
import type { AgentLink } from '../src/protocol/agent-link.js'
import type { AntigravityRemoteService } from '../src/remote/service.js'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import * as cli from '../src/runtime/agy-cli.js'
import { CLI_TOKEN_SUBPATH } from '../src/runtime/agy-paths.js'
import * as proxy from '../src/runtime/proxy.js'
import type { AntigravityAcpAdapter } from '../src/session/adapter.js'
import type { ModelQuotaMode } from '../src/shared/rpc-contract.js'
import { collectAdapterStream, configOptionsFor, createMockAgentLink } from './helpers/session-fixtures.js'

const provider = 'antigravity-acp'
const accountId = 'sample'
const oldKey = `${accountId}::cli`
const oldFile = createHash('sha256')
  .update(JSON.stringify([oldKey, '1.5.2']))
  .digest('hex')
const oldModels = [{ id: 'gemini-4-carbon', name: 'Carbon', contextWindow: 1_048_576 }]
const rejected =
  'Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.'
let ctx: Context
let scratch: string

// Временные каталоги и заглушки транспорта. Сервисы DSH, обработчик настроек и хранилища плагина настоящие.
async function setup(withCache = true) {
  scratch = mkdtempSync(join(tmpdir(), 'devos-mode-host-'))
  const accountsDir = join(scratch, 'cards')
  const root = join(accountsDir, accountId)
  const native = join(root, '.native-cli')
  const cache = join(scratch, 'cache', 'antigravity-acp')
  const legacy = join(cache, 'catalogs', `${oldFile}.json`)
  const fakeBin = join(scratch, 'agy.exe')
  const put = (path: string, data: unknown) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(data))
  }
  put(fakeBin, {})
  put(join(accountsDir, 'accounts.json'), {
    version: 1,
    activeAccountId: accountId,
    accounts: [
      { id: accountId, dir: root, email: 'owner@example.invalid', alias: 'Тест', createdAt: 1, lastUsedAt: 2 },
    ],
  })
  put(join(native, ...CLI_TOKEN_SUBPATH), { token: { access_token: 'local-fixture', expiry: '2036-01-01T00:00:00Z' } })
  if (withCache) put(legacy, { format: 4, accountId: oldKey, acpVersion: '1.5.2', models: oldModels })
  vi.stubEnv('DSH_HOME', scratch)
  vi.stubEnv('AGY_ACP_ACCOUNTS_DIR', accountsDir)
  const spawn = vi.fn(() => {
    throw new Error('Внешние процессы запрещены')
  })
  const fetchImpl = vi.fn<typeof fetch>(async (url) =>
    String(url).endsWith('loadCodeAssist')
      ? Response.json({ cloudaicompanionProject: 'test' })
      : Response.json({ groups: [{ displayName: 'HTTP', buckets: [{ remainingFraction: 0.6 }] }] }),
  )
  vi.spyOn(proxy, 'createLiveProxiedFetch').mockReturnValue(Object.assign(fetchImpl, { close: async () => {} }))
  const run = vi.fn<cli.CliRun>(async ({ argv }) => ({
    exitCode: 0,
    stderr: '',
    stdout:
      argv[1] === 'models'
        ? 'gemini-4-neon\tNeon'
        : JSON.stringify({
            status: 'SUCCESS',
            command: { name: 'usage', data: { groups: [{ name: 'CLI', buckets: [{ remaining_fraction: 0.3 }] }] } },
          }),
  }))
  vi.spyOn(cli, 'createSubprocessCliRun').mockReturnValue(run)
  const prompt = vi.fn<AgentLink['prompt']>(() => {
    throw new Error('Запрещено отправлять prompt')
  })
  const link = createMockAgentLink({ prompt })
  const open = vi.spyOn(link, 'newSession')
  const close = vi.spyOn(link, 'closeSession')
  vi.spyOn(AcpRuntimeManager.prototype, 'getLink').mockResolvedValue(link)
  const config = Config({ acpBackend: 'cli', agyCliPath: fakeBin, idleRecycleMs: 0 })
  let adapter!: AntigravityAcpAdapter
  ctx = new Context()
  ctx.provide('llm', {
    registerAdapter: (_names: string[], a: AntigravityAcpAdapter) => {
      adapter = a
      return () => {}
    },
  } as unknown as Context['llm'])
  ctx.provide('subprocess', { spawn } as unknown as Context['subprocess'])
  apply(ctx, config)
  await new Promise((resolve) => setImmediate(resolve))
  const rpc = ctx.get('antigravity') as AntigravityRemoteService
  const switchMode = (mode: ModelQuotaMode) => {
    const next = Config({ modelQuotaMode: mode })
    if (!isVolatile(config.modelQuotaMode) || !isVolatile(next.modelQuotaMode)) throw new Error('Ожидался volatile')
    updateVolatile(config.modelQuotaMode, next.modelQuotaMode)
    ctx.emit('loader/volatile-update', [['modelQuotaMode']])
  }
  return { adapter, rpc, run, prompt, open, close, spawn, switchMode, fetchImpl, cache, legacy, native, root, put }
}

afterEach(async () => {
  await ctx?.fiber.dispose()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  if (scratch) rmSync(scratch, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 })
})

it('после перехода с 1.2.13 видит модели до сетевого запроса и независимо переключает источники без смены аккаунта', async () => {
  const t = await setup()
  const initial = readFileSync(t.legacy)
  expect((await t.adapter.listModels(provider)).map((row) => row.id)).toEqual(['gemini-4-carbon'])
  expect((await t.adapter.resolveModel(provider, 'gemini-4-carbon')).context?.contextWindow).toBe(786_432)
  expect((await t.rpc.listModels()).models.length).toBe(1)
  expect(t.open).not.toHaveBeenCalled()
  expect((await t.rpc.readQuota()).groups[0]?.name).toBe('HTTP')
  expect(t.fetchImpl.mock.calls.length).toBe(2)
  expect(t.run).not.toHaveBeenCalled()
  t.switchMode('cli')
  expect((await t.rpc.listModels({ force: true })).models.map((m) => m.id)).toContain('gemini-4-neon')
  expect((await t.rpc.readQuota()).groups[0]?.name).toBe('CLI')
  expect(t.run.mock.calls.map(([r]) => r.argv.slice(1).join(' '))).toEqual(['models', 'usage --json'])
  expect(t.run.mock.calls.every(([r]) => r.homeDir === t.native)).toBe(true)
  expect(t.open).not.toHaveBeenCalled()
  t.switchMode('acp')
  expect((await t.rpc.listModels()).models.map((m) => m.id)).toEqual(['gemini-4-carbon'])
  expect((await t.rpc.readQuota()).groups[0]?.name).toBe('HTTP')
  expect(t.fetchImpl.mock.calls.length).toBe(4)
  expect((await t.rpc.listModels({ force: true })).models.map((m) => m.id)).toContain('gemini-4-neon')
  expect(t.open).toHaveBeenCalledOnce()
  expect(t.open.mock.calls[0]?.[0].mcpServers.length).toBe(0)
  expect(t.close).toHaveBeenCalledTimes(1)
  expect(t.run).toHaveBeenCalledTimes(2)
  expect(t.prompt).not.toHaveBeenCalled()
  expect(t.spawn).not.toHaveBeenCalled()
  expect((await t.rpc.listAccounts()).activeAccountId).toBe(accountId)
  expect(readFileSync(t.legacy)).toEqual(initial)
  expect(existsSync(join(t.cache, 'sessions.d'))).toBe(false)
})

it('ACP → CLI → ACP: плашка и карточка используют браузерный вход 1.2.13, а CLI — свой HOME', async () => {
  const t = await setup()
  const browser = join(t.root, '.gemini', 'antigravity-acp', 'acp_token.json')
  const native = join(t.native, ...CLI_TOKEN_SUBPATH)
  t.put(browser, {
    client_id: 'browser-client',
    client_secret: 'browser-secret',
    refresh_token: 'browser-renew',
    token_uri: 'https://oauth2.googleapis.com/token',
  })
  t.put(join(t.root, ...CLI_TOKEN_SUBPATH), { token: { access_token: 'legacy-cli' } })
  const initial = [browser, native].map((file) => readFileSync(file, 'utf8'))
  const calls: string[] = []
  t.fetchImpl.mockImplementation(async (url, init) => {
    calls.push(String(url))
    if (url === 'https://oauth2.googleapis.com/token') {
      const body = new URLSearchParams(String(init?.body))
      if (body.get('refresh_token') !== 'browser-renew' || body.get('client_id') !== 'browser-client') {
        return new Response(null, { status: 400 })
      }
      return Response.json({ access_token: 'browser-access', expires_in: 3600 })
    }
    const browserAuth = new Headers(init?.headers).get('authorization') === 'Bearer browser-access'
    if (url === 'https://www.googleapis.com/oauth2/v1/userinfo') {
      return Response.json({
        email: browserAuth ? 'Owner@example.invalid' : 'other@example.invalid',
        verified_email: true,
      })
    }
    if (String(url).endsWith(':loadCodeAssist')) return Response.json({ cloudaicompanionProject: 'test' })
    return Response.json({
      groups: [{ displayName: browserAuth ? 'Gemini' : 'Claude', buckets: [{ window: '5h', remainingFraction: 0.6 }] }],
    })
  })
  const stream = t.rpc.watchEvents()
  const pending = stream.next()
  try {
    expect(await t.rpc.readQuota({ mode: 'swr' })).toMatchObject({ status: 'loading' })
    const { value } = await pending
    expect(value).toMatchObject({
      kind: 'quota-updated',
      accountId,
      snapshot: { status: 'ok', groups: [{ name: 'Gemini', buckets: [{ window: '5h', remainingPct: 60 }] }] },
    })
    expect(JSON.stringify(value)).not.toMatch(/browser-|local-fixture|legacy-cli|@example/)
  } finally {
    await stream.return()
  }
  const before = calls.length
  t.switchMode('cli')
  expect((await t.rpc.readQuota()).groups[0]?.name).toBe('CLI')
  expect(t.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ homeDir: t.native }))
  expect(calls).toHaveLength(before)
  t.switchMode('acp')
  expect((await t.rpc.readQuota({ accountId })).groups[0]?.name).toBe('Gemini')
  expect(t.run).toHaveBeenCalledTimes(1)
  expect(t.open).not.toHaveBeenCalled()
  expect(t.spawn).not.toHaveBeenCalled()
  expect([browser, native].map((file) => readFileSync(file, 'utf8'))).toEqual(initial)
})

it('выбор CLI между ходами не меняет сессию ACP и не отправляет историю заново', async () => {
  const t = await setup(false)
  const route = { provider, model: 'gemini-4-neon', sessionId: SessionId('test-session') }
  const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  const first = user('FIRST_INPUT')
  t.prompt.mockImplementation(async ({ sessionId }) => {
    const callbacks = vi.mocked(AcpRuntimeManager.prototype.getLink).mock.calls.at(-1)?.[0]
    await callbacks?.onSessionUpdate?.({
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } },
    })
    return { stopReason: 'end_turn' }
  })
  const result = await collectAdapterStream(t.adapter, { ...route, messages: [first] })
  expect(result.finishKind).toBe('stop')
  const reply = createAssistantMessage({ source: { provider, model: route.model }, content: result.blocks })
  t.switchMode('cli')
  await t.rpc.listModels({ force: true })
  const next = await collectAdapterStream(t.adapter, { ...route, messages: [first, reply, user('SECOND_INPUT')] })
  expect(next.finishKind).toBe('stop')
  expect(t.open).toHaveBeenCalledOnce()
  expect(t.prompt).toHaveBeenCalledTimes(2)
  expect(t.prompt.mock.calls[0]?.[0].sessionId).toBe(t.prompt.mock.calls[1]?.[0].sessionId)
  const delta = JSON.stringify(t.prompt.mock.calls[1]?.[0].prompt)
  expect(delta).toContain('SECOND_INPUT')
  expect(delta).not.toContain('FIRST_INPUT')
  expect(t.fetchImpl.mock.calls.length).toBe(0)
  expect(t.run.mock.calls.map(([r]) => r.argv[1])).toEqual(['models'])
})

it('ошибка квоты не блокирует явное обновление ACP, с пустым кэшем запросы в CLI не уходят', async () => {
  const t = await setup(false)
  t.fetchImpl.mockResolvedValueOnce(new Response(rejected, { status: 403 }))
  expect((await t.rpc.readQuota()).error?.code).toBe('region-unavailable')
  expect((await t.rpc.listModels()).models).toHaveLength(0)
  expect(t.open).not.toHaveBeenCalled()
  const result = await t.rpc.listModels({ force: true })
  expect(result.status).toBe('ok')
  expect(result.models.length).toBeGreaterThan(0)
  expect(t.open).toHaveBeenCalledOnce()
  expect(t.run).not.toHaveBeenCalled()
  expect(t.prompt).not.toHaveBeenCalled()
})

it('после отказа CLI не переключается молча на HTTP/ACP, возврат в ACP не требует перелогина', async () => {
  const t = await setup()
  t.switchMode('cli')
  t.run.mockResolvedValue({ exitCode: 1, stdout: '', stderr: rejected })
  expect(await t.rpc.listModels({ force: true })).toMatchObject({
    status: 'error',
    messageKey: 'rpc.models.regionUnavailable',
  })
  expect((await t.rpc.readQuota()).error?.code).toBe('region-unavailable')
  expect(t.run).toHaveBeenCalledTimes(2)
  expect(t.open).not.toHaveBeenCalled()
  expect(t.fetchImpl.mock.calls.length).toBe(0)
  t.switchMode('acp')
  expect((await t.adapter.listModels(provider)).map((m) => m.id)).toEqual(['gemini-4-carbon'])
  expect(t.run).toHaveBeenCalledTimes(2)
})

it('показывает причину даже после фонового отказа CLI и не повторяет запрос без команды', async () => {
  const t = await setup(false)
  t.switchMode('cli')
  t.run.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: rejected })
  expect(await t.adapter.listModels(provider)).toHaveLength(0)
  expect(await t.rpc.listModels()).toMatchObject({
    status: 'error',
    models: [],
    messageKey: 'rpc.models.regionUnavailable',
  })
  expect(t.run).toHaveBeenCalledOnce()
  expect(await t.rpc.listModels({ force: true })).toMatchObject({ status: 'ok', models: [{ id: 'gemini-4-neon' }] })
  expect(t.run).toHaveBeenCalledTimes(2)
  expect(t.open).not.toHaveBeenCalled()
})

it('показывает предупреждение и сохраняет старый список, когда session/new не объявляет модели', async () => {
  const t = await setup()
  t.open.mockResolvedValueOnce({ sessionId: 'empty', configOptions: [] })
  const answer = await t.rpc.listModels({ force: true })
  expect(answer).toMatchObject({
    status: 'error',
    messageKey: 'rpc.models.refreshFailed',
    models: [{ id: 'gemini-4-carbon' }],
  })
  expect(t.close).toHaveBeenCalledOnce()
  expect(t.run).not.toHaveBeenCalled()
  expect(t.prompt).not.toHaveBeenCalled()
})

it('запоздавший ответ каталога ACP не заменяет список после выбора CLI', async () => {
  const t = await setup(false)
  const started = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  t.open.mockImplementationOnce(async () => {
    started.resolve()
    await done.promise
    return { sessionId: 'late', configOptions: configOptionsFor('gemini-4-hydrogen', 'medium') }
  })
  const pending = t.rpc.listModels({ force: true })
  await started.promise
  t.switchMode('cli')
  done.resolve()
  await pending
  await new Promise((resolve) => setImmediate(resolve))
  expect(t.close).toHaveBeenCalledOnce()
  expect(t.prompt).not.toHaveBeenCalled()
  t.switchMode('acp')
  expect((await t.rpc.listModels()).models).toHaveLength(0)
})
