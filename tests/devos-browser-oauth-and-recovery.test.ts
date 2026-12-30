import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgyAuthDriver } from '../src/accounts/agy-auth-driver.js'
import { resolveEffectiveAccountDir } from '../src/accounts/isolation.js'
import { AccountsManager } from '../src/accounts/manager.js'
import {
  ACP_TOKEN_SUBPATH,
  AUTH_GUARD_FILENAME,
  buildAuthorizeUrl,
  generatePkce,
  OAUTH_CALLBACK_PATH,
  OAUTH_TOKEN_URL,
  OAUTH_USERINFO_URL,
  parseManualCallback,
  startCallbackListener,
} from '../src/auth/oauth-client.js'
import { hasUsableBrowserQuotaAuth } from '../src/auth/quota-access.js'
import { AGY_LINK_ERROR, AgentLinkError } from '../src/protocol/agent-link.js'
import { ACP_QUOTA_CACHE_MS, QuotaStore } from '../src/remote/quota-store.js'
import { CLI_TOKEN_SUBPATH } from '../src/runtime/agy-paths.js'
import { fetchCodeAssistQuota } from '../src/runtime/code-assist-quota.js'
import { HumanTurns } from '../src/session/human-turn.js'
import { SessionCoordinator } from '../src/session/session-coordinator.js'
import { SessionLifecycleService } from '../src/session/session-lifecycle.js'
import {
  outputHash,
  outputMatches,
  prefixHash,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
} from '../src/session/session-reuse.js'
import { type SessionMapEntry, SessionStore } from '../src/session/session-store.js'
import { createMockAgentLink, type GenerateOptions } from './helpers/session-fixtures.js'

describe('DevOS 3.0.3-devos.7: браузерный OAuth, контур квот Gemini и восстановление больших сессий', () => {
  let scratch: string

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'devos7-suite-'))
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(scratch, { recursive: true, force: true })
  })

  describe('1. Браузерный OAuth 2.0 (PKCE loopback + ручной callback + совместимость карточек 1.x)', () => {
    it('принимает loopback callback на локальном порту и отклоняет чужой state и неполный ручной URL', async () => {
      const pkce = generatePkce()
      const authUrl = buildAuthorizeUrl({
        clientId: 'client-devos',
        challenge: pkce.challenge,
        state: 'state-ok-123',
        redirectUri: 'http://localhost:51121/oauth-callback',
      })
      const parsedAuth = new URL(authUrl)
      expect(parsedAuth.searchParams.get('code_challenge_method')).toBe('S256')
      expect(parsedAuth.searchParams.get('scope')).not.toContain('openid')

      expect(parseManualCallback('just-a-code', 'state-ok-123').ok).toBe(false)
      expect(parseManualCallback('http://localhost:51121/oauth-callback?code=c1&state=wrong', 'state-ok-123').ok).toBe(
        false,
      )
      expect(
        parseManualCallback('http://localhost:51121/oauth-callback?code=c1&state=state-ok-123', 'state-ok-123'),
      ).toEqual({ ok: true, code: 'c1' })

      const listener = await startCallbackListener({
        expectedState: 'state-loopback-777',
        port: 0,
        timeoutMs: 10_000,
      })
      try {
        const badRes = await fetch(`http://127.0.0.1:${listener.port}${OAUTH_CALLBACK_PATH}?code=bad&state=mismatch`)
        expect(badRes.status).toBe(400)

        const okRes = await fetch(
          `http://127.0.0.1:${listener.port}${OAUTH_CALLBACK_PATH}?code=loopback-code-42&state=state-loopback-777`,
        )
        expect(okRes.status).toBe(200)
        await expect(listener.result).resolves.toEqual({
          code: 'loopback-code-42',
          state: 'state-loopback-777',
        })
      } finally {
        await listener.close()
      }
    })

    it('добавляет аккаунт через браузерный OAuth и разблокирует .dsh-auth-state.json при relogin карточки 1.x с .native-cli', async () => {
      const baseDir = join(scratch, 'accounts')
      const openedUrls: string[] = []

      const fakeFetch = vi.fn<typeof fetch>(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === OAUTH_TOKEN_URL) {
          return Response.json({
            access_token: 'browser-access-fresh',
            refresh_token: '1//0g-browser-refresh-token',
            expires_in: 3600,
          })
        }
        if (url === OAUTH_USERINFO_URL) {
          return Response.json({
            email: 'devos.user@example.com',
            verified_email: true,
          })
        }
        throw new Error(`Unexpected fetch URL: ${url}`)
      })

      const authDriver: AgyAuthDriver = {
        startInteractiveLogin: vi.fn(),
        probeAccountStatus: vi.fn(async ({ accountDir }) => {
          const cliTokenPath = join(accountDir, ...CLI_TOKEN_SUBPATH)
          mkdirSync(dirname(cliTokenPath), { recursive: true })
          writeFileSync(
            cliTokenPath,
            JSON.stringify({
              token: {
                access_token: 'cli-verified-access',
                refresh_token: '1//0g-browser-refresh-token',
                expiry: '2036-01-01T00:00:00Z',
              },
            }),
          )
          return {
            signedIn: true,
            authKind: 'oauth' as const,
            email: 'devos.user@example.com',
          }
        }),
      }

      const manager = new AccountsManager({
        baseDir,
        hostHomeDir: join(scratch, 'empty-host-home'),
        authDriver,
        fetchImpl: fakeFetch,
        resolveOAuthClient: () => ({ clientId: 'cid-test', clientSecret: 'csecret-test' }),
        loginPort: 0,
        openBrowser: async (url) => {
          openedUrls.push(url)
          return true
        },
      })

      const started = await manager.startLogin({ mode: 'add', method: 'browser', alias: 'MainBrowser' })
      expect(started.snapshot.auth.phase).toBe('waiting')
      expect(started.snapshot.auth.method).toBe('browser')
      expect(openedUrls).toHaveLength(1)

      const authUrl = new URL(openedUrls[0]!)
      const redirectUri = authUrl.searchParams.get('redirect_uri')!
      const state = authUrl.searchParams.get('state')!

      const loginSettled = new Promise<void>((resolve) => {
        const unsub = manager.subscribe((ev) => {
          if (ev.kind === 'login') {
            unsub()
            resolve()
          }
        })
      })

      const cbResponse = await fetch(`${redirectUri.replace('localhost', '127.0.0.1')}?code=code-add-1&state=${state}`)
      expect(cbResponse.status).toBe(200)
      await loginSettled

      const snapAfterAdd = manager.snapshot()
      expect(snapAfterAdd.accounts).toHaveLength(1)
      expect(snapAfterAdd.accounts[0]?.ready).toBe(true)
      expect(snapAfterAdd.accounts[0]?.acpQuotaReady).toBe(true)
      const addedResolved = manager.active()!
      expect(hasUsableBrowserQuotaAuth(baseDir, addedResolved.quotaProfile!.root)).toBe(true)

      // Создаём мигрированную из 1.x карточку с .native-cli и заблокированным .dsh-auth-state.json
      const legacyId = 'acc_legacy_1x'
      const legacyRoot = join(baseDir, legacyId)
      const legacyNativeHome = join(legacyRoot, '.native-cli')
      const legacyCliToken = join(legacyNativeHome, ...CLI_TOKEN_SUBPATH)
      const legacyConvFile = join(legacyNativeHome, '.gemini', 'antigravity-cli', 'conversations', 'keep.db')
      mkdirSync(dirname(legacyCliToken), { recursive: true })
      mkdirSync(dirname(legacyConvFile), { recursive: true })
      writeFileSync(legacyCliToken, JSON.stringify({ token: { access_token: 'old-cli', refresh_token: 'old-rt' } }))
      writeFileSync(legacyConvFile, 'sqlite-history')
      const legacyAcpToken = join(legacyRoot, ...ACP_TOKEN_SUBPATH)
      mkdirSync(dirname(legacyAcpToken), { recursive: true })
      writeFileSync(
        legacyAcpToken,
        JSON.stringify({
          token_uri: OAUTH_TOKEN_URL,
          client_id: 'cid-old',
          client_secret: 'csecret-old',
          refresh_token: 'revoked-rt',
        }),
      )
      writeFileSync(join(legacyRoot, AUTH_GUARD_FILENAME), JSON.stringify({ generation: 'gen-old', blocked: true }))
      writeFileSync(
        join(baseDir, 'accounts.json'),
        JSON.stringify({
          version: 1,
          activeId: legacyId,
          accounts: [
            {
              id: legacyId,
              alias: 'Legacy1x',
              email: 'devos.user@example.com',
              authKind: 'oauth',
              dir: legacyRoot,
              createdAt: 1000,
            },
          ],
        }),
      )

      const legacyMgr = new AccountsManager({
        baseDir,
        hostHomeDir: join(scratch, 'empty-host-home'),
        authDriver,
        fetchImpl: fakeFetch,
        resolveOAuthClient: () => ({ clientId: 'cid-new', clientSecret: 'csecret-new' }),
        loginPort: 0,
        openBrowser: async () => false,
      })
      expect(legacyMgr.snapshot().accounts[0]?.acpQuotaReady).toBe(false)

      const reloginStart = await legacyMgr.startLogin({ mode: 'relogin', method: 'browser', id: legacyId })
      expect(reloginStart.snapshot.auth.phase).toBe('waiting')
      const reloginUrl = new URL(reloginStart.snapshot.auth.authUrl!)
      const reloginState = reloginUrl.searchParams.get('state')!

      const reloginDone = new Promise<void>((resolve) => {
        const unsub = legacyMgr.subscribe((ev) => {
          if (ev.kind === 'login' && ev.accountId === legacyId) {
            unsub()
            resolve()
          }
        })
      })

      legacyMgr.submitCallback(`http://localhost:51121/oauth-callback?code=manual-relogin-code&state=${reloginState}`)
      await reloginDone

      // Проверяем: .dsh-auth-state.json разблокирован в корне, а раскладка .native-cli и история диалогов сохранены!
      expect(hasUsableBrowserQuotaAuth(baseDir, legacyRoot)).toBe(true)
      const guard = JSON.parse(readFileSync(join(legacyRoot, AUTH_GUARD_FILENAME), 'utf8')) as {
        blocked: boolean
        generation: string
      }
      expect(guard.blocked).toBe(false)
      expect(guard.generation).not.toBe('gen-old')
      expect(existsSync(join(legacyRoot, ...CLI_TOKEN_SUBPATH))).toBe(false)
      expect(resolveEffectiveAccountDir(legacyRoot)).toBe(legacyNativeHome)
      expect(readFileSync(legacyConvFile, 'utf8')).toBe('sqlite-history')
      expect(legacyMgr.snapshot().accounts[0]?.acpQuotaReady).toBe(true)

      manager.dispose()
      legacyMgr.dispose()
    })
  })

  describe('2. Контур квот Gemini Code Assist и оперативное обновление QuotaStore', () => {
    it('передаёт заголовки buildAntigravityHarnessBootstrapHeaders и кэширует продлённый access_token между опросами', async () => {
      const accountsDir = join(scratch, 'managed-quota')
      const root = join(accountsDir, 'acc_q1')
      const home = join(root, '.native-cli')
      const cliTokenFile = join(home, ...CLI_TOKEN_SUBPATH)
      const acpTokenFile = join(root, ...ACP_TOKEN_SUBPATH)
      mkdirSync(dirname(cliTokenFile), { recursive: true })
      mkdirSync(dirname(acpTokenFile), { recursive: true })
      writeFileSync(cliTokenFile, JSON.stringify({ token: { access_token: 'stale-cli' } }))
      writeFileSync(
        acpTokenFile,
        JSON.stringify({
          token_uri: OAUTH_TOKEN_URL,
          client_id: 'cid-q',
          client_secret: 'csecret-q',
          refresh_token: '1//refresh-cached',
          token: 'expired-token',
          expiry: '2020-01-01T00:00:00Z',
        }),
      )

      let tokenCalls = 0
      const observedUserAgents: string[] = []
      const fakeFetch = vi.fn<typeof fetch>(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url === OAUTH_TOKEN_URL) {
          tokenCalls += 1
          return Response.json({
            access_token: `refreshed-access-${tokenCalls}`,
            expires_in: 3600,
          })
        }
        if (url === OAUTH_USERINFO_URL) {
          return Response.json({ email: 'quota@example.com', verified_email: true })
        }
        if (url.endsWith(':loadCodeAssist')) {
          const headers = new Headers(init?.headers)
          observedUserAgents.push(headers.get('User-Agent') ?? headers.get('user-agent') ?? '')
          return Response.json({
            cloudaicompanionProject: 'proj-gemini',
            paidTier: { name: 'Pro' },
          })
        }
        if (url.endsWith(':retrieveUserQuotaSummary')) {
          return Response.json({
            groups: [
              {
                groupId: 'gemini',
                displayName: 'Gemini',
                modelIds: ['gemini-4-carbon'],
                buckets: [{ displayName: '5h', remainingFraction: 0.82, window: '5h' }],
              },
              {
                groupId: 'claude',
                displayName: 'Claude / GPT',
                modelIds: ['claude-sonnet-4-6'],
                buckets: [{ displayName: '5h', remainingFraction: 0.64, window: '5h' }],
              },
            ],
          })
        }
        throw new Error(`Unexpected URL: ${url}`)
      })

      const profile = { root, email: 'quota@example.com' }
      const first = await fetchCodeAssistQuota({
        accountsDir,
        home,
        profile,
        signal: new AbortController().signal,
        fetchImpl: fakeFetch,
      })
      expect(first.status).toBe('ok')
      expect(first.groups.map((g) => g.name)).toEqual(['Gemini', 'Claude / GPT'])
      expect(observedUserAgents[0]).toMatch(/^antigravity\/cli\//)
      expect(tokenCalls).toBe(1)

      // Повторный запрос квоты после хода модели должен переиспользовать продлённый access_token из памяти
      const second = await fetchCodeAssistQuota({
        accountsDir,
        home,
        profile,
        signal: new AbortController().signal,
        fetchImpl: fakeFetch,
      })
      expect(second.status).toBe('ok')
      expect(tokenCalls).toBe(1)
    })

    it('scheduleRefresh в режиме ACP обновляет снимок квоты с коротким debounce после завершения хода', async () => {
      vi.useFakeTimers()
      let clock = 10_000
      let remainingPct = 90
      const account = {
        id: 'acc_live',
        alias: 'Live',
        authKind: 'oauth' as const,
        home: join(scratch, 'live-home'),
        dir: join(scratch, 'live-home'),
        revision: 1,
      }
      const pushed: number[] = []
      const store = new QuotaStore({
        accounts: {
          active: () => account,
          resolve: (id) => (id === account.id ? account : undefined),
        },
        modelQuotaMode: 'acp',
        now: () => clock,
        loadHttpQuota: async () => ({
          status: 'ok',
          updatedAt: new Date(clock).toISOString(),
          groups: [
            {
              name: 'Gemini',
              buckets: [{ name: '5h', disabled: false, remainingPct, remainingFraction: remainingPct / 100 }],
            },
          ],
        }),
        onQuotaUpdated: (_id, snapshot) => {
          pushed.push(snapshot.groups[0]?.buckets[0]?.remainingPct ?? -1)
        },
      })

      expect(ACP_QUOTA_CACHE_MS).toBe(30_000)
      const initial = await store.read({ mode: 'sync' })
      expect(initial.groups[0]?.buckets[0]?.remainingPct).toBe(90)

      // Завершился ход модели: расход изменил остаток на сервере до 84%, хотя прошло всего 3 секунды (< 30 с TTL)
      clock += 3_000
      remainingPct = 84
      store.scheduleRefresh(account.id)
      store.scheduleRefresh(account.id) // Повторный сигнал коалесцируется одним таймером

      await vi.advanceTimersByTimeAsync(1_600)
      expect(pushed.at(-1)).toBe(84)

      const updated = await store.read({ mode: 'swr' })
      expect(updated.groups[0]?.buckets[0]?.remainingPct).toBe(84)
      store.dispose()
    })
  })

  describe('3. Непрерывность больших сессий (HumanTurns Steering/Queue, outputMatches и автосброс устаревших привязок)', () => {
    it('HumanTurns сохраняет подтверждение для очереди до turn/start, Steering после tool/call и автономных драйверов', () => {
      const turns = new HumanTurns()
      const sid = 'big-session'
      const queuedMsg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Из очереди' }] })

      // 1) Пользователь отправил сообщение в очередь до прихода turn/start следующего хода
      turns.observe(sid, {
        type: 'user/message',
        seq: SessionSeq(10),
        time: 500,
        data: queuedMsg,
        surfaceOp: 'append',
      })
      turns.observe(sid, { type: 'turn/start', seq: SessionSeq(11), time: 520, data: { turn: 5 } })
      expect(turns.isNew(sid, queuedMsg.id, 400)).toBe(true)

      // 2) Внутри хода прошёл tool/call (сбросивший старое разрешение), после чего пришло Steering-сообщение человека
      turns.observe(sid, {
        type: 'tool/call',
        seq: SessionSeq(12),
        time: 530,
        data: { callId: ToolCallId('c1'), name: 'read', input: {} },
      } as never)
      expect(turns.isNew(sid, queuedMsg.id, 400)).toBe(false)

      const steerMsg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Steering' }] })
      turns.observe(sid, {
        type: 'user/message',
        seq: SessionSeq(13),
        time: 540,
        data: steerMsg,
        surfaceOp: 'append',
      })
      expect(turns.isNew(sid, steerMsg.id, 500)).toBe(true)

      // 3) Автономный драйвер goal подтверждает isActiveTurnDriver, но НЕ открывает isNew для inFlight
      turns.observe(sid, { type: 'turn/start', seq: SessionSeq(14), time: 600, data: { turn: 6 } })
      const goalMsg = createUserMessage({
        source: { kind: 'goal' } as never,
        content: [{ type: 'text', text: 'Продолжай цель' }],
      })
      turns.observe(sid, {
        type: 'user/message',
        seq: SessionSeq(15),
        time: 605,
        data: goalMsg,
        surfaceOp: 'append',
      })
      expect(turns.isActiveTurnDriver(sid, goalMsg.id, 550)).toBe(true)
      expect(turns.isNew(sid, goalMsg.id, 550)).toBe(false)
    })

    it('outputMatches пропускает фоновые инжекты system/agent-message перед ответом ассистента', () => {
      const answer = createAssistantMessage({
        source: { provider: 'antigravity-acp', model: 'gemini-4-carbon' },
        content: [{ type: 'text', text: 'Готовый ответ прошлого хода' }],
      })
      const expected = outputHash(answer.content)
      const sysInject = createSystemMessage('Фоновое обновление памяти')
      const subagentInject = createUserMessage({
        source: { kind: 'agent-message' } as never,
        content: [{ type: 'text', text: 'Субагент завершился' }],
      })
      const nextHuman = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Следующий вопрос' }],
      })

      expect(outputMatches([sysInject, subagentInject, answer, nextHuman], expected)).toBe(true)
    })

    it('переводит устаревшую не-inFlight запись большой сессии в reset-fresh с разрешением canRestoreHistory вместо вечного AGY_SESSION_UNRECOVERABLE', async () => {
      const route = { provider: 'antigravity-acp', model: 'gemini-4-carbon', system: 'system-v1' }
      const sid = 'huge-chat' as NonNullable<GenerateOptions['sessionId']>
      const key = `${sid}::chat`
      const u1 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Шаг 1' }] })
      const a1 = createAssistantMessage({ source: route, content: [{ type: 'text', text: 'Ответ 1' }] })
      const u2 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Шаг 2' }] })
      const orphanTool = createToolResultMessage({
        callId: ToolCallId('orphan'),
        content: [{ type: 'text', text: 'Частичный результат' }],
        isError: false,
      })
      const u3 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Новый запрос' }] })

      const staleEntry: SessionMapEntry = {
        cwd: '/work',
        sessionId: 'acp-stale-1',
        accountId: 'acc_1',
        routeVersion: 5,
        route: routeFingerprint(route),
        routeBase: routeBaseFingerprint(route),
        routeSystem: routeSystemFingerprint(route),
        sentCount: 3,
        sentHash: prefixHash([u1, a1, u2]),
        // В истории DSH ответ на u2 не сохранился (например, attempt failure), зато появился новый запрос u3
        outputHash: outputHash([{ type: 'text', text: 'Пропавший ответ 2' }]),
        updatedAt: 1_000,
      }

      const rows: Record<string, SessionMapEntry> = { [key]: { ...staleEntry } }
      const store = new SessionStore({
        load: async () => rows,
        save: async (next) => {
          Object.assign(rows, next)
        },
      })
      await store.get(key)

      const turns = new HumanTurns()
      turns.observe(sid, { type: 'turn/start', seq: SessionSeq(100), time: 2_000, data: { turn: 50 } })
      turns.observe(sid, { type: 'user/message', seq: SessionSeq(101), time: 2_001, data: u3, surfaceOp: 'append' })

      const coordinator = new SessionCoordinator(
        '/work',
        store,
        turns.isNew.bind(turns),
        turns.isActiveTurnDriver.bind(turns),
      )

      // Сценарий: одновременно изменился system prompt, пропал ответ прошлого хода и есть сиротский tool-результат
      const nextOptions: GenerateOptions = {
        provider: route.provider,
        model: route.model,
        system: 'system-v2-changed',
        sessionId: sid,
        messages: [u1, a1, u2, orphanTool, u3],
      }

      const decision = await coordinator.decide({
        key,
        options: nextOptions,
        cwd: '/work',
        hasPriorHistory: true,
        resumeEnabled: true,
        currentAccountId: 'acc_2',
        hasValidBridgeScope: () => true,
      })

      expect(decision.kind).toBe('reset-fresh')
      expect(store.peek(key)?.resetPending).toBe(true)
      // Даже при смене аккаунта с acc_1 на acc_2 для подтверждённого нового ввода разрешена передача истории!
      expect(coordinator.canRestoreHistory(key, nextOptions, 'acc_2')).toBe(true)

      // При этом запись с inFlight: true без нового ввода человека по-прежнему строго защищена!
      const inFlightKey = 'inflight-chat::chat'
      store.set(inFlightKey, { ...staleEntry, inFlight: true, updatedAt: 5_000 })
      const blocked = await coordinator.decide({
        key: inFlightKey,
        options: { ...nextOptions, sessionId: 'inflight-chat' as never },
        cwd: '/work',
        hasPriorHistory: true,
        resumeEnabled: true,
        currentAccountId: 'acc_1',
        hasValidBridgeScope: () => true,
      })
      expect(blocked.kind).toBe('unrecoverable')
    })

    it('SessionLifecycle.resume переводит ошибку -32603 Failed to read session в чистое восстановление при recoverMissing=true', async () => {
      const route = { provider: 'antigravity-acp', model: 'gemini-4-carbon' }
      const sid = 'corrupt-agy-session' as NonNullable<GenerateOptions['sessionId']>
      const key = `${sid}::chat`
      const u1 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Вопрос 1' }] })
      const a1 = createAssistantMessage({ source: route, content: [{ type: 'text', text: 'Ответ 1' }] })
      const u2 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Вопрос 2' }] })
      const entry: SessionMapEntry = {
        cwd: '/work',
        sessionId: 'agy-unreadable-uuid',
        accountId: 'acc_1',
        routeVersion: 5,
        route: routeFingerprint(route),
        sentCount: 1,
        sentHash: prefixHash([u1]),
        outputHash: outputHash(a1.content),
        updatedAt: 100,
      }
      const rows: Record<string, SessionMapEntry> = { [key]: entry }
      const store = new SessionStore({ load: async () => rows, save: async () => {} })
      await store.get(key)
      const coordinator = new SessionCoordinator('/work', store)

      const link = createMockAgentLink({
        resumeSession: async () => {
          throw new AgentLinkError(
            AGY_LINK_ERROR.AGENT_REFUSED,
            'JSON-RPC error -32603: Failed to read session agy-unreadable-uuid',
            { jsonRpc: { code: -32603, message: 'Failed to read session agy-unreadable-uuid' } },
          )
        },
      })

      const lifecycle = new SessionLifecycleService({
        cwd: '/work',
        coordinator,
        catalog: {
          resolveModel: async () => ({ id: 'gemini-4-carbon', name: 'Gemini', agyModelId: 'gemini-4-carbon' }) as never,
          learnFromSessionResponse: () => {},
          acceptsAccount: () => true,
        } as never,
        bridge: {
          invalidateScope: () => {},
        } as never,
        handlers: {},
        getLink: async () => link,
        observeLink: () => {},
      })

      const resumed = await lifecycle.resume(
        key,
        key,
        entry,
        { ...route, sessionId: sid, messages: [u1, a1, u2] },
        5_000,
        { id: 'acc_1', home: '/tmp/acc_1', revision: 1 },
        false,
        0,
        undefined,
        undefined,
        true,
      )
      expect(resumed).toBeUndefined()
      expect(store.peek(key)?.resetPending).toBe(true)
    })
  })
})
