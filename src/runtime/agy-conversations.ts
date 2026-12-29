/**
 * 官方 `agy conversations list / clean / compact` 磁盘治理（agy 1.5.19+）。
 */

import type { CliRun } from './cli-runner.js'
import { AGY_CLI_TIMEOUT_MS, AgyCliError } from './cli-runner.js'
import { redactSensitiveText } from './redact.js'

const CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{3,127}$/
const CONVERSATIONS_SUMMARY_RE = /^[ \t]*Saved conversations:[ \t]*(\d+)[ \t]*\(total[ \t]+([^)\r\n]+)\)/im
const CONVERSATIONS_BACKUPS_RE = /^[ \t]*backups?[^0-9\r\n]*([0-9]+(?:\.[0-9]+)?[ \t]*(?:[KMGT]?B))/im

/** 单次 `agy conversations clean --yes <ids...>` 最大 ID 数量，确保 Windows 32 KB 命令行长度安全余量。 */
export const CLEAN_CONVERSATION_IDS_CHUNK_SIZE = 50

export interface ConversationsStorageSummary {
  count: number
  totalSize: string
  backupsSize?: string
}

export function parseAgyConversationsList(stdout: string): ConversationsStorageSummary {
  if (/^No saved conversations found\.?$/i.test(stdout.trim())) {
    return { count: 0, totalSize: '0 B' }
  }
  const match = CONVERSATIONS_SUMMARY_RE.exec(stdout)
  if (!match) {
    throw new AgyCliError('cli-bad-output', 'agy conversations list 输出无法解析')
  }
  const count = Number(match[1])
  if (!Number.isSafeInteger(count)) throw new AgyCliError('cli-bad-output', 'agy conversations list 会话数量无效')
  const totalSize = match[2]!.trim()
  const backupsMatch = CONVERSATIONS_BACKUPS_RE.exec(stdout)
  const backupsSize = backupsMatch?.[1]?.trim()
  return {
    count,
    totalSize,
    ...(backupsSize ? { backupsSize } : {}),
  }
}

export async function fetchAgyConversationsSummary(
  run: CliRun,
  cliPath: string,
  homeDir?: string,
  signal?: AbortSignal,
): Promise<ConversationsStorageSummary> {
  const result = await run({
    argv: [cliPath, 'conversations', 'list', '--limit', '1'],
    timeoutMs: AGY_CLI_TIMEOUT_MS,
    ...(homeDir ? { homeDir } : {}),
    ...(signal ? { signal } : {}),
  })
  if (result.exitCode !== 0) {
    const detail = redactSensitiveText(result.stderr.trim() || result.stdout.trim()).slice(-300)
    throw new AgyCliError(
      'cli-failed',
      `agy conversations list 失败（退出码 ${result.exitCode}）${detail ? `：${detail}` : ''}`,
    )
  }
  return parseAgyConversationsList(result.stdout)
}

export async function cleanAgyConversationIds(
  run: CliRun,
  cliPath: string,
  ids: readonly string[],
  homeDir?: string,
  signal?: AbortSignal,
  chunkSize: number = CLEAN_CONVERSATION_IDS_CHUNK_SIZE,
): Promise<boolean> {
  const seen = new Set<string>()
  const safeIds: string[] = []
  for (const raw of ids) {
    const id = raw.trim()
    if (!CONVERSATION_ID_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    safeIds.push(id)
  }
  if (safeIds.length === 0) return false
  const limit = Math.max(1, Math.min(CLEAN_CONVERSATION_IDS_CHUNK_SIZE, Math.trunc(chunkSize)))
  let allSucceeded = true
  for (let offset = 0; offset < safeIds.length; offset += limit) {
    if (signal?.aborted) return false
    const chunk = safeIds.slice(offset, offset + limit)
    const result = await run({
      argv: [cliPath, 'conversations', 'clean', '--yes', ...chunk],
      timeoutMs: AGY_CLI_TIMEOUT_MS,
      ...(homeDir ? { homeDir } : {}),
      ...(signal ? { signal } : {}),
    })
    if (result.exitCode !== 0) allSucceeded = false
  }
  return allSucceeded
}

export interface EphemeralConversationCleaner {
  /** 将待清理的一次性会话 ID 加入对应 homeDir 的防抖合批队列。 */
  enqueue(sessionId: string, homeDir?: string): void
  /** 立即触发已入队批次并等待当前已排队的清理执行完毕。 */
  flush(): Promise<void>
  /** 取消所有未触发的防抖定时器、中止在途子进程并停止接受新任务。 */
  dispose(): void
}

/**
 * 按 `homeDir` 防抖合批、按 <=50 分块并串行执行 `agy conversations clean --yes <ids...>`：
 * 避免多个一次性辅助会话（标题 / 压缩等）并发结束时同时拉起多个 `agy` 子进程并争抢 SQLite 会话库；
 * `dispose()` 会通过共享 `AbortController` 干净中止在途清理子进程。
 */
export function createEphemeralConversationCleaner(options: {
  run: CliRun
  resolveCliPath: () => string | undefined
  debounceMs?: number
  chunkSize?: number
}): EphemeralConversationCleaner {
  const debounceMs = Math.max(0, options.debounceMs ?? 1_500)
  const chunkSize = options.chunkSize ?? CLEAN_CONVERSATION_IDS_CHUNK_SIZE
  const disposeController = new AbortController()
  interface Bucket {
    readonly homeDir: string | undefined
    readonly ids: Set<string>
    timer?: ReturnType<typeof setTimeout>
    chain: Promise<void>
  }
  const buckets = new Map<string, Bucket>()
  let disposed = false

  const drainBucket = (key: string, bucket: Bucket): void => {
    if (bucket.timer !== undefined) {
      clearTimeout(bucket.timer)
      bucket.timer = undefined
    }
    if (disposed || bucket.ids.size === 0) return
    const batch = [...bucket.ids]
    bucket.ids.clear()
    const next = bucket.chain
      .then(async () => {
        if (disposed || disposeController.signal.aborted) return
        const cliPath = options.resolveCliPath()
        if (!cliPath) return
        await cleanAgyConversationIds(
          options.run,
          cliPath,
          batch,
          bucket.homeDir,
          disposeController.signal,
          chunkSize,
        ).catch(() => undefined)
      })
      .finally(() => {
        if (bucket.chain === next && bucket.ids.size === 0 && bucket.timer === undefined) {
          buckets.delete(key)
        }
      })
    bucket.chain = next
  }

  return {
    enqueue(sessionId: string, homeDir?: string): void {
      if (disposed) return
      const trimmed = sessionId.trim()
      if (!CONVERSATION_ID_RE.test(trimmed)) return
      const key = homeDir ?? ''
      let bucket = buckets.get(key)
      if (!bucket) {
        bucket = { homeDir, ids: new Set(), chain: Promise.resolve() }
        buckets.set(key, bucket)
      }
      bucket.ids.add(trimmed)
      if (bucket.timer === undefined) {
        bucket.timer = setTimeout(() => {
          bucket.timer = undefined
          drainBucket(key, bucket)
        }, debounceMs)
        bucket.timer.unref?.()
      }
    },
    async flush(): Promise<void> {
      for (const [key, bucket] of [...buckets]) {
        drainBucket(key, bucket)
      }
      await Promise.allSettled([...buckets.values()].map((bucket) => bucket.chain))
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      disposeController.abort()
      for (const bucket of buckets.values()) {
        if (bucket.timer !== undefined) {
          clearTimeout(bucket.timer)
          bucket.timer = undefined
        }
        bucket.ids.clear()
      }
      buckets.clear()
    },
  }
}

export type ConversationsMaintenanceAction = 'compact' | 'clean-old'

export async function maintainAgyConversations(
  run: CliRun,
  cliPath: string,
  action: ConversationsMaintenanceAction,
  homeDir?: string,
  signal?: AbortSignal,
): Promise<{ summary: ConversationsStorageSummary; detail: string }> {
  const timeoutMs = 120_000
  if (action === 'compact') {
    const compacted = await run({
      argv: [cliPath, 'conversations', 'compact', '--yes'],
      timeoutMs,
      ...(homeDir ? { homeDir } : {}),
      ...(signal ? { signal } : {}),
    })
    if (compacted.exitCode !== 0) {
      const detail = redactSensitiveText(compacted.stderr.trim() || compacted.stdout.trim()).slice(-300)
      throw new AgyCliError('cli-failed', `压缩会话失败（退出码 ${compacted.exitCode}）${detail ? `：${detail}` : ''}`)
    }
    // Сжатие не даёт разрешения удалять резервные копии.
    const summary = await fetchAgyConversationsSummary(run, cliPath, homeDir, signal)
    const firstLine = compacted.stdout.trim().split('\n')[0]?.trim() || '已完成闲置会话压缩'
    return { summary, detail: redactSensitiveText(firstLine).slice(0, 200) }
  }

  const cleaned = await run({
    argv: [cliPath, 'conversations', 'clean', '--older-than', '30d', '--keep-recent', '50', '--yes'],
    timeoutMs,
    ...(homeDir ? { homeDir } : {}),
    ...(signal ? { signal } : {}),
  })
  if (cleaned.exitCode !== 0) {
    const detail = redactSensitiveText(cleaned.stderr.trim() || cleaned.stdout.trim()).slice(-300)
    throw new AgyCliError('cli-failed', `清理旧会话失败（退出码 ${cleaned.exitCode}）${detail ? `：${detail}` : ''}`)
  }
  const summary = await fetchAgyConversationsSummary(run, cliPath, homeDir, signal)
  const firstLine = cleaned.stdout.trim().split('\n')[0]?.trim() || '已完成旧会话清理'
  return { summary, detail: redactSensitiveText(firstLine).slice(0, 200) }
}
