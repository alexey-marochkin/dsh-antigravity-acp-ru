/**
 * 统一的原子文件写入原语（tmp + wx + 可选 fsync + Windows EPERM/EBUSY 重试 rename + 失败清理）。
 */
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export interface AtomicWriteOptions {
  /** 文件权限（默认 0o600）。 */
  mode?: number
  /** 父目录权限（默认 0o700）。 */
  dirMode?: number
  /** 是否在 rename 前执行 fsync（默认 true，降低掉电零字节截断风险）。 */
  fsync?: boolean
}

const DEFAULT_FILE_MODE = 0o600
const DEFAULT_DIR_MODE = 0o700
const WINDOWS_RENAME_RETRIES = 4
const WINDOWS_RENAME_BASE_DELAY_MS = 25

function normalizeOptions(modeOrOptions?: number | AtomicWriteOptions): Required<AtomicWriteOptions> {
  if (typeof modeOrOptions === 'number') {
    return { mode: modeOrOptions, dirMode: DEFAULT_DIR_MODE, fsync: true }
  }
  return {
    mode: modeOrOptions?.mode ?? DEFAULT_FILE_MODE,
    dirMode: modeOrOptions?.dirMode ?? DEFAULT_DIR_MODE,
    fsync: modeOrOptions?.fsync ?? true,
  }
}

function isRetryableRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

export interface RenameRetryOptions {
  /** 目标平台（默认 `process.platform`，测试可覆盖）。 */
  platform?: NodeJS.Platform
  /** 底层 rename 实现（默认 `node:fs/promises.rename`，测试可注入）。 */
  renameImpl?: (from: string, to: string) => Promise<void>
  /** 最大重试次数（默认 4）。 */
  retries?: number
  /** 线性退避基准时长（毫秒，默认 25）。 */
  baseDelayMs?: number
}

/** 异步原子重命名：Windows 命中 `EPERM`/`EBUSY`/`EACCES`（常见于杀软扫描或短锁）时做有限次线性退避重试。 */
export async function renameWithRetry(from: string, to: string, options?: RenameRetryOptions): Promise<void> {
  const platform = options?.platform ?? process.platform
  const doRename = options?.renameImpl ?? rename
  const maxRetries = options?.retries ?? WINDOWS_RENAME_RETRIES
  const baseDelayMs = options?.baseDelayMs ?? WINDOWS_RENAME_BASE_DELAY_MS
  let attempt = 0
  while (true) {
    try {
      await doRename(from, to)
      return
    } catch (error) {
      if (platform !== 'win32' || !isRetryableRenameError(error) || attempt >= maxRetries) {
        throw error
      }
      attempt += 1
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, baseDelayMs * attempt)
        timer.unref?.()
      })
    }
  }
}

function renameSyncWithRetry(from: string, to: string): void {
  let attempt = 0
  while (true) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      if (process.platform !== 'win32' || !isRetryableRenameError(error) || attempt >= WINDOWS_RENAME_RETRIES) {
        throw error
      }
      attempt += 1
      const deadline = Date.now() + WINDOWS_RENAME_BASE_DELAY_MS * attempt
      while (Date.now() < deadline) {
        // Windows 同步 rename 短退避，仅在命中 EPERM/EBUSY 时触发
      }
    }
  }
}

/** 异步原子写入文本或二进制数据。 */
export async function writeAtomicFile(
  filePath: string,
  data: string | Uint8Array,
  modeOrOptions?: number | AtomicWriteOptions,
): Promise<void> {
  const opts = normalizeOptions(modeOrOptions)
  const dir = dirname(filePath)
  const temp = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  let ownsTemp = false
  try {
    await mkdir(dir, { recursive: true, mode: opts.dirMode })
    const handle = await open(temp, 'wx', opts.mode)
    ownsTemp = true
    try {
      if (typeof data === 'string') {
        await handle.writeFile(data, 'utf8')
      } else {
        await handle.writeFile(data)
      }
      if (opts.fsync) await handle.sync()
    } finally {
      await handle.close()
    }
    await renameWithRetry(temp, filePath)
    ownsTemp = false
  } finally {
    if (ownsTemp) await unlink(temp).catch(() => undefined)
  }
}

/** 异步原子写文本文件（默认 0600 权限，父目录 0700）。 */
export async function writeAtomicText(
  filePath: string,
  content: string,
  modeOrOptions?: number | AtomicWriteOptions,
): Promise<void> {
  await writeAtomicFile(filePath, content, modeOrOptions)
}

/** 异步原子写 JSON 文件（格式化 + 尾换行）。 */
export async function writeAtomicJson(
  filePath: string,
  payload: unknown,
  modeOrOptions?: number | AtomicWriteOptions,
): Promise<void> {
  await writeAtomicFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, modeOrOptions)
}

/** 仅当文件内容变化或不存在时才执行原子写入；返回是否实际发生了写入。 */
export async function writeAtomicIfChanged(
  filePath: string,
  content: string,
  modeOrOptions?: number | AtomicWriteOptions,
): Promise<boolean> {
  try {
    const existing = await readFile(filePath, 'utf8')
    if (existing === content) return false
  } catch {
    // 文件不存在或不可读时直接写入
  }
  await writeAtomicFile(filePath, content, modeOrOptions)
  return true
}

/** 同步原子写 JSON 文件（带 `ownsTemp` 保护、fsync 与 Windows rename 重试）。 */
export function writeAtomicJsonSync(
  filePath: string,
  payload: unknown,
  modeOrOptions?: number | AtomicWriteOptions,
): void {
  const opts = normalizeOptions(modeOrOptions)
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: opts.dirMode })
  const temp = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  const body = `${JSON.stringify(payload, null, 2)}\n`
  let ownsTemp = false
  try {
    const fd = openSync(temp, 'wx', opts.mode)
    ownsTemp = true
    try {
      writeFileSync(fd, body, { encoding: 'utf8' })
      if (opts.fsync) fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSyncWithRetry(temp, filePath)
    ownsTemp = false
  } finally {
    if (ownsTemp) {
      try {
        rmSync(temp, { force: true })
      } catch {
        // 不掩盖原始错误
      }
    }
  }
}
