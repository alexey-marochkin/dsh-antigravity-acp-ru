/**
 * 官方 `agy`（基线 `>= 1.5.28`）登录与登录态探测驱动（全部经 `ctx.subprocess` 运行，零自管 OAuth / 零凭据文件读取）。
 *
 * - 常规登录：`agy acp --login --gemini-dir <dir>/.gemini --app-data-dir antigravity-cli --log-file <tmp>`
 *   + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`。官方 `agy` 输出 Google 授权链接并在 stdin 接收授权码或回调 URL，
 *   由 `agy` 自身换发并写入凭据；
 * - 登录态与邮箱探测：`agy login --status`（隔离账号通过 `homeDir` 自动启用 `ANTIGRAVITY_GEMINI_DIR` 与文件凭据存储），
 *   在线验证登录态并直接读取 `Signed in as <email>`，零 `protocol` 层依赖。
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { buildSubprocessEnv } from '../runtime/process-env.js'
import type { ProxySettings } from '../runtime/proxy.js'
import { redactSensitiveText } from '../runtime/redact.js'
import {
  emailFromAgyLog,
  ensureAccountSubdirs,
  isolationArgsForAccount,
  resolveEffectiveAccountDir,
} from './isolation.js'

const OAUTH_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s"'<>\x1b]+(?=[\s"'<>\x1b])/
const LOGIN_STATUS_EMAIL_RE = /Signed in as\s+([^\s()]+@[^\s()]*[^\s().])/i
const LOGIN_STATUS_GATEWAY_RE = /^Signed in via Enterprise LLM Gateway\s*\((https?:\/\/[^\r\n]+)\)\.?\s*$/im
/**
 * `agy login --status`（`auth.CheckCLILoginStatus`）明确表明未登录或本地凭据已确定失效/吊销的输出。
 * 与网络/代理瞬时故障（如 `could not verify saved credentials: ... EOF`）严格区分：
 * 命中此处返回 `{ signedIn: false }`（无 `error`）。
 */
const LOGIN_STATUS_DEFINITIVE_UNAUTH_RE =
  /not signed in|authentication required|not logged (?:in|into)|unauthenticated|saved credentials are expired or revoked|invalid_grant|no refresh token|unrecognized saved credential format|incomplete (?:unified|enterprise) onboarding/i
const LOGIN_STATUS_UNSUPPORTED_RE = /unknown (?:command|subcommand)|flags provided but not defined|Usage of agy/i
const MAX_LOGIN_OUTPUT_BYTES = 64 * 1024
const MAX_LOG_READ_BYTES = 1024 * 1024
const URL_WAIT_TIMEOUT_MS = 15_000
const DEFAULT_PROBE_TIMEOUT_MS = 20_000
const EXIT_CLEANUP_WAIT_MS = 3_000

export interface AgyInteractiveLoginSession {
  readonly authUrl: string
  /** 向 `agy acp --login` 的 stdin 提交浏览器回调 URL 或授权码。 */
  submitCode(raw: string): void
  cancel(): void
  /** 等待官方 `agy acp --login` 完成退出并返回日志中观测到的邮箱（若有）。 */
  readonly result: Promise<{ email?: string }>
}

export interface AgyAccountStatusProbe {
  readonly signedIn: boolean
  readonly authKind?: 'oauth' | 'gateway'
  readonly email?: string
  readonly gatewayUrl?: string
  readonly error?: string
}

export interface AgyAuthDriver {
  startInteractiveLogin(options: {
    accountDir: string
    timeoutMs: number
    signal?: AbortSignal
  }): Promise<AgyInteractiveLoginSession>
  probeAccountStatus(options: {
    accountDir: string
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<AgyAccountStatusProbe>
}

export interface AgyAuthDriverOptions {
  subprocess: SubprocessRuntime
  resolveCliPath: () => string | undefined
  readProxy?: () => ProxySettings | undefined
  log?: { info(message: string): void; warn(message: string, error?: unknown): void }
}

function readLogEmail(logFile: string): string | undefined {
  try {
    const text = readFileSync(logFile, 'utf8')
    return emailFromAgyLog(text.length > MAX_LOG_READ_BYTES ? text.slice(-MAX_LOG_READ_BYTES) : text)
  } catch {
    return undefined
  }
}

/** Не передаём в stdin несколько команд, ответ об ошибке OAuth либо неполный callback без кода. */
function normalizeManualCodeInput(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('请粘贴浏览器回调地址或授权码')
  if (trimmed.length > 4096 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('Код или адрес обратного вызова должен быть одной строкой до 4096 символов без пробелов.')
  }
  if (/^https?:\/\//i.test(trimmed)) {
    const url = URL.parse(trimmed)
    if (!url?.searchParams.get('code')?.trim() || url.searchParams.has('error')) {
      throw new Error('В адресе обратного вызова нет действительного кода авторизации.')
    }
  }
  return trimmed
}

function removeDirQuietly(dir: string, log?: AgyAuthDriverOptions['log']): Promise<void> {
  return rm(dir, { recursive: true, force: true }).catch((error) => {
    log?.warn?.(`antigravity-acp: 清理临时目录失败 (${dir})`, error)
  })
}

function waitBounded(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    promise.then(done, done)
  })
}

export function createAgyAuthDriver(options: AgyAuthDriverOptions): AgyAuthDriver {
  const requireCli = (): string => {
    const cliPath = options.resolveCliPath()
    if (!cliPath) {
      throw new Error('未找到官方 agy CLI：请先点击「安装官方 CLI」或在「连接与高级」中配置 agyCliPath')
    }
    return cliPath
  }

  const probeAccountStatus: AgyAuthDriver['probeAccountStatus'] = async ({
    accountDir,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    signal,
  }) => {
    if (signal?.aborted) {
      return { signedIn: false, error: '登录态探测已取消' }
    }
    if (!accountDir) return { signedIn: false, error: 'Не указан изолированный профиль CLI.' }
    const cliPath = requireCli()
    const homeDir = resolveEffectiveAccountDir(accountDir)
    ensureAccountSubdirs(homeDir)
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-probe-'))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    let handle: SubprocessHandle | undefined
    const onExternalAbort = () => {
      controller.abort()
      handle?.terminate()
    }
    if (signal) {
      if (signal.aborted) onExternalAbort()
      else signal.addEventListener('abort', onExternalAbort, { once: true })
    }
    try {
      const statusHandle = options.subprocess.spawn({
        argv: [cliPath, 'login', '--status'],
        cwd: dirname(cliPath),
        env: buildSubprocessEnv({
          binaryDir: dirname(cliPath),
          tmpDir,
          proxy: options.readProxy?.(),
          disableAutoUpdate: true,
          homeDir,
        }),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 32 * 1024 }, stderr: { maxBytes: 32 * 1024 } },
        graceMs: EXIT_CLEANUP_WAIT_MS,
        signal: controller.signal,
      })
      handle = statusHandle
      const statusOutcome = await statusHandle.done
      handle = undefined
      if (signal?.aborted) {
        return { signedIn: false, error: '登录态探测已取消' }
      }
      const statusOut = statusHandle.collected.stdout?.readFrom(0).text ?? ''
      const statusErr = statusHandle.collected.stderr?.readFrom(0).text ?? ''
      const combined = `${statusOut}\n${statusErr}`
      if (statusOutcome.exitCode === 0) {
        const gatewayUrl = LOGIN_STATUS_GATEWAY_RE.exec(combined)?.[1]
        if (gatewayUrl) {
          return { signedIn: true, authKind: 'gateway', gatewayUrl }
        }
        const email = LOGIN_STATUS_EMAIL_RE.exec(combined)?.[1]
        return email ? { signedIn: true, authKind: 'oauth', email } : { signedIn: true }
      }
      if (statusOutcome.exitCode === 1 && (!combined.trim() || LOGIN_STATUS_DEFINITIVE_UNAUTH_RE.test(combined))) {
        return { signedIn: false }
      }
      if (statusOutcome.exitCode === 2 || LOGIN_STATUS_UNSUPPORTED_RE.test(combined)) {
        return {
          signedIn: false,
          error: '当前官方 agy CLI 版本过旧（不支持 `agy login --status`），请升级到 agy >= 1.5.28',
        }
      }
      const detail =
        statusErr.trim() || statusOut.trim() || `agy login --status 退出码 ${String(statusOutcome.exitCode)}`
      return { signedIn: false, error: redactSensitiveText(detail) }
    } catch (error) {
      if (signal?.aborted) {
        return { signedIn: false, error: '登录态探测已取消' }
      }
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      options.log?.warn?.('antigravity-acp: agy login --status 执行异常', message)
      return { signedIn: false, error: message }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onExternalAbort)
      if (handle) {
        handle.terminate()
        await waitBounded(handle.waitForExit(AbortSignal.timeout(EXIT_CLEANUP_WAIT_MS)), EXIT_CLEANUP_WAIT_MS)
      }
      await removeDirQuietly(tmpDir, options.log)
    }
  }

  const startInteractiveLogin: AgyAuthDriver['startInteractiveLogin'] = async ({ accountDir, timeoutMs, signal }) => {
    if (signal?.aborted) {
      throw new Error('登录已取消')
    }
    const cliPath = requireCli()
    const homeDir = resolveEffectiveAccountDir(accountDir)
    ensureAccountSubdirs(homeDir)
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-login-'))
    const logFile = join(tmpDir, 'login.log')
    const controller = new AbortController()
    const totalTimer = setTimeout(() => controller.abort(), timeoutMs)
    totalTimer.unref?.()

    let handle: SubprocessHandle
    try {
      const argv = [
        cliPath,
        'acp',
        '--login',
        '--disable-telemetry',
        '--include-default-customizations=false',
        ...isolationArgsForAccount(homeDir),
        '--log-file',
        logFile,
      ]
      handle = options.subprocess.spawn({
        argv,
        cwd: dirname(cliPath),
        env: buildSubprocessEnv({
          binaryDir: dirname(cliPath),
          tmpDir,
          proxy: options.readProxy?.(),
          disableAutoUpdate: true,
          homeDir,
          // agy 的 oauthMethod.StartInteractive 在 SSH_CLIENT / SSH_TTY / SSH_CONNECTION 任一非空时
          // 跳过自动 OpenBrowser，避免在隔离 HOME/USERPROFILE 子进程中冷启动用户默认浏览器并污染配置或重复弹窗。
          extraEnv: { SSH_CONNECTION: '1' },
        }),
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: EXIT_CLEANUP_WAIT_MS,
        signal: controller.signal,
      })
    } catch (error) {
      clearTimeout(totalTimer)
      await removeDirQuietly(tmpDir, options.log)
      throw error
    }

    // 防止进程提前退出后向已关闭 stdin 写入触发未捕获 EPIPE。
    handle.stdin?.on?.('error', () => undefined)

    let combined = ''
    let cancelled = false
    let urlResolved = false
    let resolveUrl!: (url: string) => void
    let rejectUrl!: (err: Error) => void
    const urlPromise = new Promise<string>((resolve, reject) => {
      resolveUrl = resolve
      rejectUrl = reject
    })

    const onChunk = (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (combined.length < MAX_LOGIN_OUTPUT_BYTES) {
        combined += text.slice(0, MAX_LOGIN_OUTPUT_BYTES - combined.length)
      }
      if (!urlResolved) {
        const match = OAUTH_URL_RE.exec(combined)
        if (match?.[0]) {
          urlResolved = true
          resolveUrl(match[0])
        }
      }
    }

    handle.stdout?.on('data', onChunk)
    handle.stderr?.on('data', onChunk)

    const onExternalAbort = () => {
      cancelled = true
      if (!urlResolved) {
        urlResolved = true
        rejectUrl(new Error('登录已取消'))
      }
      controller.abort()
      handle.terminate()
    }
    if (signal) {
      if (signal.aborted) onExternalAbort()
      else signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    let cleaned = false
    const cleanup = async (): Promise<void> => {
      if (cleaned) return
      cleaned = true
      clearTimeout(totalTimer)
      signal?.removeEventListener('abort', onExternalAbort)
      handle.stdout?.off?.('data', onChunk)
      handle.stderr?.off?.('data', onChunk)
      await removeDirQuietly(tmpDir, options.log)
    }

    const donePromise = handle.done.then(
      (outcome) => {
        if (!urlResolved) {
          urlResolved = true
          const tail = redactSensitiveText(combined.trim()).slice(-300)
          rejectUrl(
            new Error(
              tail
                ? `官方 agy 登录进程提前退出（${outcome.exitCode}）：${tail}`
                : `官方 agy 登录进程提前退出（${outcome.exitCode}）`,
            ),
          )
        }
        return outcome
      },
      (error) => {
        if (!urlResolved) {
          urlResolved = true
          rejectUrl(error instanceof Error ? error : new Error(String(error)))
        }
        throw error
      },
    )

    const urlTimer = setTimeout(() => {
      if (!urlResolved) {
        urlResolved = true
        handle.terminate()
        rejectUrl(new Error('等待官方 agy 生成 Google 授权链接超时'))
      }
    }, URL_WAIT_TIMEOUT_MS)
    urlTimer.unref?.()

    let authUrl: string
    try {
      authUrl = await urlPromise
    } catch (error) {
      clearTimeout(urlTimer)
      handle.terminate()
      await waitBounded(donePromise, EXIT_CLEANUP_WAIT_MS)
      await cleanup()
      throw error
    }
    clearTimeout(urlTimer)

    const result: Promise<{ email?: string }> = (async () => {
      try {
        const outcome = await donePromise
        if (cancelled) throw new Error('登录已取消')
        if (outcome.exitCode !== 0) {
          const tail = redactSensitiveText(combined.trim()).slice(-300)
          throw new Error(
            tail
              ? `官方 agy 登录失败（退出码 ${outcome.exitCode}）：${tail}`
              : `官方 agy 登录失败（退出码 ${outcome.exitCode}）`,
          )
        }
        const email = readLogEmail(logFile)
        return { ...(email ? { email } : {}) }
      } finally {
        await cleanup()
      }
    })()
    // 防止调用方在 await result 之前进程异常退出触发 Node unhandledRejection。
    void result.catch(() => undefined)

    let submitted = false
    return {
      authUrl,
      submitCode(raw: string) {
        if (submitted || cancelled || cleaned) throw new Error('Этот сеанс входа больше не принимает код.')
        const line = normalizeManualCodeInput(raw)
        if (!handle.stdin || handle.stdin.destroyed || handle.stdin.writableEnded) {
          throw new Error('官方 agy 登录进程输入流已关闭')
        }
        submitted = true
        handle.stdin.write(`${line}\n`)
      },
      cancel() {
        cancelled = true
        controller.abort()
        handle.terminate()
      },
      result,
    }
  }

  return {
    startInteractiveLogin,
    probeAccountStatus,
  }
}
