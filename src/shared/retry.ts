/**
 * 零 Node 依赖的共享重试原语（Host Typert 注册与 Client `$mount` 共用）。
 */
import { errorMessage } from './guards.js'

export function isAlreadyRegisteredError(error: unknown): boolean {
  return /already registered|already mounted|conflicts with an existing remote namespace/i.test(errorMessage(error))
}

export interface ConflictRetryOptions<THandle> {
  /** 执行单次注册/挂载尝试；返回释放句柄。 */
  attempt: (isInitial: boolean) => THandle | Promise<THandle>
  /** 释放已获取的句柄（或延迟释放已卸载后的迟到成功）。 */
  release: (handle: THandle) => void | Promise<void>
  intervalMs: number
  maxAttempts: number
  /** Node 环境下可调用 `timer.unref?.()`，避免阻止进程退出。 */
  unrefTimer?: boolean
  onFirstConflict?: (error: unknown) => void
  onExhausted?: (error: unknown) => void
  onFatal?: (error: unknown, isInitial: boolean) => void
}

/**
 * 针对 HMR 重载期间短暂出现的 `already registered` 冲突执行有界退避重试。
 * 返回幂等清理函数，负责取消定时器并在句柄就绪时释放。
 */
export function startConflictRetry<THandle>(options: ConflictRetryOptions<THandle>): () => void | Promise<void> {
  let disposed = false
  let handle: THandle | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempts = 0

  const scheduleNext = (error: unknown): void => {
    attempts += 1
    if (attempts === 1) options.onFirstConflict?.(error)
    if (attempts >= options.maxAttempts) {
      options.onExhausted?.(error)
      return
    }
    timer = setTimeout(() => {
      void run(false)
    }, options.intervalMs)
    if (options.unrefTimer && typeof timer === 'object' && timer !== null && 'unref' in timer) {
      ;(timer as { unref?: () => void }).unref?.()
    }
  }

  const run = (isInitial: boolean): void => {
    timer = undefined
    if (disposed || handle !== undefined) return
    let outcome: THandle | Promise<THandle>
    try {
      outcome = options.attempt(isInitial)
    } catch (error) {
      if (disposed) return
      if (isAlreadyRegisteredError(error)) {
        scheduleNext(error)
        return
      }
      options.onFatal?.(error, isInitial)
      if (isInitial) throw error
      return
    }

    const isThenable =
      outcome !== null &&
      (typeof outcome === 'object' || typeof outcome === 'function') &&
      'then' in outcome &&
      typeof (outcome as PromiseLike<THandle>).then === 'function'

    if (!isThenable) {
      handle = outcome as THandle
      return
    }

    void Promise.resolve(outcome).then(
      (resolved) => {
        if (disposed) {
          void Promise.resolve(options.release(resolved)).catch(() => undefined)
          return
        }
        handle = resolved
      },
      (error: unknown) => {
        if (disposed) return
        if (isAlreadyRegisteredError(error)) {
          scheduleNext(error)
          return
        }
        options.onFatal?.(error, isInitial)
      },
    )
  }

  run(true)

  return () => {
    disposed = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    const current = handle
    handle = undefined
    if (current !== undefined) return options.release(current)
    return undefined
  }
}
