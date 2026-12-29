import { createHash, randomUUID } from 'node:crypto'
import { access, link, mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord } from '../core/guards.js'
import { writeAtomicJson } from '../storage/atomic-fs.js'
import { createStorageDirLock } from '../storage/dir-lock.js'
import { journal } from './session-map-journal.js'
import type { SessionMapEntry } from './session-store.js'

export const SESSION_MAP_FORMAT = 3
export const SESSION_MAP_MAX_ENTRIES = 500
export const SESSION_MAP_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface SessionMapPruneOptions {
  maxEntries?: number
  ttlMs?: number
  now?: number
}

type Migration = { imported: number; existing: number; invalid: number }
type Row = { key: string; entry: SessionMapEntry }
const fileLocks = createStorageDirLock()

// Свидетельство незавершённого запроса нельзя потерять при очистке кэша.
function expired(entry: SessionMapEntry, options: SessionMapPruneOptions): boolean {
  const ttl = options.ttlMs ?? SESSION_MAP_TTL_MS
  return !entry.inFlight && ttl > 0 && entry.updatedAt > 0 && (options.now ?? Date.now()) - entry.updatedAt > ttl
}

// Лимиты применяем к обзору, не удаляя с диска другие, возможно активные, чаты.
export function pruneSessionMap(
  entries: Record<string, SessionMapEntry>,
  options: SessionMapPruneOptions = {},
): Record<string, SessionMapEntry> {
  const max = options.maxEntries ?? SESSION_MAP_MAX_ENTRIES
  const rows = Object.entries(entries)
    .filter(([, entry]) => !expired(entry, options))
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
  return Object.fromEntries(rows.filter(([, entry], index) => max <= 0 || index < max || entry.inFlight))
}

// Сохраняем ограничения старой карты для всех путей импорта и записи.
function validKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
}

// В имя файла не попадает ни один символ исходного ключа.
function filename(key: string): string {
  return `${createHash('sha256').update(key).digest('hex')}.json`
}

// Используем коды ОС: ошибки прав не должны выглядеть как отсутствие файла.
function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code
}

export class PerChatFiles {
  readonly #dir: string
  #ready?: Promise<Migration>

  // Декодер общий со старой картой: одинаковые поля и правила валидации в обоих форматах.
  constructor(
    private readonly cacheDir: string,
    private readonly decode: (value: unknown) => SessionMapEntry | undefined,
    private readonly options: SessionMapPruneOptions = {},
  ) {
    this.#dir = join(cacheDir, 'sessions.d')
  }

  // После ошибки следующая операция повторит миграцию; уже опубликованные файлы не затрагиваются.
  migrate(): Promise<Migration> {
    this.#ready ??= this.#importLegacy().catch((error) => {
      this.#ready = undefined
      throw error
    })
    return this.#ready
  }

  // Публикация через link не заменяет существующий файл даже между процессами; marker ставится последним.
  async #importLegacy(): Promise<Migration> {
    const result = { imported: 0, existing: 0, invalid: 0 }
    await mkdir(this.#dir, { recursive: true, mode: 0o700 })
    const marker = join(this.#dir, '.migrated-v3')
    try {
      await access(marker)
      return result
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error
    }
    let raw: string | undefined
    try {
      raw = await readFile(join(this.cacheDir, 'sessions.json'), 'utf8')
    } catch (error) {
      if (code(error) !== 'ENOENT') {
        await journal(this.cacheDir, 'read-error', undefined, 'read-io')
        throw error
      }
    }
    if (raw !== undefined) {
      let map: unknown
      try {
        map = JSON.parse(raw)
      } catch {
        await journal(this.cacheDir, 'read-error', undefined, 'invalid-json')
        throw new Error('Не удалось разобрать прежнюю карту сессий ACP.')
      }
      if (!isRecord(map) || map.format !== SESSION_MAP_FORMAT || !isRecord(map.entries)) {
        await journal(this.cacheDir, 'read-error', undefined, 'invalid-format')
        throw new Error('Неизвестный формат прежней карты сессий ACP.')
      }
      for (const [key, value] of Object.entries(map.entries)) {
        const entry = this.decode(value)
        if (!entry || !validKey(key)) {
          result.invalid++
          await journal(this.cacheDir, 'skip', key, 'invalid-entry')
          continue
        }
        const temp = join(this.#dir, `.${randomUUID()}.tmp`)
        await writeAtomicJson(temp, { key, entry })
        try {
          await link(temp, join(this.#dir, filename(key)))
          result.imported++
        } catch (error) {
          if (code(error) !== 'EEXIST') throw error
          result.existing++
        } finally {
          await unlink(temp).catch(() => undefined)
        }
      }
    }
    await writeAtomicJson(marker, { format: SESSION_MAP_FORMAT })
    return result
  }

  // Проверяем соответствие внутреннего ключа имени файла. Маркер удаления не содержит прежней привязки.
  async #row(name: string, key?: string): Promise<Row | undefined> {
    let raw: string
    try {
      raw = await readFile(join(this.#dir, name), 'utf8')
    } catch (error) {
      if (code(error) === 'ENOENT') return
      await journal(this.cacheDir, 'read-error', key, 'read-io')
      throw error
    }
    let row: unknown
    try {
      row = JSON.parse(raw)
    } catch {
      await journal(this.cacheDir, 'read-error', key, 'invalid-json')
      // Не заменяем повреждённую запись как отсутствующую: в ней мог остаться inFlight.
      if (key !== undefined) throw new Error('Не удалось разобрать привязку чата ACP.')
      return
    }
    if (row === null) return
    if (
      isRecord(row) &&
      typeof row.key === 'string' &&
      validKey(row.key) &&
      filename(row.key) === name &&
      (key === undefined || row.key === key)
    ) {
      const entry = this.decode(row.entry)
      if (entry) return { key: row.key, entry }
    }
    await journal(this.cacheDir, 'skip', key, 'invalid-entry')
    if (key !== undefined) throw new Error('Некорректная привязка чата ACP.')
  }

  // Обычное чтение касается только запрошенного чата.
  async read(key: string): Promise<SessionMapEntry | undefined> {
    await this.migrate()
    const row = await this.#row(filename(key), key)
    return row && !expired(row.entry, this.options) ? row.entry : undefined
  }

  // Ограничиваем обзор по TTL и размеру, не удаляя с диска другие, возможно активные, чаты.
  async readAll(): Promise<Record<string, SessionMapEntry>> {
    await this.migrate()
    const entries: Record<string, SessionMapEntry> = {}
    for (const name of await readdir(this.#dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const row = await this.#row(name)
      if (row) entries[row.key] = row.entry
    }
    return pruneSessionMap(entries, this.options)
  }

  // В одном процессе проверка времени и замена файла сериализованы только для одного ключа.
  async set(key: string, value: SessionMapEntry): Promise<'write' | 'older' | 'pruned' | 'invalid-entry'> {
    const entry = this.decode(value)
    if (!entry || !validKey(key)) return 'invalid-entry'
    await this.migrate()
    if (expired(entry, this.options)) return 'pruned'
    const name = filename(key)
    const file = join(this.#dir, name)
    return fileLocks.runExclusive<'write' | 'older'>(file, async () => {
      const previous = await this.#row(name, key)
      if (previous && previous.entry.updatedAt > entry.updatedAt) return 'older'
      await writeAtomicJson(file, { key, entry })
      return 'write'
    })
  }

  // Не unlink: параллельный импорт, начатый до появления marker, не сможет воскресить ключ через link.
  async delete(key: string): Promise<void> {
    await this.migrate()
    const file = join(this.#dir, filename(key))
    await fileLocks.runExclusive(file, () => writeAtomicJson(file, null))
  }
}
