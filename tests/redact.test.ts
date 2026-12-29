import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it } from 'vitest'
import { AcpRuntimeManager } from '../src/runtime/acp-runtime.js'
import {
  fetchAgyConversationsSummary,
  fetchAgyModels,
  fetchAgyUsage,
  maintainAgyConversations,
} from '../src/runtime/agy-cli.js'
import { redactSensitiveText } from '../src/runtime/redact.js'

describe('redactSensitiveText', () => {
  it('空值安全', () => {
    expect(redactSensitiveText(undefined)).toBe('')
    expect(redactSensitiveText(null)).toBe('')
    expect(redactSensitiveText('')).toBe('')
  })

  it('打码 OAuth 授权 URL 的一次性凭据参数，保留其余上下文', () => {
    const line =
      'Open the following link to authenticate the ACP server:' +
      ' https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=1071.apps.googleusercontent.com' +
      '&redirect_uri=http%3A%2F%2F127.0.0.1%3A53391%2F&scope=a%20b&state=SEKRITSTATE' +
      '&access_type=offline&code_challenge=SEKRITCHALLENGE&code_challenge_method=S256'
    const redacted = redactSensitiveText(line)
    expect(redacted).not.toContain('SEKRITSTATE')
    expect(redacted).not.toContain('SEKRITCHALLENGE')
    // 非敏感参数保留，诊断信息仍然可用。
    expect(redacted).toContain('code_challenge=***')
    expect(redacted).toContain('client_id=1071.apps.googleusercontent.com')
    expect(redacted).toContain('redirect_uri=')
    expect(redacted).toContain('access_type=offline')
  })

  it('打码 URL userinfo 中的用户名密码（含密码中带 @ 的场景，不误伤 query 邮箱）', () => {
    expect(redactSensitiveText('dial via http://alice:hunter2@127.0.0.1:7890 failed')).toBe(
      'dial via http://***@127.0.0.1:7890 failed',
    )
    expect(redactSensitiveText('dial via http://user:p@ss@host:7890/path failed')).toBe(
      'dial via http://***@host:7890/path failed',
    )
    expect(redactSensitiveText('http://user:p@ss@host')).toBe('http://***@host')
    expect(redactSensitiveText('https://example.com/profile?email=alice@example.com')).toBe(
      'https://example.com/profile?email=alice@example.com',
    )
  })

  it('不误伤日志中的 exit code / code=EPERM / JSON code，但仍打码 URL query 中的 code', () => {
    expect(redactSensitiveText('process failed with exit code: 1')).toBe('process failed with exit code: 1')
    expect(redactSensitiveText('rename failed code=EPERM errno=-1')).toBe('rename failed code=EPERM errno=-1')
    expect(redactSensitiveText('{"code":"ENOENT","message":"missing"}')).toBe('{"code":"ENOENT","message":"missing"}')
    expect(redactSensitiveText('https://accounts.google.com/cb?code=4/0AsecretCodeValue&scope=email')).toBe(
      'https://accounts.google.com/cb?code=***&scope=email',
    )
  })

  it('打码 HTML 转义的 &amp; 查询参数', () => {
    const htmlUrl =
      'https://accounts.google.com/o/oauth2/v2/auth?code=4/0Asecret&amp;state=STATE123&amp;client_id=cid.apps.googleusercontent.com&amp;access_token=TOK456'
    const redacted = redactSensitiveText(htmlUrl)
    expect(redacted).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth?code=***&amp;state=***&amp;client_id=cid.apps.googleusercontent.com&amp;access_token=***',
    )
  })

  it('打码裸 Google access/refresh token、API Key 与 JWT', () => {
    expect(redactSensitiveText('token leaked: ya29.a0AfB_byC1234567890.-_xyz done')).toBe('token leaked: *** done')
    expect(redactSensitiveText('rt=1//0gAbCdEfGhIjKlMnOpQrStUvWxYz done')).toBe('rt=*** done')
    expect(redactSensitiveText('google key AIzaSyD-1234567890abcdefghijklm')).toBe('google key ***')
    const jwt =
      'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    expect(redactSensitiveText(`id=${jwt} end`)).toBe('id=*** end')
  })

  it('打码 camelCase 键与敏感 HTTP header（accessToken/refreshToken/idToken/clientSecret/authorization/cookie/set-cookie/x-agy-otel-token/csrf_token）', () => {
    const json =
      '{"accessToken":"A1","refreshToken":"R2","idToken":"I3","clientSecret":"C4","authorization":"RawAuth","cookie":"sid=1","set-cookie":"sid=2","x-agy-otel-token":"O5","csrf_token":"X6"}'
    const redactedJson = redactSensitiveText(json)
    for (const secret of ['A1', 'R2', 'I3', 'C4', 'RawAuth', 'sid=1', 'sid=2', 'O5', 'X6']) {
      expect(redactedJson).not.toContain(secret)
    }
    expect(redactSensitiveText('Authorization: RawSecretHeaderValue')).toBe('Authorization: ***')
    expect(redactSensitiveText('Cookie: session_id=SEKRIT_COOKIE; theme=dark')).toBe('Cookie: ***; theme=dark')
    expect(redactSensitiveText('Set-Cookie: sid=SEKRIT_SET_COOKIE; HttpOnly')).toBe('Set-Cookie: ***; HttpOnly')
    expect(redactSensitiveText('x-agy-otel-token: otel-secret-12345')).toBe('x-agy-otel-token: ***')
    expect(redactSensitiveText('csrf_token=csrf-secret-999')).toBe('csrf_token=***')
  })

  it('打码裸键值对（不在 URL 里的授权片段）', () => {
    expect(redactSensitiveText('state=SEKRITSTATE and code_challenge: SEKRITCHALLENGE')).toBe(
      'state=*** and code_challenge: ***',
    )
  })

  it('打码 Bearer 凭据头（额度取数等错误文本可能携带）', () => {
    expect(redactSensitiveText('HTTP 401 for Authorization: Bearer ya29.test-token-abcdef123456')).toBe(
      'HTTP 401 for Authorization: Bearer ***',
    )
    expect(redactSensitiveText('Bearer abc')).toBe('Bearer abc')
  })

  it('不动与凭据无关的文本', () => {
    const line =
      'I1015 12:57:06 main.py:118] Starting AGY ACP Server...\n' +
      'settings: path=C:\\Users\\x\\.gemini\\antigravity-acp\\settings.json status=missing'
    expect(redactSensitiveText(line)).toBe(line)
  })

  it('JSON 与 Python dict 的敏感字段也打码，包括转义引号', () => {
    for (const input of [
      '{"access_token":"FAKE_TOKEN"}',
      "{'refresh_token': 'FAKE_TOKEN'}",
      '{"client_secret":"FAKE_TOKEN\\"tail"}',
    ]) {
      expect(redactSensitiveText(input)).not.toContain('FAKE_TOKEN')
      expect(redactSensitiveText(input)).toContain('***')
    }
  })

  it('真实观测到的官方 stderr 行样例不再泄露 state/code_challenge', () => {
    const stderr = [
      'google\\api_core\\_python_version_support.py:232: FutureWarning: ...',
      'I1015 13:01:19 credential_manager.py:561] Credentials missing or invalid. Launching browser login flow...',
      'Open the following link to authenticate the ACP server:' +
        ' https://accounts.google.com/o/oauth2/v2/auth?client_id=1071.apps.googleusercontent.com' +
        '&redirect_uri=http%3A%2F%2F127.0.0.1%3A53391%2F&state=YNR7UsA2SsdJmKSLcfTF6oRZrfZIkL' +
        '&access_type=offline&prompt=consent&code_challenge=XRXkT6wFekKwDpzepX6Ep4njpkHgEpyvEGsH4S88lpE' +
        '&code_challenge_method=S256',
    ].join('\n')
    const redacted = redactSensitiveText(stderr)
    expect(redacted).not.toContain('YNR7UsA2SsdJmKSLcfTF6oRZrfZIkL')
    expect(redacted).not.toContain('XRXkT6wFekKwDpzepX6Ep4njpkHgEpyvEGsH4S88lpE')
    expect(redacted).toContain('Launching browser login flow')
  })

  it('P2 #5: 打码 Go encoding/json 转义的 \\u0026 查询参数且不误伤后续非敏感参数', () => {
    const goJson =
      '{"auth_url":"https://accounts.google.com/o/oauth2/v2/auth?code=SEKRITCODE\\u0026client_id=1071.apps.googleusercontent.com\\u0026state=SEKRITSTATE\\u0026code_challenge=SEKRITCHALLENGE\\u0026access_token=SEKRITACCESS\\u0026code_challenge_method=S256"}'
    const redacted = redactSensitiveText(goJson)
    expect(redacted).not.toContain('SEKRITCODE')
    expect(redacted).not.toContain('SEKRITSTATE')
    expect(redacted).not.toContain('SEKRITCHALLENGE')
    expect(redacted).not.toContain('SEKRITACCESS')
    expect(redacted).toContain('?code=***\\u0026client_id=1071.apps.googleusercontent.com')
    expect(redacted).toContain(
      '\\u0026state=***\\u0026code_challenge=***\\u0026access_token=***\\u0026code_challenge_method=S256',
    )
  })

  it('P2 #5: 打码 Proxy-Authorization / Authorization Basic 凭据头', () => {
    expect(redactSensitiveText('407 Proxy-Authorization: Basic dXNlcjpwYXNzMTIzNDU2')).toBe(
      '407 Proxy-Authorization: Basic ***',
    )
    expect(redactSensitiveText('Authorization: basic YWxpY2U6c2VjcmV0')).toBe('Authorization: basic ***')
    expect(redactSensitiveText('Basic abc')).toBe('Basic abc')
  })

  it('P2 #5: agy-cli 与 acp-runtime 一律先脱敏后截断，截断线切过 Bearer/access_token 前缀时绝不泄露尾部密文', async () => {
    const secretBearer = 'SECRET_BEARER_TAIL_9876543210'
    const secretQuery = 'SECRET_ACCESS_TAIL_1234567890'
    // 构造让 "Bearer " 恰好落在倒数第 303..297 字符处（先 slice(-300) 会切掉 "Bearer " 导致密文裸露）
    const makeStraddling = (tailLimit: number, prefix: string, secret: string): string => {
      const fillerTail = 'x'.repeat(tailLimit - secret.length - 2)
      return `${'p'.repeat(400)}${prefix}${secret} ${fillerTail}`
    }

    const stderr300 = makeStraddling(300, 'Authorization: Bearer ', secretBearer)
    // 确认先 slice 后脱敏确实会泄露，证明测试覆盖了真实边界
    expect(redactSensitiveText(stderr300.slice(-300))).toContain(secretBearer)
    expect(redactSensitiveText(stderr300).slice(-300)).not.toContain(secretBearer)

    const failRun300 = async () => ({ exitCode: 1, stdout: '', stderr: stderr300 })
    await expect(fetchAgyModels(failRun300, '/usr/bin/agy')).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && !err.message.includes(secretBearer),
    )
    await expect(fetchAgyConversationsSummary(failRun300, '/usr/bin/agy')).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && !err.message.includes(secretBearer),
    )
    await expect(maintainAgyConversations(failRun300, '/usr/bin/agy', 'compact')).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && !err.message.includes(secretBearer),
    )
    await expect(maintainAgyConversations(failRun300, '/usr/bin/agy', 'clean-old')).rejects.toSatisfy(
      (err: unknown) => err instanceof Error && !err.message.includes(secretBearer),
    )

    const stderr500 = makeStraddling(500, 'https://example.invalid/cb?access_token=', secretQuery)
    expect(redactSensitiveText(stderr500.slice(-500))).toContain(secretQuery)
    const usageRes = await fetchAgyUsage(async () => ({ exitCode: 1, stdout: '', stderr: stderr500 }), '/usr/bin/agy')
    expect(usageRes.status).toBe('error')
    expect(usageRes.error?.message).not.toContain(secretQuery)

    // acp-runtime.ts 240 字节 stderr 尾部截断同样必须先脱敏再截断
    const stderr240 = makeStraddling(240, 'Authorization: Bearer ', secretBearer)
    expect(redactSensitiveText(stderr240.slice(-240))).toContain(secretBearer)
    const dir = mkdtempSync(join(tmpdir(), 'agy-redact-rt-'))
    try {
      const fakeBin = join(dir, 'agy')
      writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })
      const subprocess = {
        spawn() {
          const stdin = new PassThrough()
          const stdout = new PassThrough()
          // 立即 EOF 令 initialize 失败并落入 catch 拼 stderr 尾部
          stdout.end()
          return {
            stdin,
            stdout,
            stderr: null,
            control: undefined,
            collected: {
              stderr: { readFrom: () => ({ text: stderr240, nextOffset: stderr240.length, truncated: false }) },
            },
            done: Promise.resolve({ exitCode: 1, signal: null }),
            terminate: () => undefined,
            waitForExit: async () => true,
          } as unknown as SubprocessHandle
        },
      } as unknown as SubprocessRuntime
      const tokenDir = join(dir, '.gemini', 'antigravity-cli')
      mkdirSync(tokenDir, { recursive: true })
      writeFileSync(join(tokenDir, 'antigravity-oauth-token'), 'test-token\n')
      const manager = new AcpRuntimeManager({
        subprocess,
        readConfig: () => ({ agyCliPath: fakeBin }),
        resolveAccount: () => ({ id: 'acc-redact', alias: 'Redact', revision: 1, home: dir, dir }),
        disableManagedAgent: true,
        checkLowIntegrity: async () => false,
      })
      try {
        await expect(manager.getLink({})).rejects.toSatisfy(
          (err: unknown) => err instanceof Error && !err.message.includes(secretBearer),
        )
      } finally {
        await manager.dispose()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
