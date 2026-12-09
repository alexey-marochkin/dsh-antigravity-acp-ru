import { createHash, randomUUID } from 'node:crypto'
import { access, link, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomicJson } from '../storage/atomic-json.js'
import { journal } from './session-map-journal.js'
import type { SessionMapEntry, SessionMapPruneOptions } from './session-store.js'

type Migration = { imported: number; existing: number; invalid: number }
type Row = { key: string; entry: SessionMapEntry }

// В имя файла не попадает ни один символ исходного ключа.
function filename(key: string): string {
  return createHash('sha256').update(key).digest('hex') + '.json'
}

// Используем коды ОС: ошибки прав не должны выглядеть как отсутствие файла.
function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code
}

export class PerChatFiles {
  readonly #dir: string
  #ready?: Promise<Migration>

  // Декодер общий со старой картой: одинаковые поля и правила валидации в обоих форматах.
  constructor(private readonly cacheDir: string, private readonly decode: (value: unknown) => SessionMapEntry | undefined,
    private readonly options: SessionMapPruneOptions = {}) {
    this.#dir = join(cacheDir, 'sessions.d')
  }

  // После ошибки следующая операция повторит миграцию; уже опубликованные файлы не затрагиваются.
  migrate(): Promise<Migration> {
    return this.#ready ??= this.#importLegacy().catch(error => { this.#ready = undefined; throw error })
  }

  // Публикация через link не заменяет существующий файл даже между процессами; marker ставится последним.
  async #importLegacy(): Promise<Migration> {
    const result = { imported: 0, existing: 0, invalid: 0 }
    await mkdir(this.#dir, { recursive: true, mode: 0o700 })
    const marker = join(this.#dir, '.migrated-v3')
    try { await access(marker); return result } catch (error) { if (code(error) !== 'ENOENT') throw error }
    let raw: string | undefined
    try { raw = await readFile(join(this.cacheDir, 'sessions.json'), 'utf8') }
    catch (error) { if (code(error) !== 'ENOENT') { await journal(this.cacheDir, 'read-error', undefined, 'read-io'); throw error } }
    if (raw !== undefined) {
      let map
      try { map = JSON.parse(raw) } catch (error) {
        await journal(this.cacheDir, 'read-error', undefined, 'invalid-json'); throw error
      }
      if (map?.format !== 3 || !map.entries || typeof map.entries !== 'object' || Array.isArray(map.entries)) {
        await journal(this.cacheDir, 'read-error', undefined, 'invalid-format')
        throw new Error('Unsupported legacy session map')
      }
      for (const [key, value] of Object.entries(map.entries)) {
        const entry = this.decode(value)
        if (!entry || ['__proto__', 'constructor', 'prototype'].includes(key)) {
          result.invalid++; await journal(this.cacheDir, 'skip', key, 'invalid-entry'); continue
        }
        const temp = join(this.#dir, `.${randomUUID()}.tmp`)
        await writeFile(temp, JSON.stringify({ key, entry }), { flag: 'wx', mode: 0o600 })
        try {
          await link(temp, join(this.#dir, filename(key)))
          result.imported++
        } catch (error) {
          if (code(error) !== 'EEXIST') throw error
          result.existing++
        } finally { await unlink(temp).catch(() => undefined) }
      }
    }
    await writeAtomicJson(marker, { format: 3 })
    return result
  }

  // TTL влияет на видимость записи, но чтение не отменяет параллельную запись другого владельца.
  #expired(entry: SessionMapEntry): boolean {
    const ttl = this.options.ttlMs ?? 30 * 86_400_000
    return ttl > 0 && entry.updatedAt > 0 && (this.options.now ?? Date.now()) - entry.updatedAt > ttl
  }

  // Проверяем соответствие внутреннего ключа имени файла. Маркер удаления не содержит прежней привязки.
  async #row(name: string, key?: string): Promise<Row | undefined> {
    let raw: string
    try { raw = await readFile(join(this.#dir, name), 'utf8') }
    catch (error) { if (code(error) === 'ENOENT') return; throw error }
    let row
    try { row = JSON.parse(raw) } catch {
      await journal(this.cacheDir, 'read-error', key, 'invalid-json'); return
    }
    if (row === null) return
    if (typeof row?.key === 'string' && filename(row.key) === name && (key === undefined || row.key === key)) {
      const entry = this.decode(row.entry)
      if (entry) return { key: row.key, entry }
    }
    await journal(this.cacheDir, 'skip', key, 'invalid-entry')
  }

  // Обычное чтение касается только запрошенного чата.
  async read(key: string): Promise<SessionMapEntry | undefined> {
    await this.migrate()
    const row = await this.#row(filename(key), key)
    return row && !this.#expired(row.entry) ? row.entry : undefined
  }

  // Ограничиваем обзор по TTL и размеру, не удаляя с диска другие, возможно активные, чаты.
  async readAll(): Promise<Record<string, SessionMapEntry>> {
    await this.migrate()
    const rows: Row[] = []
    for (const name of await readdir(this.#dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const row = await this.#row(name)
      if (row && !this.#expired(row.entry)) rows.push(row)
    }
    rows.sort((a, b) => b.entry.updatedAt - a.entry.updatedAt)
    const max = this.options.maxEntries ?? 500
    return Object.fromEntries((max > 0 ? rows.slice(0, max) : rows).map(row => [row.key, row.entry]))
  }

  // Атомарно заменяем только свой файл; устаревшие входные записи не затрагивают существующую.
  async set(key: string, entry: SessionMapEntry): Promise<'write' | 'older' | 'pruned'> {
    await this.migrate()
    if (this.#expired(entry)) return 'pruned'
    const name = filename(key)
    const previous = await this.#row(name, key)
    if (previous && previous.entry.updatedAt > entry.updatedAt) return 'older'
    await writeAtomicJson(join(this.#dir, name), { key, entry })
    return 'write'
  }

  // Не unlink: параллельный импорт, начатый до появления marker, не сможет воскресить ключ через link.
  async delete(key: string): Promise<void> {
    await this.migrate()
    await writeAtomicJson(join(this.#dir, filename(key)), null)
  }
}
