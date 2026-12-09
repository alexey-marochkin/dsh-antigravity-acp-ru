/**
 * 统一的原子文件写入原语（tmp + wx + rename + 失败清理）。
 * 取代此前分散在 accounts/store、catalog-cache、session-map、credentials 的四份重复实现。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

const WINDOWS_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const RENAME_RETRY_DELAYS_MS = [15, 30, 60, 120] as const

function isTransientRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && WINDOWS_RETRY_CODES.has(code)
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* резервное ожидание при недоступном SharedArrayBuffer */ }
  }
}

/** Асинхронный rename с короткими повторами при временных блокировках файлов на Windows (EPERM/EACCES/EBUSY). */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      if (delay === undefined || !isTransientRenameError(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
}

/** Синхронный rename с короткими повторами при временных блокировках файлов на Windows (EPERM/EACCES/EBUSY). */
export function renameSyncWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      if (delay === undefined || !isTransientRenameError(error)) throw error
      sleepSync(delay)
    }
  }
}

/** 异步原子写文本文件（默认 0600 权限）。 */
export async function writeAtomicText(filePath: string, content: string, mode = 0o600): Promise<void> {
  const dir = dirname(filePath)
  const temp = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  let ownsTemp = false
  try {
    await mkdir(dir, { recursive: true })
    const handle = await open(temp, 'wx', mode)
    ownsTemp = true
    try {
      await handle.writeFile(content, 'utf8')
    } finally {
      await handle.close()
    }
    await renameWithRetry(temp, filePath)
    ownsTemp = false
  } finally {
    if (ownsTemp) await unlink(temp).catch(() => undefined)
  }
}

/** 异步原子写 JSON 文件（格式化 + 尾换行）。 */
export async function writeAtomicJson(filePath: string, payload: unknown, mode = 0o600): Promise<void> {
  await writeAtomicText(filePath, `${JSON.stringify(payload, null, 2)}\n`, mode)
}

/** 同步原子写 JSON 文件（写完回读自检再 rename，供 accounts/store 同步持久化使用）。 */
export function writeAtomicJsonSync(filePath: string, payload: unknown, mode = 0o600): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temp = join(dir, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  const body = `${JSON.stringify(payload, null, 2)}\n`
  try {
    writeFileSync(temp, body, { encoding: 'utf8', mode, flag: 'wx' })
    JSON.parse(readFileSync(temp, 'utf8'))
    renameSyncWithRetry(temp, filePath)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* не скрывать исходную ошибку */ }
    throw error
  }
}
