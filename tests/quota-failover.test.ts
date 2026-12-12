import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  ToolCallId,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, StreamChunk, ToolCallBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk'
import { AccountQuotaFailover, baseAccountId } from '../src/accounts/failover.js'
import { AccountsManager } from '../src/accounts/manager.js'
import { saveAccountsFile } from '../src/accounts/store.js'
import { ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME } from '../src/auth/token-store.js'
import { AgentLinkError, AGY_LINK_ERROR } from '../src/protocol/agent-link.js'
import type { AgentLink, AgentLinkHandlers } from '../src/protocol/agent-link.js'
import { compareQuotaCandidates, evaluateModelQuota, isQuotaCandidateUsable } from '../src/shared/model-groups.js'
import type { QuotaSnapshot } from '../src/shared/rpc-contract.js'
import { AntigravityAcpAdapter, mayBeInterceptableNotice } from '../src/session/adapter.js'
import { CatalogStore } from '../src/session/catalog-store.js'
import { createFileSessionStore } from '../src/session/session-store.js'
import { isQuotaExhaustedError, isQuotaExhaustedNotice } from '../src/session/turn-runner.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeQuota(buckets: Array<{ name?: string; pct?: number; disabled?: boolean }>, groupName = 'Gemini Models'): QuotaSnapshot {
  return {
    status: 'ok',
    updatedAt: '2026-12-12T00:00:00Z',
    groups: [
      {
        name: groupName,
        buckets: buckets.map((b, idx) => ({
          name: b.name ?? (idx === 0 ? '5h' : 'weekly'),
          window: idx === 0 ? '5h' : 'weekly',
          ...(b.pct === undefined ? {} : { remainingPct: b.pct }),
          disabled: b.disabled === true,
        })),
      },
    ],
  }
}

function seedAccounts(baseDir: string, ids: readonly string[], activeId = ids[0]!): AccountsManager {
  const accounts = ids.map((id, idx) => {
    const dir = join(baseDir, id)
    const tokenDir = join(dir, ...ACP_HOME_SUBPATH)
    mkdirSync(tokenDir, { recursive: true })
    writeFileSync(join(tokenDir, ACP_TOKEN_FILENAME), JSON.stringify({ refresh_token: `rt-${id}`, token: `at-${id}` }))
    return {
      id,
      alias: `Аккаунт ${idx + 1}`,
      email: `${id}@example.com`,
      dir,
      createdAt: 1_000 + idx,
    }
  })
  saveAccountsFile(baseDir, {
    version: 1,
    activeAccountId: activeId,
    accounts,
  })
  return new AccountsManager({ baseDir })
}

describe('evaluateModelQuota и compareQuotaCandidates', () => {
  it('оценивает остаток по узкому горлышку, отбрасывает 0%/disabled/auth-error и ранжирует по максимуму', () => {
    const aHigh = evaluateModelQuota(makeQuota([{ pct: 92 }, { pct: 80 }]), 'gemini-4-neon')
    const aTie = evaluateModelQuota(makeQuota([{ pct: 80 }, { pct: 95 }]), 'gemini-4-neon')
    const aLow = evaluateModelQuota(makeQuota([{ pct: 35 }, { pct: 90 }]), 'gemini-4-neon')
    const aZero = evaluateModelQuota(makeQuota([{ pct: 90 }, { pct: 0 }]), 'gemini-4-neon')
    const aDisabled = evaluateModelQuota(makeQuota([{ disabled: true }, { disabled: true }]), 'gemini-4-neon')
    const aInvalid = evaluateModelQuota(
      { status: 'error', updatedAt: 't', groups: [], error: { code: 'invalid_grant', message: 'revoked' } },
      'gemini-4-neon',
    )
    const aTransient = evaluateModelQuota(
      { status: 'error', updatedAt: 't', groups: [], error: { code: 'transient', message: 'timeout' } },
      'gemini-4-neon',
    )
    const aExpiredStandard = evaluateModelQuota(
      { status: 'error', updatedAt: 't', groups: [], error: { code: 'token-expired', message: 'expired' } },
      'gemini-4-neon',
    )
    const aExpiredNative = evaluateModelQuota(
      { status: 'error', updatedAt: 't', groups: [], error: { code: 'token-expired', message: 'expired' } },
      'gemini-4-neon',
      { treatExpiredAsUnknown: true },
    )

    expect(aHigh).toMatchObject({ status: 'ok', remainingPct: 80, averagePct: 86, matchedGroup: true })
    expect(aTie).toMatchObject({ status: 'ok', remainingPct: 80, averagePct: 87.5, matchedGroup: true })
    expect(aLow).toMatchObject({ status: 'ok', remainingPct: 35, matchedGroup: true })
    expect(aZero).toMatchObject({ status: 'exhausted', remainingPct: 0 })
    expect(aDisabled.status).toBe('disabled')
    expect(aInvalid.status).toBe('auth-error')
    expect(aTransient.status).toBe('unknown')
    expect(aExpiredStandard.status).toBe('auth-error')
    expect(aExpiredNative.status).toBe('unknown')

    expect(isQuotaCandidateUsable(aZero)).toBe(false)
    expect(isQuotaCandidateUsable(aDisabled)).toBe(false)
    expect(isQuotaCandidateUsable(aInvalid)).toBe(false)
    expect(isQuotaCandidateUsable(aTransient)).toBe(true)
    expect(isQuotaCandidateUsable(aExpiredNative)).toBe(true)

    // При равном минимуме (80%) побеждает больший averagePct (aTie > aHigh), затем меньший остаток, затем unknown.
    const ranked = [
      { key: 'unknown', assessment: aTransient, index: 0 },
      { key: 'low', assessment: aLow, index: 1 },
      { key: 'high', assessment: aHigh, index: 2 },
      { key: 'tie', assessment: aTie, index: 3 },
    ].sort(compareQuotaCandidates)
    expect(ranked.map((r) => r.key)).toEqual(['tie', 'high', 'low', 'unknown'])
  })
})

describe('AccountQuotaFailover', () => {
  it('выбирает аккаунт с максимальным остатком квоты, пропускает 0%/сломанные и сбрасывает кэш исчерпанного', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-failover-'))
    dirs.push(dir)
    const accounts = seedAccounts(dir, ['acc_a', 'acc_b', 'acc_c', 'acc_d', 'acc_e'], 'acc_a')
    const invalidated: Array<string | undefined> = []
    const quotas: Record<string, QuotaSnapshot> = {
      acc_b: makeQuota([{ pct: 30 }]),
      acc_c: makeQuota([{ pct: 0 }]),
      acc_d: { status: 'error', updatedAt: 't', groups: [], error: { code: 'invalid_grant', message: 'revoked' } },
      acc_e: makeQuota([{ pct: 85 }]),
    }

    const failover = new AccountQuotaFailover({
      accounts,
      fetchQuota: async (id) => quotas[id]!,
      invalidateQuotaCache: (id) => { invalidated.push(id) },
    })

    try {
      const switched = await failover.failover({
        failedAccountId: 'acc_a::cli',
        model: 'gemini-4-neon',
      })
      expect(switched).toMatchObject({
        fromAccountId: 'acc_a',
        toAccountId: 'acc_e',
        remainingPct: 85,
        coalesced: false,
      })
      expect(accounts.active()?.id).toBe('acc_e')
      expect(invalidated).toContain('acc_a')

      // Цепное переключение при последующем исчерпании acc_e (исключены acc_a и acc_e) → выбирает acc_b (30%).
      const second = await failover.failover({
        failedAccountId: 'acc_e',
        model: 'gemini-4-neon',
        excludeAccountIds: new Set(['acc_a::cli', 'acc_e::cli']),
      })
      expect(second).toMatchObject({
        fromAccountId: 'acc_e',
        toAccountId: 'acc_b',
        remainingPct: 30,
        coalesced: false,
      })
      expect(accounts.active()?.id).toBe('acc_b')

      // Если больше нет подходящих кандидатов → возвращает undefined.
      const exhausted = await failover.failover({
        failedAccountId: 'acc_b',
        model: 'gemini-4-neon',
        excludeAccountIds: new Set(['acc_a', 'acc_e', 'acc_b']),
      })
      expect(exhausted).toBeUndefined()
    } finally {
      await accounts.dispose()
    }
  })

  it('возвращает undefined без HTTP-запросов при единственном аккаунте', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-failover-single-'))
    dirs.push(dir)
    const accounts = seedAccounts(dir, ['acc_only'], 'acc_only')
    const fetchQuota = vi.fn()
    const failover = new AccountQuotaFailover({ accounts, fetchQuota })
    try {
      expect(await failover.failover({ failedAccountId: 'acc_only', model: 'gemini-4-neon' })).toBeUndefined()
      expect(fetchQuota).not.toHaveBeenCalled()
    } finally {
      await accounts.dispose()
    }
  })

  it('коалесцирует параллельные 429 на одном аккаунте в одно переключение', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-failover-race-'))
    dirs.push(dir)
    const accounts = seedAccounts(dir, ['acc_a', 'acc_b', 'acc_c'], 'acc_a')
    let resolveQuota!: () => void
    const gate = new Promise<void>((resolve) => { resolveQuota = resolve })
    const fetchQuota = vi.fn(async (id: string) => {
      await gate
      return id === 'acc_b' ? makeQuota([{ pct: 40 }]) : makeQuota([{ pct: 90 }])
    })
    const failover = new AccountQuotaFailover({ accounts, fetchQuota })

    try {
      const p1 = failover.failover({ failedAccountId: 'acc_a', model: 'gemini-4-neon' })
      const p2 = failover.failover({ failedAccountId: 'acc_a', model: 'gemini-4-neon' })
      resolveQuota()
      const [r1, r2] = await Promise.all([p1, p2])

      expect(r1).toMatchObject({ fromAccountId: 'acc_a', toAccountId: 'acc_c', coalesced: false })
      expect(r2).toMatchObject({ fromAccountId: 'acc_a', toAccountId: 'acc_c', coalesced: true })
      // Опрос квот выполнялся только для первого вызова (2 кандидата: acc_b и acc_c).
      expect(fetchQuota).toHaveBeenCalledTimes(2)
      expect(baseAccountId('acc_a::cli')).toBe('acc_a')
    } finally {
      await accounts.dispose()
    }
  })
})

describe('Детекторы 429 / RESOURCE_EXHAUSTED и буферизация уведомлений', () => {
  it('распознаёт уведомления, ошибки JSON-RPC и не перехватывает обычный текст с ⚠', () => {
    expect(isQuotaExhaustedNotice('⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded')).toBe(true)
    expect(isQuotaExhaustedNotice('⚠ QUOTA_EXHAUSTED (code 503): Limit')).toBe(true)
    expect(isQuotaExhaustedNotice('\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h4m33s.\n')).toBe(true)
    expect(isQuotaExhaustedNotice('\n⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h57m10s.\n')).toBe(true)
    expect(isQuotaExhaustedNotice('⚠ Verification Required')).toBe(false)

    expect(isQuotaExhaustedError(new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'HTTP 429', {
      jsonRpc: { code: 429, message: 'Too Many Requests' },
    }))).toBe(true)
    expect(isQuotaExhaustedError(new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'ACP требует входа', {
      jsonRpc: { code: -32000, message: 'RESOURCE_EXHAUSTED' },
    }))).toBe(false)
    expect(isQuotaExhaustedError(new AgentLinkError(AGY_LINK_ERROR.LINK_CLOSED, '429'))).toBe(false)

    expect(mayBeInterceptableNotice('⚠ ', false, true)).toBe(true)
    expect(mayBeInterceptableNotice('⚠ RESOURCE_EXHAUSTED (code 429): Too many', false, true)).toBe(true)
    expect(mayBeInterceptableNotice('\n⚠ Individual', false, true)).toBe(true)
    expect(mayBeInterceptableNotice('\n⚠ Individual quota reached. Please upgrade your subscription. Resets in 4h4m33s.\n', false, true)).toBe(true)
    expect(mayBeInterceptableNotice('\n⚠ 5-hour third-party ', false, true)).toBe(true)
    expect(mayBeInterceptableNotice('\n⚠ 5-hour third-party usage limit reached. Switch to Gemini models. Resets in 4h57m10s.\n', false, true)).toBe(true)
    expect(mayBeInterceptableNotice('⚠ Внимание: ', false, true)).toBe(false)
    expect(mayBeInterceptableNotice('⚠ Note: ', false, true)).toBe(false)
    expect(mayBeInterceptableNotice('⚠ Something else. Next sentence', false, true)).toBe(false)
  })
})

const TOOLS: ToolSchema[] = [
  { name: 'read', description: 'read file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
]

function makeConfigOptions(model = 'gemini-4-neon'): SessionConfigOption[] {
  return [{
    type: 'select',
    id: 'model',
    name: 'Model',
    category: 'model',
    currentValue: model,
    options: [{ value: model, name: model }],
  }]
}

function createFailoverAdapterHarness(options: {
  initialAccount?: string
  autoSwitchAccountOnQuota?: boolean
  failoverImpl?: (req: { failedAccountId?: string; model: string; excludeAccountIds?: ReadonlySet<string> }) => Promise<{ toAccountId: string; toAlias: string; coalesced: boolean } | undefined>
  onPrompt: (ctx: {
    accountId: string
    sessionId: string
    promptText: string
    emitUpdate: (update: SessionNotification['update']) => void
    callMcpTool: (name: string, args: Record<string, unknown>) => Promise<string>
  }, callIndex: number) => Promise<void>
}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-adapter-429-'))
  dirs.push(dir)
  const store = createFileSessionStore(dir)
  const catalog = new CatalogStore({ cacheDir: dir, acpVersion: '1.5.2' })

  let activeAccountId = options.initialAccount ?? 'acc_1'
  catalog.selectAccount({ id: activeAccountId, revision: 1 })

  const handlersByAccount = new Map<string, AgentLinkHandlers>()
  const endpoints = new Map<string, { url: string; auth?: string }>()
  const clients: Client[] = []
  const openedAccounts: string[] = []
  const promptTexts: Array<{ accountId: string; sessionId: string; text: string }> = []
  let sessionSeq = 0
  let promptSeq = 0

  const makeLinkForAccount = (accountId: string): AgentLink => {
    const link = {
      closed: false,
      supportsSystemPromptAppend: () => true,
      supportsResumeSession: () => true,
      newSession: async (params: { mcpServers?: Array<{ url?: string; headers?: Array<{ name: string; value: string }> }> }) => {
        const sessionId = `${accountId}-sess-${++sessionSeq}`
        openedAccounts.push(accountId)
        const srv = params.mcpServers?.[0]
        if (srv?.url) {
          const auth = srv.headers?.find((h) => h.name.toLowerCase() === 'authorization')?.value
          endpoints.set(sessionId, { url: srv.url, auth })
        }
        return { sessionId, configOptions: makeConfigOptions() }
      },
      resumeSession: async () => ({ configOptions: makeConfigOptions() }),
      setConfigOption: async () => ({ configOptions: makeConfigOptions() }),
      setMode: async () => ({}),
      closeSession: async () => ({}),
      cancel: async () => undefined,
      prompt: async (params: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        const callIndex = ++promptSeq
        const promptText = params.prompt.map((b) => b.text ?? '').join('\n')
        promptTexts.push({ accountId, sessionId: params.sessionId, text: promptText })
        let client: Client | undefined
        const ensureClient = async (): Promise<Client> => {
          if (client) return client
          const ep = endpoints.get(params.sessionId)
          if (!ep) throw new Error(`Missing MCP endpoint for ${params.sessionId}`)
          const transport = new StreamableHTTPClientTransport(new URL(ep.url), {
            requestInit: { headers: ep.auth ? { authorization: ep.auth } : {} },
          })
          client = new Client({ name: 'test-acp', version: '1.0.0' })
          clients.push(client)
          await client.connect(transport)
          return client
        }
        await options.onPrompt({
          accountId,
          sessionId: params.sessionId,
          promptText,
          emitUpdate: (update) => {
            void handlersByAccount.get(accountId)?.onSessionUpdate?.({ sessionId: params.sessionId, update })
          },
          callMcpTool: async (name, args) => {
            const c = await ensureClient()
            const res = await c.callTool({ name, arguments: args })
            const items = Array.isArray(res.content) ? res.content : []
            return items.map((item) => (item as { text?: string }).text ?? '').join('')
          },
        }, callIndex)
        return { stopReason: 'end_turn' as const }
      },
    }
    return link as unknown as AgentLink
  }

  const linksByAccount = new Map<string, AgentLink>()
  const adapter = new AntigravityAcpAdapter({
    catalog,
    getLink: async (handlers) => {
      const id = activeAccountId
      handlersByAccount.set(id, handlers)
      let link = linksByAccount.get(id)
      if (!link) {
        link = makeLinkForAccount(id)
        linksByAccount.set(id, link)
      }
      return link
    },
    recycleLink: async () => {},
    resolveAccount: () => ({ id: activeAccountId, revision: 1 }),
    failoverAccountOnQuota: options.failoverImpl
      ? async (req) => {
        const res = await options.failoverImpl!(req)
        if (res) {
          activeAccountId = res.toAccountId
          catalog.selectAccount({ id: activeAccountId, revision: 1 })
        }
        return res
      }
      : undefined,
    sessionStore: store,
    readSettings: () => ({
      idleRecycleMs: 0,
      ...(options.autoSwitchAccountOnQuota === undefined ? {} : { autoSwitchAccountOnQuota: options.autoSwitchAccountOnQuota }),
    }),
  })

  async function run(opts: Omit<GenerateOptions, 'provider' | 'model'> & { model?: string; purpose?: GenerateOptions['purpose'] }) {
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'antigravity-acp',
      model: opts.model ?? 'gemini-4-neon',
      ...opts,
    })) {
      chunks.push(chunk)
    }
    const text = chunks.filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta').map((c) => c.text).join('')
    const blocks = chunks.filter((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end').map((c) => c.block)
    const finish = chunks.find((c): c is Extract<StreamChunk, { type: 'finish' }> => c.type === 'finish')
    return { chunks, text, blocks, finish }
  }

  async function cleanup() {
    for (const c of clients) await c.close().catch(() => undefined)
    await adapter.dispose()
    await store.close()
  }

  return { run, cleanup, openedAccounts, promptTexts, getActiveAccount: () => activeAccountId }
}

describe('Бесшовный фейловер в AntigravityAcpAdapter', () => {
  it('перехватывает разбитое 429-уведомление в начале хода и повторяет на аккаунте с макс. квотой', async () => {
    const failoverCalls: string[] = []
    const h = createFailoverAdapterHarness({
      failoverImpl: async (req) => {
        failoverCalls.push(req.failedAccountId ?? '')
        return { toAccountId: 'acc_best', toAlias: 'Best', coalesced: false }
      },
      onPrompt: async (ctx) => {
        if (ctx.accountId === 'acc_1') {
          ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ RESOURCE_EXHAUSTED ' } })
          ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '(code 429): Quota exceeded' } })
          return
        }
        ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Чистый ответ от лучшего аккаунта' } })
      },
    })

    try {
      const res = await h.run({
        sessionId: 'chat-429-start' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'Привет' }], source: { kind: 'user' } })],
      })
      expect(failoverCalls).toEqual(['acc_1'])
      expect(h.openedAccounts).toEqual(['acc_1', 'acc_best'])
      expect(res.finish).toEqual({ type: 'finish', reason: { kind: 'stop' } })
      expect(res.text).toBe('Чистый ответ от лучшего аккаунта')
      expect(JSON.stringify(res.chunks)).not.toContain('RESOURCE_EXHAUSTED')
    } finally {
      await h.cleanup()
    }
  })

  it('бесшовно переключается посреди цикла инструментов и продолжает с сохранённым результатом', async () => {
    const failoverCalls: string[] = []
    const h = createFailoverAdapterHarness({
      failoverImpl: async (req) => {
        failoverCalls.push(req.failedAccountId ?? '')
        return { toAccountId: 'acc_2', toAlias: 'Reserve', coalesced: false }
      },
      onPrompt: async (ctx, callIndex) => {
        if (callIndex === 1) {
          const toolOut = await ctx.callMcpTool('read', { file_path: 'a.txt' })
          if (ctx.accountId === 'acc_1') {
            ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ RESOURCE_EXHAUSTED (code 429): limit after tool' } })
            return
          }
          ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: toolOut } })
          return
        }
        ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Продолжено после переключения аккаунта' } })
      },
    })

    try {
      const sid = 'chat-429-midturn' as GenerateOptions['sessionId']
      const u1 = createUserMessage({ content: [{ type: 'text', text: 'Прочитай файл' }], source: { kind: 'user' } })
      const r1 = await h.run({ sessionId: sid, tools: TOOLS, messages: [u1] })
      expect(r1.finish?.reason.kind).toBe('tool-calls')

      const toolCall = r1.blocks.find((b): b is ToolCallBlock => b.type === 'tool-call')!
      const a1 = createAssistantMessage({ content: r1.blocks, source: { provider: 'antigravity-acp', model: 'gemini-4-neon' } })
      const tr1 = createToolResultMessage({ callId: ToolCallId(toolCall.id), content: [{ type: 'text', text: 'содержимое a.txt' }], isError: false })

      const r2 = await h.run({ sessionId: sid, tools: TOOLS, messages: [u1, a1, tr1] })
      expect(failoverCalls).toEqual(['acc_1'])
      expect(r2.finish).toEqual({ type: 'finish', reason: { kind: 'stop' } })
      expect(r2.text).toBe('Продолжено после переключения аккаунта')
      expect(JSON.stringify(r2.chunks)).not.toContain('RESOURCE_EXHAUSTED')
      // Новая сессия на acc_2 получила полную историю и пометку переключения без повторного запуска инструмента read.
      expect(h.openedAccounts).toEqual(['acc_1', 'acc_2'])
      expect(h.promptTexts[1]?.accountId).toBe('acc_2')
      expect(h.promptTexts[1]?.text).toContain('содержимое a.txt')
      expect(h.promptTexts[1]?.text).toContain('последние результаты инструментов уже добавлены в конец истории')
    } finally {
      await h.cleanup()
    }
  })

  it('перехватывает 429 как JSON-RPC ошибку и поддерживает цепной фейловер до первого живого аккаунта', async () => {
    const seenExcluded: string[][] = []
    const h = createFailoverAdapterHarness({
      failoverImpl: async (req) => {
        const excluded = req.excludeAccountIds ?? new Set<string>()
        seenExcluded.push([...excluded])
        if (!excluded.has('acc_2')) return { toAccountId: 'acc_2', toAlias: 'Two', coalesced: false }
        if (!excluded.has('acc_3')) return { toAccountId: 'acc_3', toAlias: 'Three', coalesced: false }
        return undefined
      },
      onPrompt: async (ctx) => {
        if (ctx.accountId === 'acc_1') {
          throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'HTTP 429', {
            jsonRpc: { code: 429, message: 'RESOURCE_EXHAUSTED' },
          })
        }
        if (ctx.accountId === 'acc_2') {
          ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ RESOURCE_EXHAUSTED (code 429): second exhausted' } })
          return
        }
        ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Сработало с третьего аккаунта' } })
      },
    })

    try {
      const res = await h.run({
        sessionId: 'chat-chain' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'Тест цепи' }], source: { kind: 'user' } })],
      })
      expect(res.finish).toEqual({ type: 'finish', reason: { kind: 'stop' } })
      expect(res.text).toBe('Сработало с третьего аккаунта')
      expect(seenExcluded).toEqual([['acc_1'], ['acc_1', 'acc_2']])
    } finally {
      await h.cleanup()
    }
  })

  it('возвращает штатную ошибку AGY_UPSTREAM_ERROR_NOTICE, если резервные аккаунты исчерпаны', async () => {
    const h = createFailoverAdapterHarness({
      failoverImpl: async () => undefined,
      onPrompt: async (ctx) => {
        ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ RESOURCE_EXHAUSTED (code 429): none left' } })
      },
    })
    try {
      const res = await h.run({
        sessionId: 'chat-all-exhausted' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'Привет' }], source: { kind: 'user' } })],
      })
      expect(res.finish).toMatchObject({
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'AGY_UPSTREAM_ERROR_NOTICE' } },
      })
      expect(res.text).toContain('RESOURCE_EXHAUSTED')
    } finally {
      await h.cleanup()
    }
  })

  it('не переключает аккаунт при autoSwitchAccountOnQuota=false или для фоновых purpose (session-title / auxiliary)', async () => {
    const failover = vi.fn(async () => ({ toAccountId: 'acc_2', toAlias: 'Two', coalesced: false }))
    const hDisabled = createFailoverAdapterHarness({
      autoSwitchAccountOnQuota: false,
      failoverImpl: failover,
      onPrompt: async (ctx) => {
        ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ RESOURCE_EXHAUSTED (code 429): disabled' } })
      },
    })
    try {
      const res = await hDisabled.run({
        sessionId: 'chat-disabled' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'Привет' }], source: { kind: 'user' } })],
      })
      expect(res.finish?.reason.kind).toBe('error')
      expect(failover).not.toHaveBeenCalled()
    } finally {
      await hDisabled.cleanup()
    }

    const hBackground = createFailoverAdapterHarness({
      failoverImpl: failover,
      onPrompt: async (ctx) => {
        ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ RESOURCE_EXHAUSTED (code 429): bg' } })
      },
    })
    try {
      const purposes: Array<GenerateOptions['purpose']> = ['session-title', 'auxiliary' as GenerateOptions['purpose']]
      for (const purpose of purposes) {
        const res = await hBackground.run({
          purpose,
          messages: [createUserMessage({ content: [{ type: 'text', text: 'Заголовок' }], source: { kind: 'user' } })],
        })
        expect(res.finish?.reason.kind).toBe('error')
      }
      expect(failover).not.toHaveBeenCalled()
    } finally {
      await hBackground.cleanup()
    }
  })

  it('не задерживает и не перехватывает обычный текст, начинающийся с «⚠ Внимание:»', async () => {
    const failover = vi.fn()
    const h = createFailoverAdapterHarness({
      failoverImpl: failover,
      onPrompt: async (ctx) => {
        ctx.emitUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Внимание: проверьте логи перед запуском.' } })
      },
    })
    try {
      const res = await h.run({
        sessionId: 'chat-warn-text' as GenerateOptions['sessionId'],
        messages: [createUserMessage({ content: [{ type: 'text', text: 'Что важно?' }], source: { kind: 'user' } })],
      })
      expect(res.finish).toEqual({ type: 'finish', reason: { kind: 'stop' } })
      expect(res.text).toBe('⚠ Внимание: проверьте логи перед запуском.')
      expect(failover).not.toHaveBeenCalled()
    } finally {
      await h.cleanup()
    }
  })
})
