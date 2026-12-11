import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { afterEach, expect, it, vi } from 'vitest'
import { NATIVE_CLI_AUTH_FILES, runNativeRelogin, sanitizeCliAuthCode } from '../src/runtime/native-relogin.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const [tokenFile, settingsFile] = NATIVE_CLI_AUTH_FILES
const initial = '{ "token": {"access_token":"first","refresh_token":"durable","token_type":"Bearer"}, "extension":1 }'
const url = 'https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2Fcb&state=state&client_id=test&response_type=code'

// Синтетический CLI с полноценными NDJSON-потоками. Ни один внешний процесс не запускается.
function fixture(mode: 'spawnError' | 'doneError' | 'teardownError' | 'ok' | 'reject' | 'empty' | 'timeout' | 'abort' | 'loginError' | 'interactive' | 'missing') {
  const stage = mkdtempSync(join(tmpdir(), 'native-relogin-')); roots.push(stage)
  const exe = join(stage, '..', 'fake-agy.exe'); const specs: SubprocessSpawnSpec[] = []; const methods: string[] = []
  const controller = new AbortController(); const onAuthUrl = vi.fn(); const events: string[] = []; let stopped = 0
  let probeSnapshot = '', unlistedCopied = false
  const subprocess = { spawn(spec: SubprocessSpawnSpec) {
    specs.push(spec)
    if (mode === 'spawnError') throw Object.assign(new Error(`raw-secret ${url}`), { code: 'EACCES' })
    const home = spec.env!.HOME!; const login = spec.argv.includes('--login') || spec.env?.AGY_LOGIN_EXECUTABLE === exe
    const stdout = new PassThrough(); const stderr = new PassThrough()
    if (!login) { probeSnapshot = readFileSync(join(home, tokenFile), 'utf8'); unlistedCopied = existsSync(join(home, 'extra.json')) }
    const stdin = new Writable({ write(chunk, _, cb) {
      const req = JSON.parse(String(chunk)); methods.push(req.method)
      if (mode === 'interactive' && req.method === 'session/new') { stderr.write(`Open the following link to authenticate the ACP server: ${url}\n`); cb(); return }
      if (req.method === 'session/new' && mode === 'ok') writeFileSync(join(home, tokenFile), initial.replace('first', 'confirmed'))
      const reply = req.method === 'initialize' ? { result: { protocolVersion: 1 } } : mode === 'reject' ? { error: { code: -32000, message: `raw-secret ${url}` } }
        : { result: { sessionId: 'native', configOptions: [{ type: 'select', category: 'model', id: 'm', options: mode === 'empty' ? [] : [{ value: 'gemini', name: 'Model' }] }] } }
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...reply }) + '\n'); cb()
    } })
    let done!: (value: {exitCode: number | null; signal?: string}) => void
    let fail!: (e: Error) => void
    const pending = new Promise<{exitCode:number | null; signal?: string}>((r,j) => { done = r; fail = j })
    if (login) queueMicrotask(() => {
      stderr.write(`ignore https://evil.invalid/?token=raw-secret\n${url.slice(0,20)}`); stderr.write(url.slice(20)+'\n')
      if (mode === 'doneError') { fail(new Error(`proxyconnect ${url}`)); return }
      if (mode === 'loginError') {
        stdout.write(`private ${url}\npermission denied\nbind failed\nno such host\nproxyconnect\nbrowser unavailable\nnot a ter`); stdout.write('minal')
        stderr.write('requires a TTY'); done({exitCode: 19, signal: 'SIGTERM'}); return
      }
      if (mode === 'timeout') return
      if (mode === 'abort') { controller.abort(); return }
      mkdirSync(dirname(join(home, tokenFile)), { recursive: true })
      if (mode !== 'missing') writeFileSync(join(home, tokenFile), initial)
      writeFileSync(join(home, settingsFile), '{"auth":{"source":"CLI"}}')
      writeFileSync(join(home,'extra.json'), 'never copied')
      done({exitCode: 0})
    })
    return {stdin,stdout,stderr,done:pending,terminate() {stopped++; done({exitCode:1}); stdout.end(); stderr.end()},waitForExit:async()=>{ if (mode === 'teardownError') throw Error(`access denied ${home}`); return true }}
  } }
  return { stage, exe, specs, methods, onAuthUrl, events, stopped:()=>stopped, snapshot:()=>probeSnapshot, copied:()=>unlistedCopied,
    run:(terminal = false)=>runNativeRelogin({terminal, subprocess:subprocess as never, executable:exe,stageHome:stage,signal:controller.signal,loginTimeoutMs:mode==='timeout'?60:1000,probeTimeoutMs:1000,onAuthUrl,onDiagnostic: event => { events.push(event) }}) }
}

it('вход и подтверждение на одном exe, холодная проба только с разрешёнными файлами, без prompt/второго входа', async () => {
  const f = fixture('ok'); const result = await f.run()
  expect(f.specs.map(s=>s.argv)).toEqual([[f.exe,'acp','--login'],[f.exe,'acp']]); expect(f.methods).toEqual(['initialize','session/new'])
  expect(f.snapshot()).toBe(initial); expect(f.copied()).toBe(false); expect(f.specs[1]!.env!.HOME).not.toBe(f.stage)
  expect(f.specs[1]!.env).toMatchObject({AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'true',AGY_UNIFIED_LOGIN:'false',BROWSER:expect.any(String)})
  expect(result.files).toEqual([tokenFile,settingsFile]); expect(result.accessToken).toBe('confirmed'); expect(readFileSync(join(f.stage,tokenFile),'utf8')).toContain('confirmed')
  expect(f.onAuthUrl.mock.calls).toEqual([[url]]); expect(f.stopped()).toBe(2); expect(existsSync(f.specs[1]!.env!.HOME!)).toBe(false)
})

it.each(['reject','empty','interactive','timeout','abort','loginError','missing'] as const)('отказ %s прекращает процесс и не раскрывает сырые данные CLI',async mode=>{
  const f = fixture(mode); const error = await f.run().then(()=>undefined,e=>e as Error)
  expect(error).toBeInstanceOf(Error); expect(error!.message).not.toMatch(/https:|raw-secret|state=/)
  expect(f.methods).not.toContain('session/prompt'); expect(f.stopped()).toBe(f.specs.length)
  expect(readdirSync(f.stage).some(n=>n.startsWith('.probe-'))).toBe(false)
})

it('диагностика отличает потоки, фрагментированные строки и exit status, не раскрывая их содержимого', async () => {
  const f = fixture('loginError'); await expect(f.run()).rejects.toThrow()
  for (const reason of ['unknown','access','bind','network','proxy','browser','tty']) expect(f.events).toContain(`login.stdout reason=${reason}`)
  expect(f.events).toContain('login.stderr reason=tty'); expect(f.events).toContain('login.exit code=19 signal=SIGTERM')
  expect(f.events).toContain('login.spawn argv=agy acp --login stdin=ignore')
  expect(f.events.join('\n')).not.toMatch(/https:|raw-secret|state=|private|[/\\]/)
})

it.each([['spawnError','login.spawn.failed reason=access'],['doneError','login.done.failed reason=proxy'],['teardownError','login.teardown.failed reason=access'],['empty','probe.catalog.invalid']] as const)('локализует отказ %s безопасным событием', async (mode, event) => {
  const f = fixture(mode); await expect(f.run()).rejects.toThrow(); expect(f.events).toContain(event)
  expect(f.events.join('\n')).not.toMatch(/https:|raw-secret|state=|[/\\]/)
})

it.skipIf(process.platform !== 'win32')('терминальный вход наследует изолированный HOME и не перехватывает ввод, вывод или OAuth-ссылку', async () => {
  const f = fixture('ok'); await f.run(true)
  const [login, probe] = f.specs
  expect(login!.argv[0]).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i)
  expect(login!.argv.at(-1)).toContain("-ArgumentList 'acp','--login'")
  expect(login!.argv.at(-1)).not.toContain(f.exe); expect(login!.argv.at(-1)).not.toContain(f.stage)
  expect(login!.env).toMatchObject({HOME:f.stage, AGY_LOGIN_EXECUTABLE:f.exe, AGY_UNIFIED_LOGIN:'false'})
  expect(login!.stdio).toEqual({stdin:'ignore',stdout:'pipe',stderr:'pipe'})
  expect(f.events).toContain('login.spawn argv=agy acp --login console=visible')
  expect(f.events.join('\n')).not.toMatch(/login\.std|state=|raw-secret/); expect(f.onAuthUrl).not.toHaveBeenCalled()
  expect(probe!.argv).toEqual([f.exe, 'acp']); expect(probe!.stdio?.stdin).toBe('pipe')
})

it.skipIf(process.platform !== 'win32')('отмена видимого входа останавливает управляемое дерево и не запускает проверку', async () => {
  const f = fixture('abort'); await expect(f.run(true)).rejects.toThrow('отменён')
  expect(f.stopped()).toBe(1); expect(f.specs).toHaveLength(1); expect(f.specs[0]!.signal?.aborted).toBe(true)
})

it('отказывается запускать CLI в непустом HOME',async()=>{
  const f=fixture('ok'); writeFileSync(join(f.stage,'preserve'),'old'); await expect(f.run()).rejects.toThrow('изолированный каталог'); expect(f.specs).toHaveLength(0)
})

it('режим noBrowser запускает agy login --no-browser, передаёт код в stdin и подтверждает профиль холодной пробой', async () => {
  const stage = mkdtempSync(join(tmpdir(), 'native-nobrowser-')); roots.push(stage)
  const exe = join(stage, '..', 'fake-agy')
  const noBrowserUrl = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=st123'
  const specs: SubprocessSpawnSpec[] = []; const events: string[] = []; const receivedStdin: string[] = []
  let submitFn: ((raw: string) => void) | undefined
  const onAuthUrl = vi.fn()
  const subprocess = { spawn(spec: SubprocessSpawnSpec) {
    specs.push(spec)
    const home = spec.env!.HOME!
    const isLogin = spec.argv[1] === 'login'
    const stdout = new PassThrough(); const stderr = new PassThrough()
    let done!: (value: { exitCode: number | null; signal?: string }) => void
    const pending = new Promise<{ exitCode: number | null; signal?: string }>(r => { done = r })
    const stdin = new Writable({ write(chunk, _, cb) {
      const text = String(chunk)
      if (isLogin) {
        receivedStdin.push(text)
        mkdirSync(dirname(join(home, tokenFile)), { recursive: true })
        writeFileSync(join(home, tokenFile), initial)
        done({ exitCode: 0 })
        cb(); return
      }
      const req = JSON.parse(text)
      if (req.method === 'session/new') writeFileSync(join(home, tokenFile), initial.replace('first', 'confirmed'))
      const reply = req.method === 'initialize'
        ? { result: { protocolVersion: 1 } }
        : { result: { sessionId: 'native-nb', configOptions: [{ type: 'select', category: 'model', id: 'm', options: [{ value: 'gemini', name: 'Model' }] }] } }
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...reply }) + '\n'); cb()
    } })
    if (isLogin) queueMicrotask(() => {
      stdout.write(`Open this URL in a browser to sign in with Google:\n\n  ${noBrowserUrl}\n\nPaste the authorization code (or full callback URL) and press Enter:\n`)
    })
    return { stdin, stdout, stderr, done: pending, terminate() { done({ exitCode: 1 }); stdout.end(); stderr.end() }, waitForExit: async () => true }
  } }

  const promise = runNativeRelogin({
    noBrowser: true, subprocess: subprocess as never, executable: exe, stageHome: stage,
    loginTimeoutMs: 2000, probeTimeoutMs: 2000,
    onCodePrompt: fn => { submitFn = fn },
    onAuthUrl: u => { onAuthUrl(u); submitFn?.('  4/0SecretAuthCode123  ') },
    onDiagnostic: e => { events.push(e) },
  })
  const result = await promise
  expect(specs.map(s => s.argv)).toEqual([[exe, 'login', '--no-browser'], [exe, 'acp']])
  expect(specs[0]!.stdio).toEqual({ stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
  expect(specs[0]!.env).toMatchObject({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', AGY_UNIFIED_LOGIN: 'false', BROWSER: expect.any(String) })
  expect(onAuthUrl.mock.calls).toEqual([[noBrowserUrl]])
  expect(receivedStdin).toEqual(['4/0SecretAuthCode123\n'])
  expect(result.accessToken).toBe('confirmed')
  expect(events).toContain('login.spawn argv=agy login --no-browser stdin=pipe')
  expect(events).toContain('login.code.submitted')
  expect(events.join('\n')).not.toMatch(/4\/0SecretAuthCode123|https:|st123/)
})

it('режим noBrowser сообщает о неподдерживаемой версии CLI и об отклонённом коде, не раскрывая сырой вывод', async () => {
  for (const scenario of ['unsupported', 'invalid_grant'] as const) {
    const stage = mkdtempSync(join(tmpdir(), `native-nb-${scenario}-`)); roots.push(stage)
    const exe = join(stage, '..', 'fake-agy')
    const events: string[] = []
    let submitFn: ((raw: string) => void) | undefined
    const noBrowserUrl = 'https://accounts.google.com/o/oauth2/auth?client_id=test&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=st1'
    const subprocess = { spawn() {
      const stdout = new PassThrough(); const stderr = new PassThrough()
      let done!: (value: { exitCode: number | null }) => void
      const pending = new Promise<{ exitCode: number | null }>(r => { done = r })
      const stdin = new Writable({ write(_chunk, _, cb) {
        if (scenario === 'invalid_grant') {
          stderr.write('Error: token exchange failed: oauth2: "invalid_grant" "Malformed auth code." raw-secret\n')
          done({ exitCode: 1 })
        }
        cb()
      } })
      queueMicrotask(() => {
        if (scenario === 'unsupported') {
          stderr.write('Error: unexpected argument "login". raw-secret\n')
          done({ exitCode: 2 })
        } else {
          stdout.write(`  ${noBrowserUrl}\n`)
        }
      })
      return { stdin, stdout, stderr, done: pending, terminate() { done({ exitCode: 1 }); stdout.end(); stderr.end() }, waitForExit: async () => true }
    } }

    const err = await runNativeRelogin({
      noBrowser: true, subprocess: subprocess as never, executable: exe, stageHome: stage,
      onCodePrompt: fn => { submitFn = fn },
      onAuthUrl: () => { submitFn?.('bad-code') },
      onDiagnostic: e => { events.push(e) },
    }).then(() => undefined, e => e as Error)

    expect(err).toBeInstanceOf(Error)
    expect(err!.message).toContain(scenario === 'unsupported' ? 'не поддерживает вход через agy login --no-browser' : 'Код авторизации отклонён Google')
    expect(err!.message).not.toContain('raw-secret')
    expect(events).toContain(`login.stderr reason=${scenario}`)
    expect(events.join('\n')).not.toMatch(/raw-secret|bad-code/)
  }
})

it('sanitizeCliAuthCode принимает чистый код и callback URL, отклоняет пробелы, переносы строк и URL без code', () => {
  expect(sanitizeCliAuthCode(' 4/0Abc_123-xyz ')).toBe('4/0Abc_123-xyz')
  expect(sanitizeCliAuthCode('https://antigravity.google/oauth-callback?state=s&code=4/0Abc')).toBe('https://antigravity.google/oauth-callback?state=s&code=4/0Abc')
  expect(() => sanitizeCliAuthCode('   ')).toThrow('Вставьте код')
  expect(() => sanitizeCliAuthCode('code1\ncode2')).toThrow('пробелов и переносов')
  expect(() => sanitizeCliAuthCode('code1 code2')).toThrow('пробелов и переносов')
  expect(() => sanitizeCliAuthCode('https://antigravity.google/oauth-callback?state=s')).toThrow('отсутствует параметр code')
  expect(() => sanitizeCliAuthCode('https://antigravity.google/oauth-callback?error=access_denied')).toThrow('access_denied')
})
