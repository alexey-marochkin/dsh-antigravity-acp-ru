import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { constants } from 'node:os'
import type { Readable } from 'node:stream'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { CLI_TOKEN_SUBPATH, isTokenUsable, parseTokenState } from '../auth/token-store.js'
import { AgentLink, agentStreamFromSubprocess } from '../protocol/agent-link.js'
import { findModelSelector } from '../session/model-router.js'
import { withAbort } from './abort.js'
import { buildSubprocessEnv } from './process-env.js'
import type { ProxySettings } from './proxy.js'
import { isInteractiveAuthStderr } from './redact.js'

const tokenFile = join(...CLI_TOKEN_SUBPATH)
const settingsFile = join(dirname(tokenFile), 'settings.json')
export const NATIVE_CLI_AUTH_FILES = [tokenFile, settingsFile] as const

export interface NativeReloginOptions {
  subprocess: SubprocessRuntime
  executable: string
  /** Новый приватный пустой каталог. Его удаляет владелец после commit/отказа. */
  stageHome: string
  signal?: AbortSignal
  /** Только явная кнопка Windows Desktop, не применяется к проверочному ACP. */
  terminal?: boolean
  /** Режим `agy login --no-browser` с передачей кода/callback URL через stdin. */
  noBrowser?: boolean
  proxy?: ProxySettings
  loginTimeoutMs?: number
  probeTimeoutMs?: number
  onAuthUrl?: (url: string) => void
  /** Регистрирует одноразовый приёмник кода/URL обратного вызова для `noBrowser`. */
  onCodePrompt?: (submit: (codeOrUrl: string) => void) => void
  /** Только нормализованные этапы и коды; без вывода CLI, путей и URL. */
  onDiagnostic?: (event: string) => void
}

export interface NativeReloginResult {
  /** Только для проверки userinfo, не помещать в RPC, диагностику или снимок UI. */
  accessToken: string
  configOptions: SessionConfigOption[]
  files: readonly string[]
}

// Проверяет код авторизации или callback URL перед записью одной строкой в stdin CLI.
export function sanitizeCliAuthCode(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Вставьте код авторизации или полный URL обратного вызова.')
  if (trimmed.length > 4096) throw new Error('Введённая строка слишком длинная.')
  if (/[\s\0]/.test(trimmed)) throw new Error('Код авторизации или URL не должны содержать пробелов и переносов строк.')
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL
    try { parsed = new URL(trimmed) } catch { throw new Error('Некорректный URL обратного вызова.') }
    const oauthError = parsed.searchParams.get('error')
    if (oauthError) throw new Error(`Google вернул ошибку авторизации (${oauthError.replace(/[^\w.-]/g, '').slice(0, 64) || 'error'}).`)
    if (!parsed.searchParams.get('code')?.trim()) throw new Error('В URL обратного вызова отсутствует параметр code.')
  }
  return trimmed
}

// Из вывода CLI передаём в UI только полную ссылку Google OAuth с допустимым callback.
function loginUrl(line: string, allowNoBrowserCallback = false): string | undefined {
  for (const match of line.matchAll(/https:\/\/[^\s"'<>\x1b]+/g)) {
    try {
      const u = new URL(match[0])
      if (u.origin !== 'https://accounts.google.com' || u.username || u.password || u.hash || !['/o/oauth2/auth', '/o/oauth2/v2/auth'].includes(u.pathname)) continue
      if (u.searchParams.get('response_type') !== 'code' || !u.searchParams.get('state') || !u.searchParams.get('client_id')) continue
      const redirect = new URL(u.searchParams.get('redirect_uri') ?? '')
      if (redirect.username || redirect.password || redirect.hash) continue
      if (redirect.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname)) return u.href
      if (allowNoBrowserCallback && redirect.origin === 'https://antigravity.google' && redirect.pathname === '/oauth-callback') return u.href
    } catch { /* Частичные и посторонние ссылки отбрасываются. */ }
  }
  return undefined
}

// Сопоставляем лишь известные признаки. В журнал никогда не передаётся исходная строка или код исключения.
function reason(value: unknown): string {
  const text = value instanceof Error ? `${(value as NodeJS.ErrnoException).code ?? ''} ${value.message}` : typeof value === 'string' ? value : ''
  if (/unexpected argument\s+"?login"?|unknown (?:sub)?command|flag provided but not defined:.*no-browser/i.test(text)) return 'unsupported'
  if (/\binvalid_grant\b|malformed auth code/i.test(text)) return 'invalid_grant'
  if (/\b(?:tty|enotty)\b|(?:not (?:a |an )?|requires? (?:an? )?)interactive terminal|not a terminal|inappropriate ioctl/i.test(text)) return 'tty'
  if (/\b(?:proxyconnect|proxy|407)\b/i.test(text)) return 'proxy'
  if (/address already in use|\beaddrinuse\b|\bbind(?:ing)?\b|listen tcp/i.test(text)) return 'bind'
  if (/permission denied|access (?:is )?denied|\b(?:eacces|eperm|forbidden)\b/i.test(text)) return 'access'
  if (/browser|xdg-open|shellexecute/i.test(text)) return 'browser'
  if (/\b(?:econnrefused|econnreset|enotfound|enetworkunreach|enetunreach|etimedout|dns|tls|x509)\b|connection refused|network is unreachable|no such host|dial tcp/i.test(text)) return 'network'
  if (/\benoent\b|executable file not found/i.test(text)) return 'not-found'
  return 'unknown'
}

// Парсер не хранит хвосты длиннее лимита и никогда не публикует строки вывода CLI.
function watchOutput(stream: Readable | undefined, receive: (line: string) => void, classify?: (text: string) => void): void {
  if (!stream) return
  let tail = '', overflow = false
  stream.setEncoding('utf8')
  stream.on('error', () => undefined)
  stream.on('data', (chunk: string) => {
    const parts = chunk.split(/[\r\n]/)
    // Диагностике не нужен разделитель: CLI может ждать ввода, не закрывая поток.
    if (classify) for (let i = 0; i < parts.length; i++) classify((i === 0 ? tail.slice(-128) : '') + parts[i])
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      if (!overflow && tail.length + part.length <= 8192) tail += part
      else { overflow = true; tail = '' }
      if (i !== parts.length - 1) { if (!overflow) receive(tail); tail = ''; overflow = false }
    }
  })
  stream.on('end', () => { if (!overflow && tail) receive(tail) })
}

// Исключаем унаследованные AGY_*, облачные токены, XDG и пути пользовательского профиля.
function spawnNative(o: NativeReloginOptions, home: string, tmp: string, login: boolean, signal: AbortSignal) {
  signal.throwIfAborted()
  const env = buildSubprocessEnv({ homeDir: home, binaryDir: dirname(o.executable), tmpDir: tmp, proxy: o.proxy, disableBrowser: !login || o.noBrowser === true })
  const isolated = { ...Object.fromEntries(Object.keys(process.env).map(k => [k, undefined])), ...env, AGY_UNIFIED_LOGIN: 'false' }
  if (login && o.terminal) {
    if (process.platform !== 'win32' || !/\.exe$/i.test(o.executable)) throw new Error('Видимый терминал доступен только для Windows CLI (.exe).')
    const powershell = join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // Передаём пути как данные окружения, а не как фрагменты PowerShell. Подпроцесс наследует Windows Job DSH.
    const command = "$ErrorActionPreference='Stop'; $p=Start-Process -FilePath $env:AGY_LOGIN_EXECUTABLE -ArgumentList 'acp','--login' -WorkingDirectory $env:HOME -WindowStyle Normal -PassThru; $p.WaitForExit(); exit $p.ExitCode"
    return o.subprocess.spawn({ argv: [powershell, '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], cwd: home,
      env: { ...isolated, AGY_LOGIN_EXECUTABLE: o.executable }, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, graceMs: 2000, signal })
  }
  if (login && o.noBrowser) {
    return o.subprocess.spawn({ argv: [o.executable, 'login', '--no-browser'], cwd: home,
      env: isolated,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' }, graceMs: 2000, signal })
  }
  return o.subprocess.spawn({ argv: [o.executable, 'acp', ...(login ? ['--login'] : [])], cwd: home,
    env: isolated,
    stdio: { stdin: login ? 'ignore' : 'pipe', stdout: 'pipe', stderr: 'pipe' }, graceMs: 2000, signal })
}

// Не публикуем профиль до завершения всей управляемой группы процессов CLI.
async function stopChild(child: SubprocessHandle): Promise<void> {
  child.terminate()
  if (!await child.waitForExit(AbortSignal.timeout(6000))) throw new Error('Процесс CLI не завершился')
}

// Только обычные файлы в приватном staging, без ссылок, hard links и переходов через каталоги-ссылки.
async function stagedFile(home: string, rel: string): Promise<string> {
  const path = join(home, rel)
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.size > 256 * 1024 || relative(await realpath(home), await realpath(path)) !== rel) throw new Error('Неподдерживаемый файл профиля CLI')
  return await readFile(path, 'utf8')
}

// Вход только по явной команде; отдельная проба проверяет переносимость файлов без refresh со стороны DSH.
export async function runNativeRelogin(o: NativeReloginOptions): Promise<NativeReloginResult> {
  let phase = 'Не удалось подготовить изолированный каталог для входа CLI.'
  let deadline: AbortSignal | undefined
  let probe: string | undefined
  const emit = (event: string) => { try { o.onDiagnostic?.(event) } catch { /* Журнал не влияет на вход. */ } }
  let step = 'prepare'
  const enter = (name: string) => { step = name; emit(name) }
  const reported = new Set<string>()
  const output = (source: string) => (text: string) => {
    if (!text.trim() || !o.onDiagnostic) return
    const event = `${source} reason=${reason(text)}`
    if (!reported.has(event)) { reported.add(event); emit(event) }
  }
  const stop = async (label: string, process: SubprocessHandle) => {
    emit(`${label}.teardown`)
    try { await stopChild(process) } catch (error) { step = `${label}.teardown`; throw error }
  }
  const exit = (label: string, result: Awaited<SubprocessHandle['done']>) => {
    const sig = result.signal
    emit(`${label}.exit code=${Number.isSafeInteger(result.exitCode) ? result.exitCode : 'none'} signal=${sig && Object.hasOwn(constants.signals, sig) ? sig : sig ? 'unknown' : 'none'}`)
  }
  try {
    enter('prepare')
    o.signal?.throwIfAborted()
    if (o.terminal && o.noBrowser) throw new Error()
    if (!isAbsolute(o.executable) || !isAbsolute(o.stageHome) || !(await lstat(o.stageHome)).isDirectory() || (await readdir(o.stageHome)).length) throw new Error()
    const stage = resolve(o.stageHome)
    const tmp = join(stage, 'tmp')
    await mkdir(tmp, { mode: 0o700 })
    deadline = AbortSignal.timeout(o.loginTimeoutMs ?? 300_000)
    const signal = AbortSignal.any([deadline, ...(o.signal ? [o.signal] : [])])
    phase = 'Штатный вход CLI не завершился успешно.'
    enter(o.terminal
      ? 'login.spawn argv=agy acp --login console=visible'
      : o.noBrowser
        ? 'login.spawn argv=agy login --no-browser stdin=pipe'
        : 'login.spawn argv=agy acp --login stdin=ignore')
    const login = spawnNative(o, stage, tmp, true, signal)
    login.stdin?.on('error', () => undefined)
    let sent = false
    let loginDone = false
    let codeSubmitted = false
    const submitCode = (raw: string) => {
      if (signal.aborted || loginDone) throw new Error('Процесс входа CLI уже завершился.')
      if (codeSubmitted) throw new Error('Код уже отправлен, дождитесь завершения проверки CLI.')
      const sanitized = sanitizeCliAuthCode(raw)
      const stdin = login.stdin
      if (!stdin || stdin.destroyed || stdin.writableEnded) throw new Error('Канал ввода CLI уже закрыт.')
      codeSubmitted = true
      emit('login.code.submitted')
      stdin.write(`${sanitized}\n`)
      stdin.end()
    }
    const notify = (line: string) => {
      if (sent || signal.aborted) return
      const url = loginUrl(line, o.noBrowser === true)
      if (!url) return
      sent = true
      if (o.noBrowser) o.onCodePrompt?.(submitCode)
      o.onAuthUrl?.(url)
    }
    try {
      enter('login.done')
      if (o.terminal) {
        // Потоки принадлежат только обёртке. Сбрасываем их без захвата, чтобы не создать обратное давление.
        login.stdout?.resume(); login.stderr?.resume()
      } else {
        watchOutput(login.stdout, notify, output('login.stdout')); watchOutput(login.stderr, notify, output('login.stderr'))
      }
      const result = await withAbort(login.done, signal)
      exit('login', result)
      if (result.exitCode !== 0 || result.signal) {
        if (o.noBrowser && (reported.has('login.stderr reason=unsupported') || reported.has('login.stdout reason=unsupported'))) {
          phase = 'Установленный официальный CLI не поддерживает вход через agy login --no-browser. Обновите agy до актуальной версии.'
        } else if (o.noBrowser && codeSubmitted && (reported.has('login.stderr reason=invalid_grant') || reported.has('login.stdout reason=invalid_grant'))) {
          phase = 'Код авторизации отклонён Google (неверный или просроченный). Начните вход заново.'
        }
        throw new Error()
      }
    } finally {
      loginDone = true
      try { if (o.noBrowser && login.stdin && !login.stdin.destroyed && !login.stdin.writableEnded) login.stdin.end() } catch { /* Игнорируем ошибку закрытия stdin. */ }
      await stop('login', login)
    }
    signal.throwIfAborted()
    phase = 'CLI не создал поддерживаемые файловые данные входа. Прежняя карточка не изменена.'
    enter('login.credentials')
    const rawToken = await stagedFile(stage, tokenFile)
    const state = parseTokenState(JSON.parse(rawToken))
    if (!state.accessToken || !state.refreshToken || !isTokenUsable(state)) throw new Error()
    const files: string[] = [tokenFile]
    probe = await mkdtemp(join(stage, '.probe-'))
    const probeTmp = join(probe, 'tmp')
    await mkdir(probeTmp, { mode: 0o700 }); await mkdir(join(probe, dirname(tokenFile)), { recursive: true, mode: 0o700 })
    // Используем исходный формат CLI целиком; плагин не вызывает ни refresh, ни authenticate.
    await writeFile(join(probe, tokenFile), rawToken, { mode: 0o600, flag: 'wx' })
    try {
      const settings = await stagedFile(stage, settingsFile)
      await writeFile(join(probe, settingsFile), settings, { mode: 0o600, flag: 'wx' })
      files.push(settingsFile)
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e }
    phase = 'Выбранный CLI не подтвердил вход непустым каталогом ACP. Прежняя карточка не изменена.'
    deadline = AbortSignal.timeout(o.probeTimeoutMs ?? 30_000)
    const interactive = new AbortController()
    const checking = AbortSignal.any([deadline, interactive.signal, ...(o.signal ? [o.signal] : [])])
    enter('probe.spawn argv=agy acp')
    const child = spawnNative(o, probe, probeTmp, false, checking)
    void child.done.then(result => exit('probe', result), error => emit(`probe.done.failed reason=${reason(error)}`))
    let link: AgentLink | undefined
    let catalog: SessionConfigOption[]
    try {
      watchOutput(child.stderr, line => { if (isInteractiveAuthStderr(line) || loginUrl(line, true)) { emit('probe.interactive'); interactive.abort() } }, output('probe.stderr'))
      enter('probe.initialize')
      link = new AgentLink({ stream: agentStreamFromSubprocess(child), closeTimeoutMs: 500 })
      link.start()
      await link.initialize({ clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, { signal: checking })
      enter('probe.session-new')
      const { sessionId, configOptions } = await link.newSession({ cwd: probe, mcpServers: [], _meta: { antigravity: { enabledTools: [], eagerMcpServers: [] } } }, { signal: checking })
      enter('probe.catalog')
      if (!sessionId || !configOptions || !findModelSelector(configOptions)?.options.some(opt => typeof opt.value === 'string' && opt.value.trim())) { emit('probe.catalog.invalid'); throw new Error() }
      checking.throwIfAborted()
      catalog = configOptions
    } finally { try { await stop('probe', child) } finally { await link?.close().catch(error => emit(`probe.close.failed reason=${reason(error)}`)) } }
    enter('probe.credentials')
    // Если сам CLI изменил проверенные файлы, для commit нужны последние данные, а не снимок до пробы.
    const finalToken = await stagedFile(probe, tokenFile)
    const confirmed = parseTokenState(JSON.parse(finalToken))
    if (!confirmed.accessToken || !confirmed.refreshToken || !isTokenUsable(confirmed)) throw new Error()
    await writeFile(join(stage, tokenFile), finalToken, { mode: 0o600 })
    try {
      const finalSettings = await stagedFile(probe, settingsFile)
      await writeFile(join(stage, settingsFile), finalSettings, { mode: 0o600 })
      if (!files.includes(settingsFile)) files.push(settingsFile)
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || files.includes(settingsFile)) throw e }
    checking.throwIfAborted()
    emit('complete')
    return { accessToken: confirmed.accessToken, configOptions: catalog, files }
  } catch (error) {
    emit(`${step.split(' ')[0]}.failed reason=${o.signal?.aborted ? 'cancelled' : deadline?.aborted ? 'timeout' : reason(error)}`)
    if (o.signal?.aborted) throw new Error('Повторный вход CLI отменён.')
    if (deadline?.aborted) throw new Error('Истекло время ожидания CLI.')
    throw new Error(phase)
  } finally { if (probe) await rm(probe, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined) }
}
