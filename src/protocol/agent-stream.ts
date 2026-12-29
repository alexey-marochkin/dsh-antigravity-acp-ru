/**
 * ACP 子进程 stdio 有界 NDJSON 帧流封装与进程启动桥接。
 *
 * 进程启动不在此文件内触碰 child_process：所有子进程均经宿主注入的
 * `ctx.subprocess`（`SubprocessRuntime`）启动，stdout / stdin 直接由原生 Node 流
 * 做有界 NDJSON 编解码（无需 `@agentclientprotocol/sdk` 运行时 `ndJsonStream`）。
 */
import { dirname } from 'node:path'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { buildSubprocessEnv, DEFAULT_ACP_AUTO_COMPACT_OVERRIDE } from '../runtime/process-env.js'
import type { AnyMessage, LaunchAcpAgentOptions, OfficialAgentEnvOptions, Stream } from './acp-types.js'
import { AGY_LINK_ERROR, AgentLinkError, readPackageVersion } from './acp-types.js'

export { readPackageVersion }

/**
 * ACP 单帧上限（字节）。
 *
 * 对端若吐出一条永远不换行的超长行（畸形输出、二进制垃圾、被劫持的 stdout），
 * 内存会一路涨到宿主被杀。这里设一个远大于任何合法消息的上限（64 MiB），
 * 超限即按协议违规让链路失败——有界 + 可诊断，而不是静默无界增长。
 */
export const ACP_MAX_FRAME_BYTES = 64 * 1024 * 1024

/** 构造单帧超限的协议违规错误，供流边界与测试复用。 */
export function createFrameLimitError(limitBytes: number): AgentLinkError {
  return new AgentLinkError(
    AGY_LINK_ERROR.PROTOCOL_VIOLATION,
    `ACP 单帧超过上限（>${String(limitBytes)} 字节），判定协议违规并关闭链路`,
  )
}

/**
 * 按 `\n` 统计当前未完成帧的累计长度，超限时让流报错（调用方据此关闭链路）。
 * `limitBytes` 可注入：生产用 {@link ACP_MAX_FRAME_BYTES}，测试用小上限验证边界。
 */
export function boundedFrameStream(
  source: ReadableStream<Uint8Array>,
  limitBytes: number = ACP_MAX_FRAME_BYTES,
): ReadableStream<Uint8Array> {
  let pending = 0
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        let frameStart = 0
        for (let index = 0; index < chunk.byteLength; index += 1) {
          if (chunk[index] !== 0x0a) continue
          if (pending + (index - frameStart) > limitBytes) {
            controller.error(createFrameLimitError(limitBytes))
            return
          }
          frameStart = index + 1
          pending = 0
        }
        pending += chunk.byteLength - frameStart
        if (pending > limitBytes) {
          controller.error(createFrameLimitError(limitBytes))
          return
        }
        controller.enqueue(chunk)
      },
    }),
  )
}

/**
 * 直接在 Node stdio 上构建有界 NDJSON `Stream`（兼容 ACP `Stream` 接口）：
 * - 读端按 `\n` 切分并实时约束单帧上限（默认 64 MiB），超限立即以 `AGY_PROTOCOL_VIOLATION` 报错；
 * - 写端直接将 JSON-RPC 消息按行写出并正确传播背压与关闭错误。
 */
export function ndjsonStreamFromStdio(
  stdin: NodeJS.WritableStream,
  stdout: NodeJS.ReadableStream,
  limitBytes: number = ACP_MAX_FRAME_BYTES,
): Stream {
  let cleanupRead: (() => void) | undefined

  const readable = new ReadableStream<AnyMessage>({
    start(controller) {
      let chunks: Buffer[] = []
      let pendingBytes = 0
      let closed = false

      const detach = () => {
        stdout.off('data', onData)
        stdout.off('end', onEnd)
        stdout.off('error', onError)
        stdout.off('close', onClose)
      }
      cleanupRead = () => {
        if (closed) return
        closed = true
        detach()
        ;(stdout as { pause?: () => void }).pause?.()
      }

      const fail = (error: unknown) => {
        if (closed) return
        closed = true
        detach()
        chunks = []
        pendingBytes = 0
        controller.error(error)
      }

      const closeNormally = () => {
        if (closed) return
        closed = true
        detach()
        chunks = []
        pendingBytes = 0
        controller.close()
      }

      const emitLine = (lineBuf: Buffer): boolean => {
        const text = lineBuf.toString('utf8').trim()
        if (text.length === 0) return true
        try {
          controller.enqueue(JSON.parse(text) as AnyMessage)
          return true
        } catch (error) {
          fail(error)
          return false
        }
      }

      const onData = (raw: Buffer | Uint8Array | string) => {
        if (closed) return
        const buf = Buffer.isBuffer(raw) ? raw : typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw)
        let start = 0
        for (let i = 0; i < buf.byteLength; i += 1) {
          if (buf[i] !== 0x0a) continue
          const sliceLen = i - start
          if (pendingBytes + sliceLen > limitBytes) {
            fail(createFrameLimitError(limitBytes))
            return
          }
          const slice = buf.subarray(start, i)
          const lineBuf = chunks.length > 0 ? Buffer.concat([...chunks, slice], pendingBytes + sliceLen) : slice
          chunks = []
          pendingBytes = 0
          start = i + 1
          if (!emitLine(lineBuf)) return
        }
        const remLen = buf.byteLength - start
        if (remLen > 0) {
          pendingBytes += remLen
          if (pendingBytes > limitBytes) {
            fail(createFrameLimitError(limitBytes))
            return
          }
          chunks.push(buf.subarray(start))
        }
      }

      const onEnd = () => {
        if (closed) return
        if (pendingBytes > 0) {
          const tail = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, pendingBytes)
          if (!emitLine(tail)) return
        }
        closeNormally()
      }

      const onError = (error: Error) => {
        fail(error)
      }

      const onClose = () => {
        closeNormally()
      }

      stdout.on('data', onData)
      stdout.once('end', onEnd)
      stdout.once('error', onError)
      stdout.once('close', onClose)
    },
    cancel() {
      cleanupRead?.()
    },
  })

  const writable = new WritableStream<AnyMessage>({
    write(message) {
      return new Promise<void>((resolve, reject) => {
        const target = stdin as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean }
        if (target.destroyed || target.writableEnded) {
          reject(new Error('ACP 子进程 stdin 已关闭'))
          return
        }
        const payload = `${JSON.stringify(message)}\n`
        let settled = false
        const done = (fn: () => void) => {
          if (settled) return
          settled = true
          stdin.off('error', onError)
          stdin.off('close', onClose)
          stdin.off('drain', onDrain)
          fn()
        }
        const onError = (error: Error) => done(() => reject(error))
        const onClose = () => done(() => reject(new Error('ACP 子进程 stdin 已关闭')))
        const onDrain = () => done(resolve)
        stdin.once('error', onError)
        stdin.once('close', onClose)
        const ok = stdin.write(payload, 'utf8', (error) => {
          if (error) done(() => reject(error))
          else if (ok) done(resolve)
        })
        if (!ok) {
          stdin.once('drain', onDrain)
        }
      })
    },
    close() {
      const target = stdin as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean }
      if (target.destroyed || target.writableEnded) return
      return new Promise<void>((resolve) => {
        stdin.end(() => resolve())
      })
    },
    abort() {
      ;(stdin as { destroy?: () => void }).destroy?.()
    },
  })

  return { readable, writable }
}

/** 把由 ctx.subprocess 启动的子进程 stdio 包装成 ACP JSON-RPC 双向流。 */
export function agentStreamFromSubprocess(handle: SubprocessHandle): Stream {
  if (!handle.stdin || !handle.stdout) {
    throw new AgentLinkError(
      AGY_LINK_ERROR.LAUNCH_FAILED,
      '子进程 stdio 不完整（需要 stdin/stdout 均为 pipe），无法建立 ACP 链路',
    )
  }
  return ndjsonStreamFromStdio(handle.stdin, handle.stdout, ACP_MAX_FRAME_BYTES)
}

/** 委托统一子进程环境构造（供 ACP server 使用）。 */
export function officialAgentEnv(options: OfficialAgentEnvOptions): NodeJS.ProcessEnv {
  return buildSubprocessEnv(options)
}

/** 经 ctx.subprocess 启动官方 ACP server（本文件不触碰 child_process）。 */
export function launchAcpAgent(subprocess: SubprocessRuntime, options: LaunchAcpAgentOptions): SubprocessHandle {
  const executable = options.executable
  const binaryDir = dirname(executable)
  // 官方 zip 带 sibling（如 localharness_external.exe）。cwd 必须是二进制目录，
  // 否则 Windows 上进程立刻退出，stdout EOF，上层只会看到「ACP 链路已关闭」。
  const cwd = options.cwd ?? binaryDir
  // `homeDir` 路径由 `buildSubprocessEnv` 的 `isolatedHomeEnv` 自动开启文件凭据隔离，
  // 仅在未指定 `homeDir` 且显式请求时才单独透传 `forceFileTokenStorage`。
  const isolationEnv = options.homeDir
    ? { homeDir: options.homeDir }
    : options.forceFileTokenStorage
      ? { forceFileTokenStorage: true }
      : {}
  return subprocess.spawn({
    argv: [executable, ...(options.extraArgs ?? [])],
    cwd,
    env: {
      ...officialAgentEnv({
        binaryDir,
        tmpDir: options.tmpDir,
        proxy: options.proxy,
        disableAutoUpdate: true,
        autoCompactOverride: options.autoCompactOverride ?? DEFAULT_ACP_AUTO_COMPACT_OVERRIDE,
        ...isolationEnv,
      }),
      // Не наследуем каталог другого экземпляра. Данные и полномочия в переменные окружения не помещаем.
      DSH_ACP_HISTORY_DIR: options.historyDirectory,
    },
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: 64 * 1024 } },
    graceMs: 5_000,
    signal: options.signal,
  })
}
