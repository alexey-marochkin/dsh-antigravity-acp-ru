/** Привязка чата DSH к сессии ACP. Версия маршрута не зависит от формата карты. */
import { isRecord } from '../core/guards.js'
import { PerChatFiles, type SessionMapPruneOptions } from './per-chat-files.js'
import { deleteReason, journal } from './session-map-journal.js'

export {
  pruneSessionMap,
  SESSION_MAP_FORMAT,
  SESSION_MAP_MAX_ENTRIES,
  SESSION_MAP_TTL_MS,
  type SessionMapPruneOptions,
} from './per-chat-files.js'

/** 单一显式会话生命周期状态视图（从兼容的持久化标志位归一化派生）。 */
export type SessionStatus = 'active' | 'cancelled' | 'in-flight' | 'reset-pending'

export function sessionStatusOf(
  entry: Pick<SessionMapEntry, 'resetPending' | 'inFlight' | 'cancelled'>,
): SessionStatus {
  if (entry.resetPending === true) return 'reset-pending'
  if (entry.inFlight === true) return 'in-flight'
  if (entry.cancelled === true) return 'cancelled'
  return 'active'
}

export interface SessionMapEntry {
  sessionId: string
  cwd: string
  sentCount: number
  sentHash: string
  /** 非 developer 对话主干的已发送条数（用于在历史 developer 快照退休后仍原位复用/resume）。 */
  coreSentCount?: number
  /** 非 developer 对话主干的前缀哈希。 */
  coreSentHash?: string
  /** 非 developer 对话主干的耐裁剪骨架前缀哈希（用于跨进程 resume 识别工具结果裁剪与图片 offload）。 */
  coreSkeletonHash?: string
  /** 已发送的 developer 消息短指纹序列（按发送顺序，用于识别纯退休与原地改写/中插）。 */
  sentDeveloperDigests?: readonly string[]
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
  /** 历史前缀和回复的联合指纹 → ACP messageId，用于精确分叉。 */
  turnMessageIds?: Record<string, string>
  cancelled?: boolean
  /** prompt 已发出但尚未正常收尾（用于崩溃/重启或取消超时后安全 `reset-fresh`，避免复用脏会话也避免误报无映射）。 */
  inFlight?: boolean
  /**
   * 已决定重建（`reset-fresh`）或远端明确返回 `-32002`（会话已失效），等待下一轮开新会话覆写。
   * 保留磁盘占位而非提前删除条目，防止 `openNew()` 瞬态失败或 `-32002` 后发生进程重启 / 插件重载，
   * 导致永久锁死为 `AGY_SESSION_UNRECOVERABLE`（Issue #23）。
   */
  resetPending?: boolean
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function isShortDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

const MAX_TURN_MESSAGE_IDS = 64

function parseTurnMessageIds(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    if (!isHash(k) || typeof v !== 'string' || v.trim() === '') continue
    out[k] = v.trim()
    count += 1
    if (count >= MAX_TURN_MESSAGE_IDS) break
  }
  return count > 0 ? out : undefined
}

function parseDeveloperDigests(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  if (!value.every(isShortDigest)) return undefined
  return [...value]
}

// Одинаковая проверка строк старой карты v3 и отдельных файлов, включая маршруты v4.
export function decodeEntry(entry: unknown): SessionMapEntry | undefined {
  if (!isRecord(entry)) return undefined
  const row = entry as Partial<SessionMapEntry>
  if (typeof row.sessionId !== 'string' || row.sessionId === '') return undefined
  if (typeof row.cwd !== 'string' || row.cwd === '') return undefined
  if (row.inFlight !== undefined && typeof row.inFlight !== 'boolean') return undefined
  if (!Number.isSafeInteger(row.sentCount) || row.sentCount === undefined || row.sentCount < 0) return undefined
  if (!isHash(row.sentHash) || !isHash(row.outputHash) || !isHash(row.route)) return undefined
  if (row.routeBase !== undefined && !isHash(row.routeBase)) return undefined
  if (row.routeSystem !== undefined && !isHash(row.routeSystem)) return undefined
  if (row.accountId !== undefined && (typeof row.accountId !== 'string' || row.accountId.trim() === ''))
    return undefined
  const routeVersion =
    typeof row.routeVersion === 'number' && Number.isSafeInteger(row.routeVersion) ? row.routeVersion : 0
  const coreSentCount =
    typeof row.coreSentCount === 'number' && Number.isSafeInteger(row.coreSentCount) && row.coreSentCount >= 0
      ? row.coreSentCount
      : undefined
  const coreSentHash = isHash(row.coreSentHash) ? row.coreSentHash : undefined
  const coreSkeletonHash = isHash(row.coreSkeletonHash) ? row.coreSkeletonHash : undefined
  const sentDeveloperDigests = parseDeveloperDigests(row.sentDeveloperDigests)
  const turnMessageIds = parseTurnMessageIds(row.turnMessageIds)
  return {
    sessionId: row.sessionId,
    cwd: row.cwd,
    sentCount: row.sentCount,
    sentHash: row.sentHash,
    ...(coreSentCount !== undefined && (coreSentHash !== undefined || coreSkeletonHash !== undefined)
      ? { coreSentCount }
      : {}),
    ...(coreSentCount !== undefined && coreSentHash !== undefined ? { coreSentHash } : {}),
    ...(coreSentCount !== undefined && coreSkeletonHash !== undefined ? { coreSkeletonHash } : {}),
    ...(sentDeveloperDigests !== undefined ? { sentDeveloperDigests } : {}),
    outputHash: row.outputHash,
    route: row.route,
    ...(isHash(row.routeBase) ? { routeBase: row.routeBase } : {}),
    ...(isHash(row.routeSystem) ? { routeSystem: row.routeSystem } : {}),
    routeVersion,
    ...(row.accountId !== undefined ? { accountId: row.accountId.trim() } : {}),
    updatedAt: typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
    ...(turnMessageIds !== undefined ? { turnMessageIds } : {}),
    ...(row.cancelled === true ? { cancelled: true } : {}),
    ...(row.inFlight === true ? { inFlight: true } : {}),
    ...(row.resetPending === true ? { resetPending: true } : {}),
  }
}

// Общий вход для адресного доступа, миграции и диагностического обзора.
export function perChatFiles(dir: string, options?: SessionMapPruneOptions): PerChatFiles {
  return new PerChatFiles(dir, decodeEntry, options)
}

// Диагностика видит все записи; обычный get не перечисляет каталог.
export async function readSessionMap(dir: string): Promise<Record<string, SessionMapEntry>> {
  return perChatFiles(dir, { ttlMs: 0, maxEntries: 0 }).readAll()
}

// Совместимость с записью явного набора изменений, а не всего снимка из памяти.
export async function writeSessionMap(
  dir: string,
  entries: Record<string, SessionMapEntry>,
  deleted?: ReadonlySet<string>,
  options?: SessionMapPruneOptions,
): Promise<boolean> {
  const files = perChatFiles(dir, options)
  try {
    for (const key of deleted ?? []) if (!Object.hasOwn(entries, key)) await files.delete(key)
    for (const [key, entry] of Object.entries(entries)) await files.set(key, entry)
    return true
  } catch {
    return false
  }
}

export interface SessionStoreBackend {
  load(): Promise<Record<string, SessionMapEntry>>
  save(entries: Record<string, SessionMapEntry>, deletedKeys?: ReadonlySet<string>): Promise<void> | void
  onError?(): void
}

type Mutation = { kind: 'set'; key: string; entry: SessionMapEntry } | { kind: 'delete'; key: string; reason?: string }

interface FileSessionStoreBackend {
  read(key: string): Promise<SessionMapEntry | undefined>
  write(mutation: Mutation): Promise<boolean>
  onError?(): void
}

export class SessionStore implements AsyncDisposable {
  #entries = new Map<string, SessionMapEntry>()
  readonly #pending = new Map<string, Mutation>()
  #loaded = false
  #writes: Promise<void> = Promise.resolve()
  #errorReported = false

  constructor(private readonly backend: SessionStoreBackend | FileSessionStoreBackend) {}

  // Читаем с диска в порядке вызовов, чтобы старое чтение не отменило последующий set/delete в peek.
  get(key: string): Promise<SessionMapEntry | undefined> {
    return this.#run(async () => {
      if ('read' in this.backend) {
        const entry = await this.backend.read(key)
        if (entry) this.#entries.set(key, entry)
        else this.#entries.delete(key)
      } else {
        await this.#ensureLoaded(this.backend)
      }
      return structuredClone(this.#entries.get(key))
    })
  }

  // Синхронно учитываем фоновые изменения; критический маркер виден только после подтверждения.
  peek(key: string): SessionMapEntry | undefined {
    const pending = this.#pending.get(key)
    if (pending) return pending.kind === 'set' ? structuredClone(pending.entry) : undefined
    return structuredClone(this.#entries.get(key))
  }

  set(key: string, entry: SessionMapEntry): void {
    void this.#enqueue({ kind: 'set', key, entry: structuredClone(entry) })
  }

  // Ждём именно эту запись, а не хвост очереди, в котором ошибки фоновых операций уже перехвачены.
  async setCritical(key: string, entry: SessionMapEntry): Promise<void> {
    try {
      await this.#enqueue({ kind: 'set', key, entry: structuredClone(entry) }, true)
    } catch {
      throw new Error('Не удалось сохранить маркер незавершённого хода ACP. Запрос не отправлен.')
    }
  }

  delete(key: string, reason?: string): void {
    void this.#enqueue({ kind: 'delete', key, reason })
  }

  async flush(): Promise<void> {
    await this.#writes
  }

  async close(): Promise<void> {
    await this.flush()
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  // Старый интерфейс load/save нужен для внедряемых хранилищ, но не для файлов отдельных чатов.
  async #ensureLoaded(backend: SessionStoreBackend): Promise<void> {
    if (this.#loaded) return
    this.#entries = new Map(Object.entries(await backend.load()))
    this.#loaded = true
  }

  // Изменяем подтверждённое состояние только после успешной записи. Сбой не попадёт в следующий снимок.
  #enqueue(mutation: Mutation, critical = false): Promise<void> {
    const { key } = mutation
    if (!critical) this.#pending.set(key, mutation)
    return this.#run(async () => {
      try {
        if ('write' in this.backend) {
          if (!(await this.backend.write(mutation))) {
            if (critical) throw new Error('Критическая запись пропущена.')
            return
          }
        } else {
          await this.#ensureLoaded(this.backend)
          const snapshot = new Map(this.#entries)
          if (mutation.kind === 'set') snapshot.set(key, mutation.entry)
          else snapshot.delete(key)
          const deleted = mutation.kind === 'delete' ? new Set([key]) : undefined
          await this.backend.save(structuredClone(Object.fromEntries(snapshot)), deleted)
        }
        if (mutation.kind === 'set') this.#entries.set(key, mutation.entry)
        else this.#entries.delete(key)
      } finally {
        if (this.#pending.get(key) === mutation) this.#pending.delete(key)
      }
    })
  }

  // Возвращаем реальный результат операции, но следующий элемент очереди запускаем и после ошибки.
  #run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#writes.then(operation)
    this.#writes = result.then(
      () => {
        this.#errorReported = false
      },
      () => {
        if (this.#errorReported) return
        this.#errorReported = true
        try {
          this.backend.onError?.()
        } catch {
          // Отказ диагностики не должен блокировать следующие записи.
        }
      },
    )
    return result
  }
}

export function createFileSessionStore(
  cacheDir: string,
  onError?: () => void,
  options?: SessionMapPruneOptions,
): SessionStore {
  const files = perChatFiles(cacheDir, options)
  return new SessionStore({
    read: async (key) => {
      try {
        const entry = await files.read(key)
        if (!entry) await journal(cacheDir, 'skip', key, 'get-miss')
        return entry
      } catch {
        throw new Error('Не удалось прочитать карту сессий ACP.')
      }
    },
    write: async (mutation) => {
      const { key } = mutation
      try {
        if (mutation.kind === 'delete') {
          await files.delete(key)
          await journal(cacheDir, 'delete', key, deleteReason(mutation.reason))
        } else {
          const result = await files.set(key, mutation.entry)
          if (result !== 'write') {
            await journal(cacheDir, 'skip', key, result)
            return false
          }
          await journal(cacheDir, 'write', key)
        }
        return true
      } catch (error) {
        await journal(cacheDir, 'write-error', key, 'write-io')
        throw error
      }
    },
    onError,
  })
}
