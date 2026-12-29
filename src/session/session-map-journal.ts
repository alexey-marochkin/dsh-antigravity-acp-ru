import { createHash } from 'node:crypto'
import { appendFile, lstat, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { renameWithRetry } from '../storage/atomic-fs.js'

// Допустимые причины удаления привязки: без путей, идентификаторов и текста ошибок.
export const SESSION_DELETE_REASON = {
  executorNotice: 'executor-notice',
  inFlight: 'in-flight',
  cwdChanged: 'cwd-changed',
  routeVersionChanged: 'route-version-changed',
  accountChanged: 'account-changed',
  routeMismatch: 'route-mismatch',
  compacted: 'history-compacted',
  notAppended: 'history-not-appended',
  prefixChanged: 'prefix-changed',
  interrupted: 'interrupted-turn',
  outputChanged: 'output-changed',
  unmatchedTool: 'unmatched-tool-result',
  noDelta: 'no-delta',
  accountRelogin: 'account-relogin',
  toolsEnabled: 'tools-enabled',
  resumeDisabled: 'resume-disabled',
  unsettledError: 'unsettled-turn-error',
  firstError: 'first-turn-error',
  repeatedError: 'repeated-turn-error',
  explicitRelease: 'explicit-release',
  promptBuildFailed: 'prompt-build-failed',
  executorRetry: 'executor-retry',
  resumeFailed: 'resume-failed',
} as const
export type SessionDeleteReason = (typeof SESSION_DELETE_REASON)[keyof typeof SESSION_DELETE_REASON]

export const JOURNAL_NAME = 'session-map-events.jsonl'
export const JOURNAL_MAX_BYTES = 64 * 1024
const pending = new Map<string, Promise<void>>()
const deleteReasons = new Set<string>(Object.values(SESSION_DELETE_REASON))

type Event = 'write' | 'delete' | 'read-error' | 'write-error' | 'skip'
type Reason =
  | 'unspecified'
  | 'other'
  | 'invalid-json'
  | 'invalid-format'
  | 'invalid-entry'
  | 'get-miss'
  | 'read-io'
  | 'write-io'
  | 'pruned'
  | 'older'
  | SessionDeleteReason

// В журнал попадают только коды причин, а не произвольный текст вызывающей стороны.
export function deleteReason(reason?: string): Reason {
  return reason === undefined ? 'unspecified' : deleteReasons.has(reason) ? (reason as Reason) : 'other'
}

// Ограничиваем два поколения по байтам; отказ диагностики не должен ломать карту.
export async function journal(dir: string, event: Event, key?: string, reason?: Reason): Promise<void> {
  const file = resolve(dir, JOURNAL_NAME)
  const line = `${JSON.stringify({
    time: new Date().toISOString(),
    event,
    reason,
    keyHash: key === undefined ? undefined : createHash('sha256').update(key).digest('hex'),
  })}\n`
  const write = (pending.get(file) ?? Promise.resolve())
    .then(async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const st = await lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (st && !st.isFile()) return
      if (st && st.size + Buffer.byteLength(line) > JOURNAL_MAX_BYTES) await renameWithRetry(file, `${file}.1`)
      await appendFile(file, line, { mode: 0o600 })
    })
    .catch(() => undefined)
  pending.set(file, write)
  await write
  if (pending.get(file) === write) pending.delete(file)
}
