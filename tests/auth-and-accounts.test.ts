/**
 * 认证与多账号域测试：零 mock fetch。
 * - 纯函数部分（PKCE、授权 URL、手动回调校验、目录包含性）离线验证；
 * - 凭据导入与 Cloud Code Assist 额度取数使用本机真实凭据直连 Google 端点（严格只读用户真实文件）；
 * - AccountsManager 使用临时目录 + 真实 loopback 回调服务器验证完整生命周期。
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildAuthorizeUrl,
  generatePkce,
  parseManualCallback,
  resolveOAuthClient,
} from '../src/auth/oauth-client.js'
import {
  CLI_TOKEN_SUBPATH,
  decodeKeyringPayload,
  ensureAcpCredentials,
  isTokenUsable,
  parseTokenState,
  readCliTokenDetail,
} from '../src/auth/token-store.js'
import { fetchQuotaSnapshot, parseQuotaSummary } from '../src/auth/code-assist.js'
import { isContainedDir, loadAccountsFile, saveAccountsFile } from '../src/accounts/store.js'
import { AccountsManager, extractRefreshTokenInput } from '../src/accounts/manager.js'
import { SYSTEM_ACCOUNT_ID } from '../src/accounts/types.js'
import {
  createRealProxiedFetch,
  REAL_CLI_TOKEN_ACCOUNTS,
  REAL_TESTS_ENABLED,
} from './helpers/real-env.js'

const dirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('auth & accounts domain (pure invariants)', () => {
  it('oauth-client generates PKCE, resolves client without binary scan, and validates manual callbacks', () => {
    const pkce = generatePkce()
    expect(pkce.verifier.length).toBeGreaterThan(20)
    expect(pkce.challenge.length).toBeGreaterThan(20)

    const envClient = resolveOAuthClient({ AGY_OAUTH_CLIENT_ID: 'cid', AGY_OAUTH_CLIENT_SECRET: 'csec' })
    expect(envClient).toEqual({ clientId: 'cid', clientSecret: 'csec' })
    const defaultClient = resolveOAuthClient({})
    expect(defaultClient.clientId.length).toBeGreaterThan(5)

    const url = buildAuthorizeUrl({ clientId: 'cid', challenge: pkce.challenge, state: 'st123' })
    expect(url).toContain('code_challenge_method=S256')
    expect(new URL(url).searchParams.get('prompt')?.split(' ')).toEqual(expect.arrayContaining(['select_account', 'consent']))
    expect(url).not.toContain('openid')

    expect(parseManualCallback('http://localhost:51121/oauth-callback?code=abc&state=st123', 'st123')).toEqual({ ok: true, code: 'abc' })
    expect(parseManualCallback('http://localhost:51121/oauth-callback?code=abc&state=wrong', 'st123').ok).toBe(false)
    expect(parseManualCallback('http://localhost:51121/oauth-callback?error=access_denied', 'st123').ok).toBe(false)

    expect(isTokenUsable(parseTokenState({ access_token: 'tok', expiry: new Date(Date.now() + 300_000).toISOString() }))).toBe(true)
    expect(isTokenUsable(parseTokenState({ access_token: 'tok', expiry: new Date(Date.now() - 1_000).toISOString() }))).toBe(false)
    expect(parseQuotaSummary({}).length).toBe(0)
    expect(parseQuotaSummary({
      groups: [{
        groupId: 'grp_gemini',
        displayName: 'Gemini Models',
        modelIds: ['gemini-4-neon', 'gemini-4-argon'],
        buckets: [{ bucketId: 'b1', window: '5h', remainingFraction: 0.8 }],
      }],
    })).toEqual([{
      id: 'grp_gemini',
      name: 'Gemini Models',
      models: ['gemini-4-neon', 'gemini-4-argon'],
      buckets: [{ name: 'b1', window: '5h', remainingFraction: 0.8, remainingPct: 80, disabled: false }],
    }])
  })

  it('accounts store enforces directory containment and real loopback OAuth listener starts & cancels cleanly', async () => {
    const baseDir = makeTemp('agy-accounts-')

    expect(isContainedDir(baseDir, join(baseDir, 'acc_1'))).toBe(true)
    expect(isContainedDir(baseDir, join(baseDir, '..', 'escape'))).toBe(false)

    const disposableDir = join(baseDir, 'acc_disposable')
    mkdirSync(disposableDir, { recursive: true })
    saveAccountsFile(baseDir, {
      version: 1,
      accounts: [{ id: 'acc_disposable', alias: 'Disposable', dir: disposableDir, createdAt: 1 }],
    })
    expect(loadAccountsFile(baseDir).accounts).toHaveLength(1)

    const manager = new AccountsManager({
      baseDir,
      loginPort: 0,
      openBrowser: async () => false,
    })
    try {
      const started = await manager.startLogin({ mode: 'add', alias: 'Work' })
      expect(started.snapshot.auth.phase).toBe('waiting')
      const authUrl = new URL(started.snapshot.auth.authUrl!)
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256')
      expect(authUrl.searchParams.get('redirect_uri')).toMatch(/^http:\/\/localhost:\d+\/oauth-callback$/)

      // 真实 loopback HTTP 服务器响应非法 state 拒绝
      const badResp = await fetch(`${authUrl.searchParams.get('redirect_uri')}?code=x&state=wrong`)
      expect(badResp.status).toBe(400)

      // 取消登录释放端口
      const cancelled = await manager.cancelLogin()
      expect(cancelled.snapshot.auth.phase).toBe('cancelled')

      manager.activate('acc_disposable')
      expect(manager.active()?.id).toBe('acc_disposable')
      await manager.remove('acc_disposable')
      expect(manager.active()).toBeUndefined()
      expect(manager.snapshot().accounts).toEqual([])
      expect(manager.resolve(SYSTEM_ACCOUNT_ID)).toBeUndefined()
    } finally {
      await manager.dispose()
    }
  })

  it('imports accounts via refresh_token (raw, kv, JSON) and validates/persists credentials', async () => {
    expect(extractRefreshTokenInput('1//0e-raw-refresh-token')).toBe('1//0e-raw-refresh-token')
    expect(extractRefreshTokenInput('refresh_token=1//0e-kv-token')).toBe('1//0e-kv-token')
    expect(extractRefreshTokenInput(JSON.stringify({ refresh_token: '1//0e-flat-json' }))).toBe('1//0e-flat-json')
    expect(extractRefreshTokenInput(JSON.stringify({ token: { refresh_token: '1//0e-nested-json' } }))).toBe('1//0e-nested-json')
    expect(() => extractRefreshTokenInput('   ')).toThrow()
    expect(() => extractRefreshTokenInput('{"access_token":"only"}')).toThrow('refresh_token')
    expect(() => extractRefreshTokenInput('{bad json')).toThrow('JSON')

    const baseDir = makeTemp('agy-rt-accounts-')
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/token')) {
        return new Response(JSON.stringify({
          access_token: 'ya29.imported-access-token',
          expires_in: 3600,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url.includes('/userinfo')) {
        return new Response(JSON.stringify({ email: 'imported@example.com' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('not found', { status: 404 })
    }

    const manager = new AccountsManager({
      baseDir,
      fetchImpl: fakeFetch,
      randomId: () => 'acc_rt_1',
    })
    try {
      const outcome = await manager.importRefreshToken({
        mode: 'add',
        alias: 'RT Work',
        refreshToken: JSON.stringify({ token: { refresh_token: '1//0e-valid-rt-value' } }),
      })
      expect(outcome.snapshot.auth.phase).toBe('done')
      expect(outcome.snapshot.activeAccountId).toBe('acc_rt_1')
      const added = outcome.snapshot.accounts.find((a) => a.id === 'acc_rt_1')
      expect(added).toMatchObject({ alias: 'RT Work', email: 'imported@example.com', ready: true, active: true })

      const resolved = manager.resolve('acc_rt_1')
      const cliTokenRaw = JSON.parse(readFileSync(join(resolved!.home, ...CLI_TOKEN_SUBPATH), 'utf8')) as { token?: { refresh_token?: string } }
      expect(cliTokenRaw.token?.refresh_token).toBe('1//0e-valid-rt-value')

      // 系统账号不可通过 RT 覆盖
      await expect(manager.importRefreshToken({
        mode: 'relogin',
        id: SYSTEM_ACCOUNT_ID,
        refreshToken: '1//0e-valid-rt-value',
      })).rejects.toThrow()
    } finally {
      await manager.dispose()
    }
  })

  it('decodes go-keyring payloads (plain, hex, base64, hex+base64) and falls back to keyring only for system account', async () => {
    const rawJson = JSON.stringify({
      token: {
        access_token: 'ya29.test-access',
        refresh_token: '1//test-refresh',
        expiry: new Date(Date.now() + 600_000).toISOString(),
      },
    })
    const b64Wrapped = `go-keyring-base64:${Buffer.from(rawJson, 'utf8').toString('base64')}`
    const hexPlain = Buffer.from(`${rawJson}\n`, 'utf8').toString('hex')
    const hexB64 = Buffer.from(b64Wrapped, 'utf8').toString('hex')

    expect(JSON.parse(decodeKeyringPayload(rawJson))).toMatchObject({ token: { access_token: 'ya29.test-access' } })
    expect(JSON.parse(decodeKeyringPayload(b64Wrapped))).toMatchObject({ token: { refresh_token: '1//test-refresh' } })
    expect(JSON.parse(decodeKeyringPayload(hexPlain))).toMatchObject({ token: { access_token: 'ya29.test-access' } })
    expect(JSON.parse(decodeKeyringPayload(hexB64))).toMatchObject({ token: { refresh_token: '1//test-refresh' } })

    const emptyHome = makeTemp('agy-nokeyfile-')
    // 无 readKeyring（隔离账号）：找不到文件时直接空结果
    const isolated = await readCliTokenDetail(emptyHome)
    expect(isolated.state).toBeUndefined()

    // 传入 readKeyring（系统账号）：文件不存在时回退系统钥匙串
    const fromKeyring = await readCliTokenDetail(emptyHome, {
      readKeyring: async () => ({ status: 'ok', payload: hexB64 }),
    })
    expect(fromKeyring.source).toBe('keyring')
    expect(fromKeyring.state?.accessToken).toBe('ya29.test-access')
    expect(fromKeyring.state?.refreshToken).toBe('1//test-refresh')

    // 钥匙串被拒绝/锁定时返回可行动提示
    const deniedQuota = await fetchQuotaSnapshot({
      homedir: () => emptyHome,
      readKeyring: async () => ({ status: 'denied', note: 'User interaction is not allowed' }),
    })
    expect(deniedQuota.status).toBe('error')
    expect(deniedQuota.error?.code).toBe('token-missing')
    expect(deniedQuota.error?.message).toContain('системной связки ключей')

  })

  it('не запускает браузерную авторизацию, если отсутствуют официальный CLI и отдельный ACP-сервер', async () => {
    const openBrowser = vi.fn(async () => true)
    const manager = new AccountsManager({
      baseDir: makeTemp('agy-no-runtime-'),
      openBrowser,
      assertRuntimeAvailable: async () => {
        throw new Error('Исполняемый файл ACP-сервера не найден')
      },
    })
    try {
      await expect(manager.startLogin({ mode: 'add', alias: 'NoRuntime' })).rejects.toThrow('Исполняемый файл ACP-сервера не найден')
      expect(openBrowser).not.toHaveBeenCalled()
      expect(manager.snapshot().auth.phase).toBe('failed')
      expect(manager.snapshot().auth.authUrl).toBeUndefined()
    } finally {
      await manager.dispose()
    }
  })
})

describe.skipIf(!REAL_TESTS_ENABLED || REAL_CLI_TOKEN_ACCOUNTS.length === 0)('auth & accounts domain (real credentials)', () => {
  it('token-store imports real CLI token read-only and exchanges a fresh access token with Google OAuth', async () => {
    const sourceAccount = REAL_CLI_TOKEN_ACCOUNTS[0]!
    const srcCliFile = join(sourceAccount.home, ...CLI_TOKEN_SUBPATH)
    const tempHome = makeTemp('agy-real-home-')
    const copiedCliFile = join(tempHome, ...CLI_TOKEN_SUBPATH)
    mkdirSync(dirname(copiedCliFile), { recursive: true })
    copyFileSync(srcCliFile, copiedCliFile)
    const beforeCli = readFileSync(copiedCliFile, 'utf8')

    const realFetch = createRealProxiedFetch()
    try {
      const res = await ensureAcpCredentials({ homeDir: tempHome, fetchImpl: realFetch })
      expect(res.ready, `ensureAcpCredentials failed: ${res.note ?? ''}`).toBe(true)
      expect(res.status).toBe('imported')
      // CLI 原始文件严格只读、未被修改
      expect(readFileSync(copiedCliFile, 'utf8')).toBe(beforeCli)
      const acpToken = JSON.parse(readFileSync(res.tokenPath, 'utf8')) as { token?: string; refresh_token?: string }
      expect(typeof acpToken.token).toBe('string')
      expect(acpToken.token!.length).toBeGreaterThan(20)
      expect(typeof acpToken.refresh_token).toBe('string')
    } finally {
      await realFetch.close()
    }
  }, 60_000)

  it('code-assist fetches real quota summary from Cloud Code Assist for every logged-in account', async () => {
    const realFetch = createRealProxiedFetch()
    try {
      for (const account of REAL_CLI_TOKEN_ACCOUNTS) {
        const snap = await fetchQuotaSnapshot({
          homedir: () => account.home,
          fetchImpl: realFetch,
        })
        expect(snap.status, `账号 ${account.id} 取数失败: ${snap.error?.message ?? ''}`).toBe('ok')
        expect(snap.groups.length).toBeGreaterThan(0)
        const totalBuckets = snap.groups.reduce((sum, g) => sum + g.buckets.length, 0)
        expect(totalBuckets).toBeGreaterThan(0)
      }
    } finally {
      await realFetch.close()
    }
  }, 60_000)
})
