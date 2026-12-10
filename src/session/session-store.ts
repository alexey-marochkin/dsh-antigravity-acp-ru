/**
 * 持久化 ACP 会话映射表（format v3）。
 *
 * v1.0 核心简化与修复：
 * - 保留 `routeVersion`、`routeBase` 与 `accountId`：避免重启软失效、避免切档位判死对话、
 *   避免跨账号把旧账号的 sessionId 拿去新账号 `session/resume`；
 * - 方案 A 下进程内只有一个共享 `SessionCoordinator`，彻底移除跨 worker 的 `symbol`
 *   所有权/claim/unclaim 复杂度；
 * - 复用 `atomic-json.ts` 统一原子写。
 */
import { PerChatFiles } from './per-chat-files.js'
import { deleteReason, journal } from './session-map-journal.js'

export interface SessionMapEntry {
  sessionId: string
  cwd: string
  sentCount: number
  sentHash: string
  outputHash: string
  /** 完整路由指纹（provider / 模型 / 思考档位 / system）。 */
  route: string
  /** 去掉思考档位的路由指纹：档位是可运行时调整的旋钮，只变它不该判定会话报废。 */
  routeBase?: string
  /** 去掉模型与思考档位的路由指纹（仅 provider / system）：用于区分同 provider 切模型与系统提示变化。 */
  routeSystem?: string
  routeVersion: number
  /** 建立该 ACP 会话时所属的账号 ID；切账号时走 `reset-fresh` 而非跨账号 resume。 */
  accountId?: string
  updatedAt: number
  cancelled?: boolean
  /** prompt 已发出但尚未正常收尾（用于崩溃/重启或取消超时后安全 `reset-fresh`，避免复用脏会话也避免误报无映射）。 */
  inFlight?: boolean
}

export const SESSION_MAP_FORMAT = 3
export const SESSION_MAP_MAX_ENTRIES = 500
export const SESSION_MAP_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface SessionMapPruneOptions {
  maxEntries?: number
  ttlMs?: number
  now?: number
}

/** 按 updatedAt 降序裁剪会话映射：移除超过 TTL 的陈旧条目，并限制最大保留条数。 */
export function pruneSessionMap(
  entries: Record<string, SessionMapEntry>,
  options: SessionMapPruneOptions = {},
): Record<string, SessionMapEntry> {
  const maxEntries = options.maxEntries ?? SESSION_MAP_MAX_ENTRIES
  const ttlMs = options.ttlMs ?? SESSION_MAP_TTL_MS
  const now = options.now ?? Date.now()
  const kept = Object.entries(entries)
    .filter(([, entry]) => !(ttlMs > 0 && entry.updatedAt > 0 && now - entry.updatedAt > ttlMs))
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
  const bounded = maxEntries > 0 && kept.length > maxEntries ? kept.slice(0, maxEntries) : kept
  return Object.fromEntries(bounded)
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function decodeEntry(entry: unknown): SessionMapEntry | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const row = entry as Partial<SessionMapEntry>
  if (typeof row.sessionId !== 'string' || row.sessionId === '') return undefined
  if (typeof row.cwd !== 'string' || row.cwd === '') return undefined
  if (!Number.isSafeInteger(row.sentCount) || row.sentCount === undefined || row.sentCount < 0) return undefined
  if (!isHash(row.sentHash) || !isHash(row.outputHash) || !isHash(row.route)) return undefined
  if (row.routeBase !== undefined && !isHash(row.routeBase)) return undefined
  if (row.routeSystem !== undefined && !isHash(row.routeSystem)) return undefined
  if (row.accountId !== undefined && (typeof row.accountId !== 'string' || row.accountId.trim() === '')) return undefined
  const routeVersion = typeof row.routeVersion === 'number' && Number.isSafeInteger(row.routeVersion)
    ? row.routeVersion
    : 0
  return {
    sessionId: row.sessionId,
    cwd: row.cwd,
    sentCount: row.sentCount,
    sentHash: row.sentHash,
    outputHash: row.outputHash,
    route: row.route,
    ...(isHash(row.routeBase) ? { routeBase: row.routeBase } : {}),
    ...(isHash(row.routeSystem) ? { routeSystem: row.routeSystem } : {}),
    routeVersion,
    ...(typeof row.accountId === 'string' && row.accountId.trim() !== '' ? { accountId: row.accountId.trim() } : {}),
    updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
    ...(row.cancelled === true ? { cancelled: true } : {}),
    ...(row.inFlight === true ? { inFlight: true } : {}),
  }
}

export const perChatFiles = (dir: string, options?: SessionMapPruneOptions) => new PerChatFiles(dir, decodeEntry, options)
export async function readSessionMap(dir: string) { return perChatFiles(dir, { ttlMs: 0, maxEntries: 0 }).readAll() }
export async function writeSessionMap(dir: string, entries: Record<string, SessionMapEntry>, deleted?: ReadonlySet<string>, options?: SessionMapPruneOptions) {
  const files = perChatFiles(dir, options)
  try {
    for (const key of deleted ?? []) if (!Object.hasOwn(entries, key)) await files.delete(key)
    for (const [key, entry] of Object.entries(entries)) if (decodeEntry(entry)) await files.set(key, entry)
    return true
  } catch { return false }
}

type Mutation = { kind: 'set' | 'delete'; key: string; reason?: string }

export interface SessionStoreBackend {
  read?(key: string): Promise<SessionMapEntry | undefined>
  load(): Promise<Record<string, SessionMapEntry>>
  save(entries: Record<string, SessionMapEntry>, deletedKeys?: ReadonlySet<string>, mutation?: Mutation): Promise<void> | void
  onMiss?(key: string): Promise<void> | void
  onError?(): void
}

export class SessionStore {
  #entries: Record<string, SessionMapEntry> = {}
  readonly #deleted = new Map<string, number>()
  #deleteSeq = 0
  #ready?: Promise<void>
  #writes: Promise<void> = Promise.resolve()
  #errorReported = false

  constructor(private readonly backend: SessionStoreBackend) {}

  async get(key: string): Promise<SessionMapEntry | undefined> {
    await this.#ensureLoaded()
    if (this.backend.read) await this.flush()
    const entry = this.backend.read ? await this.backend.read(key) : this.#entries[key]
    if (!entry) await this.backend.onMiss?.(key)
    return entry ? { ...entry } : undefined
  }

  set(key: string, entry: SessionMapEntry): void {
    this.#deleted.delete(key)
    this.#entries[key] = { ...entry }
    this.#enqueue({ kind: 'set', key })
  }

  // В отличие от фонового set, возвращает результат именно этой записи, а не всей очереди.
  async setCritical(key: string, entry: SessionMapEntry): Promise<void> {
    await this.#ensureLoaded()
    const previous = this.#entries[key]
    const marker = { ...entry }
    this.#entries[key] = marker
    this.#deleted.delete(key)
    try {
      await this.#enqueue({ kind: 'set', key })
    } catch {
      if (this.#entries[key] === marker) {
        if (previous) this.#entries[key] = previous
        else delete this.#entries[key]
      }
      throw new Error('Не удалось сохранить маркер незавершённого хода ACP. Запрос не отправлен.')
    }
  }

  delete(key: string, reason?: string): void {
    delete this.#entries[key]
    this.#deleted.set(key, ++this.#deleteSeq)
    this.#enqueue({ kind: 'delete', key, reason })
  }

  async flush(): Promise<void> {
    await this.#writes
  }

  async close(): Promise<void> {
    await this.#ready
    await this.flush()
  }

  async #ensureLoaded(): Promise<void> {
    this.#ready ??= this.backend.load().then(
      (entries) => {
        const merged: Record<string, SessionMapEntry> = { ...entries, ...this.#entries }
        for (const deletedKey of this.#deleted.keys()) {
          delete merged[deletedKey]
        }
        this.#entries = merged
      },
      () => { this.#reportError() },
    )
    await this.#ready
  }

  #enqueue(mutation: Mutation): Promise<void> {
    const snapshot = this.backend.read ? (mutation.kind === 'set' ? { [mutation.key]: { ...this.#entries[mutation.key]! } } : {}) : structuredClone(this.#entries)
    const deletedSnapshot = new Map(this.#deleted)
    const deletedKeys = deletedSnapshot.size > 0 ? new Set(deletedSnapshot.keys()) : undefined
    const write = this.#writes.then(async () => {
      await this.#ensureLoaded()
      await this.backend.save(snapshot, deletedKeys, mutation)
      for (const [key, seq] of deletedSnapshot) {
        if (this.#deleted.get(key) === seq) this.#deleted.delete(key)
      }
      this.#errorReported = false
    })
    this.#writes = write.catch(() => { this.#reportError() })
    return write
  }

  #reportError(): void {
    if (!this.#errorReported) this.backend.onError?.()
    this.#errorReported = true
  }
}

export function createFileSessionStore(
  cacheDir: string,
  onError?: () => void,
  options?: SessionMapPruneOptions,
): SessionStore {
  const files = perChatFiles(cacheDir, options)
  return new SessionStore({
    load: async () => ({}),
    read: key => files.read(key),
    onMiss: key => journal(cacheDir, 'skip', key, 'get-miss'),
    save: async (entries, _deleted, mutation) => {
      if (!mutation) throw new Error('Missing session mutation')
      const { key } = mutation
      try {
        if (mutation.kind === 'delete') {
          await files.delete(key)
          await journal(cacheDir, 'delete', key, deleteReason(mutation.reason))
        } else {
          const result = await files.set(key, entries[key]!)
          if (result === 'write') await journal(cacheDir, 'write', key)
          else {
            await journal(cacheDir, 'skip', key, result)
            if (entries[key]?.inFlight) throw new Error('Маркер незавершённого хода ACP не записан')
          }
        }
      } catch (error) {
        await journal(cacheDir, 'write-error', key, 'write-io')
        throw error
      }
    },
    onError,
  })
}
