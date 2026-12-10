// Ручной smoke для изолированной среды. Не входит в npm test и ничего не ищет в рабочем профиле.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { join, isAbsolute, dirname } from 'node:path'
import { tmpdir } from 'node:os'

if (process.argv.length !== 5 || process.argv[2] !== '--approved-isolated-once' || !process.argv.slice(3).every(isAbsolute)) {
  console.log('BLOCKED'); process.exit(2)
}
const [binary, fixture] = process.argv.slice(3).map(p => realpathSync(p))
// Тестовый HOME и файл-маркер создаёт оператор в одобренной изоляции; обычный аккаунт не подставлять.
const home = realpathSync(join(fixture, 'account'))
assert.equal(dirname(home), fixture)
writeFileSync(join(fixture, 'smoke-once.used'), 'START\n', { flag: 'wx', mode: 0o600 })
const cwd = mkdtempSync(join(tmpdir(), 'acp-smoke-empty-'))
const status = s => appendFileSync(join(fixture, 'smoke-once.used'), `${s}\n`)
const active = new Set()
let attempts = 0
// Разрешаем только штатный процесс проверенной сборки и системный icacls для проверки MIC.
function spawnChecked({ argv, env, signal }) {
  const acl = process.platform === 'win32' && argv[0] === 'icacls' && argv.length === 2 && realpathSync(argv[1]) === binary
  if (!acl) {
    assert.equal(realpathSync(argv[0]), binary)
    assert.equal(++attempts, 1)
    assert.equal(env?.HOME, home)
    const allowed = /^(SystemRoot|SystemDrive|windir|ComSpec|PATHEXT|PATH|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|USERNAME|USER|USERDOMAIN|LOCALAPPDATA|APPDATA|TEMP|TMP|TMPDIR|GEMINI_CLI_HOME|ANTIGRAVITY_GEMINI_DIR|ANTIGRAVITY_APP_DATA_DIR|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|ANTIGRAVITY_FORCE_FILE_STORAGE)$/i
    assert(Object.keys(env).every(key => allowed.test(key)))
    assert(!argv.some(a => /skip-permissions/i.test(a)))
  }
  // Не расширяем окружение, сформированное штатным launcher; системной утилите не нужны секреты.
  const child = spawn(acl ? join(process.env.SystemRoot, 'System32', 'icacls.exe') : binary, argv.slice(1), {
    env: acl ? { SystemRoot: process.env.SystemRoot } : env, cwd, windowsHide: true,
    stdio: [acl ? 'ignore' : 'pipe', 'pipe', 'ignore'], signal,
  })
  active.add(child)
  let output = ''
  if (acl) child.stdout.on('data', data => { output = (output + data).slice(-32768) })
  const done = new Promise(resolve => {
    child.once('error', () => resolve({ exitCode: -1 }))
    child.once('close', (exitCode, sig) => { active.delete(child); resolve({ exitCode, signal: sig }) })
  })
  return { stdin: child.stdin, stdout: child.stdout, done, terminate: () => child.kill(),
    collected: acl ? { stdout: { readFrom: () => ({ text: output }) } } : {},
    waitForExit: abort => Promise.race([done.then(() => true), new Promise(resolve => {
      if (abort?.aborted) resolve(false); else abort?.addEventListener('abort', () => resolve(false), { once: true })
    })]) }
}
let manager, result = 'BLOCKED'
try {
  const { AcpRuntimeManager } = await import('../dist/runtime/acp-runtime.js')
  manager = new AcpRuntimeManager({ subprocess: { spawn: spawnChecked }, readConfig: () => ({ binaryPath: binary }),
    resolveAccount: () => ({ id: 'smoke', revision: 1, alias: 'smoke', dir: home, home, system: false }) })
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(90_000)])
  let text = ''
  const link = await manager.getLink({
    onRequestPermission() { abort.abort(); return { outcome: { outcome: 'cancelled' } } },
    onUnexpectedAgentRequest() { abort.abort() },
    onSessionUpdate({ update }) {
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') abort.abort()
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') { text += update.content.text; if (text.length > 32) abort.abort() }
    },
  }, signal)
  const { sessionId } = await link.newSession({ cwd, mcpServers: [] }, { signal })
  signal.throwIfAborted(); status('PROMPT'); result = 'FAIL'
  const response = await link.prompt({ sessionId, prompt: [{ type: 'text', text: 'Ответь ровно OK, латиницей' }] }, { signal })
  if (!signal.aborted && response.stopReason === 'end_turn' && text.trim() === 'OK') result = 'OK'
} catch { /* Сырой текст ошибок и ответов в отчёт не попадает. */ }
finally {
  try { await manager?.dispose() } catch { result = 'FAIL' }
  for (const child of active) child.kill()
  status(result); console.log(result); process.exitCode = result === 'OK' ? 0 : 1
}
