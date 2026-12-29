/**
 * 官方 `agy` CLI 子进程执行器（只读/维护短命令，经宿主 `ctx.subprocess` 调度）。
 *
 * - 支持调用方 `AbortSignal` 与超时定时器的组合取消（定时器 `.unref?.()` 不阻塞进程退出）；
 * - 使用 `StringDecoder` 线性收集 stderr（上限 32 KiB），避免流式分片拼接的 O(N²) 拷贝；
 * - 命中统一认证失效模式时立刻中止等待并抛出结构化 `AgyCliError('auth-required', ...)`。
 */
import { dirname } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { buildSubprocessEnv } from './process-env.js'
import type { ProxySettings } from './proxy.js'
import { redactSensitiveText } from './redact.js'

export interface CliRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
}

export interface CliRunRequest {
  argv: readonly string[]
  timeoutMs?: number
  homeDir?: string
  signal?: AbortSignal
}

export type CliRun = (request: CliRunRequest) => Promise<CliRunResult>

export const AGY_CLI_TIMEOUT_MS = 45_000

export type AgyCliErrorCode = 'cli-missing' | 'cli-failed' | 'cli-bad-output' | 'auth-required'

export class AgyCliError extends Error {
  readonly code: AgyCliErrorCode
  constructor(code: AgyCliErrorCode, message: string) {
    super(redactSensitiveText(message))
    this.name = 'AgyCliError'
    this.code = code
  }
}

/** 统一的官方 `agy` CLI 未登录 / 登录态失效输出匹配模式。 */
export const CLI_AUTH_FAILURE_RE =
  /Authentication required|Please visit the URL to log in|Please sign in|not signed in|not logged (?:in|into)|authentication failed/i

const MAX_CLI_STDERR_BYTES = 32 * 1024

function describeCliAuthFailure(stderr: string, exitCode: number | null): string | undefined {
  if (!CLI_AUTH_FAILURE_RE.test(stderr)) return undefined
  return `官方 agy CLI 无法完成登录态刷新${exitCode === null ? '（已提前中止等待）' : `（退出码 ${exitCode}）`}：登录已失效，或当前网络/代理无法访问 Google；请先检查出网代理，再重新登录 Antigravity 账号`
}

export function createSubprocessCliRun(
  subprocess: SubprocessRuntime,
  readProxy?: () => ProxySettings | undefined,
): CliRun {
  return async ({ argv, timeoutMs, homeDir, signal }) => {
    signal?.throwIfAborted()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? AGY_CLI_TIMEOUT_MS)
    timer.unref?.()
    const effectiveSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    let handle: ReturnType<SubprocessRuntime['spawn']> | undefined
    const decoder = new StringDecoder('utf8')
    let decoderFlushed = false
    let stderrBytes = 0
    let stderrText = ''
    let authAborted = false
    const readFinalStderr = (): string => {
      if (!decoderFlushed) {
        decoderFlushed = true
        stderrText += decoder.end()
      }
      return stderrText || (handle?.collected.stderr?.readFrom(0).text ?? '')
    }
    try {
      handle = subprocess.spawn({
        argv,
        cwd: dirname(String(argv[0])),
        env: buildSubprocessEnv({
          proxy: readProxy?.(),
          disableAutoUpdate: true,
          ...(homeDir ? { homeDir } : {}),
        }),
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 512 * 1024 },
          stderr: 'pipe',
        },
        graceMs: 3_000,
        signal: effectiveSignal,
      })
      if (handle.stderr) {
        handle.stderr.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          if (stderrBytes < MAX_CLI_STDERR_BYTES) {
            const slice = buf.subarray(0, MAX_CLI_STDERR_BYTES - stderrBytes)
            stderrBytes += slice.length
            stderrText += decoder.write(slice)
          }
          // 未登录时 CLI 可能长时间阻塞等待人工登录；一旦 stderr 出现认证提示立刻中止，避免卡死。
          if (!authAborted && CLI_AUTH_FAILURE_RE.test(stderrText)) {
            authAborted = true
            controller.abort()
          }
        })
      }
      const outcome = await handle.done
      const finalStderr = readFinalStderr()
      const authMessage = describeCliAuthFailure(finalStderr, authAborted ? null : outcome.exitCode)
      if (authMessage) throw new AgyCliError('auth-required', authMessage)
      return {
        exitCode: outcome.exitCode,
        stdout: handle.collected.stdout?.readFrom(0).text ?? '',
        stderr: finalStderr,
      }
    } catch (error) {
      if (error instanceof AgyCliError) throw error
      const finalStderr = readFinalStderr()
      const authMessage = describeCliAuthFailure(finalStderr, null)
      if (authMessage) throw new AgyCliError('auth-required', authMessage)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
}
