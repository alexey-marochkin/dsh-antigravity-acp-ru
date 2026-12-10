import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmModelReasoningInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { canonicalHiddenModels } from '../shared/model-groups.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import { writeAtomicJson } from '../storage/atomic-json.js'
import { findModelSelector, findThoughtLevelSelector } from './model-router.js'
import type { ThoughtLevelSelector } from './model-router.js'

export interface CatalogModelEntry {
  id: string
  name: string
  description?: string
  contextWindow?: number
}

export interface CatalogStoreOptions {
  cacheDir?: string
  acpVersion: string
  readHiddenModels?: () => readonly string[] | undefined
  canReadImages?: () => boolean
  onCatalogChanged?: () => void
}

// Консервативная ёмкость до первого usage_update; в файл записываем только измерения.
export function defaultContextWindowFor(modelId: string): number {
  if (/gemini/i.test(modelId)) return 1_048_576
  if (/claude/i.test(modelId)) return 200_000
  return 128_000
}

export class CatalogStore {
  #models = new Map<string, CatalogModelEntry>()
  #levels = new Map<string, ThoughtLevelSelector>()
  #imageSupported: boolean | undefined
  #cacheLoading: Promise<void> | undefined
  #observed = false
  #accountId?: string
  #revision?: number
  #generation = 0
  #writes: Promise<void> = Promise.resolve()
  constructor(private readonly options: CatalogStoreOptions) {}

  get generation(): number { return this.#generation }
  get imageSupported(): boolean | undefined { return this.#imageSupported }

  // Переключаем весь снимок атомарно; старые ссылки ACP не могут обновлять новую область.
  selectAccount(account: { id: string; revision?: number } | undefined): void {
    if (account?.id === this.#accountId && account?.revision === this.#revision) return
    this.#accountId = account?.id
    this.#revision = account?.revision
    this.#generation++
    this.#models.clear()
    this.#levels.clear()
    this.#imageSupported = undefined
    this.#cacheLoading = undefined
    this.#observed = false
  }

  setImageSupported(supported: boolean): void {
    if (this.#imageSupported === supported) return
    this.#imageSupported = supported
    this.options.onCatalogChanged?.()
  }

  noteContextWindow(modelId: string, size: number): void {
    const model = this.#models.get(modelId)
    if (!model || !Number.isFinite(size) || size < 1 || model.contextWindow === Math.trunc(size)) return
    model.contextWindow = Math.trunc(size)
    this.#save()
    this.options.onCatalogChanged?.()
  }

  // Список является снимком, не объединением. Уровни принадлежат только явно выбранной модели.
  observeConfigOptions(configOptions: readonly SessionConfigOption[] | null | undefined,
    options?: { readonly authoritative?: boolean; readonly modelId?: string },
  ): boolean {
    const selector = findModelSelector(configOptions)
    if (!selector) return false
    const first = !this.#observed
    this.#observed = true
    const next = new Map(selector.options.map(opt => {
      const contextWindow = this.#models.get(opt.value)?.contextWindow
      return [opt.value, { id: opt.value, name: opt.name, ...(opt.description ? { description: opt.description } : {}),
        ...(contextWindow === undefined ? {} : { contextWindow }) }]
    }))
    let changed = first || JSON.stringify([...next.values()]) !== JSON.stringify([...this.#models.values()])
    this.#models = next
    for (const id of this.#levels.keys()) if (!next.has(id)) this.#levels.delete(id)
    const id = selector.currentValue
    if (id && next.has(id)) {
      const old = this.#levels.get(id)
      const thought = findThoughtLevelSelector(configOptions)
      if (thought?.options.length) {
        const preferred = options?.authoritative === false ? old?.currentValue : thought.currentValue
        const level = { configId: thought.configId, options: thought.options,
          ...(thought.options.some(opt => opt.value === preferred) ? { currentValue: preferred } : {}) }
        if (JSON.stringify(old) !== JSON.stringify(level)) {
          this.#levels.set(id, level)
          changed = true
        }
      } else if (this.#levels.delete(id)) changed = true
    }
    if (changed) {
      this.#save()
      this.options.onCatalogChanged?.()
    }
    return changed
  }

  async flush(): Promise<void> { await this.#writes }

  async listVisibleModels(provider = PROVIDER_ID): Promise<LlmModelInfo[]> {
    const generation = this.generation
    const rows = await this.listAllModels(provider)
    const hidden = new Set(canonicalHiddenModels(this.options.readHiddenModels?.()))
    return generation === this.generation ? rows.filter(row => !hidden.has(row.id)) : []
  }

  async listAllModels(provider = PROVIDER_ID): Promise<LlmModelInfo[]> {
    const generation = this.generation
    await this.#load()
    if (generation !== this.generation) return []
    const inputModalities = this.#inputModalities()
    return [...this.#models.values()].map(({ id, name, description }) => ({ id, name, provider,
      ...(description ? { description } : {}), ...(inputModalities ? { inputModalities } : {}) }))
  }

  // Сохранённый ID чата остаётся видимым даже вне каталога; выбирает модель только пользователь.
  async resolveModel(provider: string, id: string): Promise<LlmResolvedModelInfo> {
    await this.#load()
    const known = this.#models.get(id)
    const reasoning = this.#reasoning(id)
    const inputModalities = this.#inputModalities()
    return { provider, id, name: known?.name ?? id,
      ...(known?.description ? { description: known.description } : {}),
      context: { contextWindow: known?.contextWindow ?? defaultContextWindowFor(id) },
      ...(inputModalities ? { inputModalities } : {}), ...(reasoning ? { reasoning } : {}) }
  }

  #inputModalities(): readonly ('text' | 'image')[] | undefined {
    if (!this.options.canReadImages?.()) return ['text']
    if (this.#imageSupported === undefined) return undefined
    return this.#imageSupported ? ['text', 'image'] : ['text']
  }

  #reasoning(id: string): LlmModelReasoningInfo | undefined {
    const level = this.#levels.get(id)
    if (!level?.options.length) return undefined
    const efforts = level.options.map(opt => ({ id: ReasoningEffortId(opt.value), name: opt.name,
      ...(opt.description ? { description: opt.description } : {}) }))
    return { efforts, ...(level.currentValue && level.options.some(opt => opt.value === level.currentValue)
      ? { defaultEffort: ReasoningEffortId(level.currentValue) } : {}) }
  }

  // Хеш исключает обход пути и коллизии составного ключа. Общий catalog.json старых версий не читаем.
  #file(): string | undefined {
    if (!this.options.cacheDir || !this.#accountId) return undefined
    const key = createHash('sha256').update(JSON.stringify([this.#accountId, this.options.acpVersion])).digest('hex')
    return join(this.options.cacheDir, 'catalogs', `${key}.json`)
  }

  #load(): Promise<void> | undefined {
    const file = this.#file()
    if (!file || this.#observed) return undefined
    const generation = this.generation
    return this.#cacheLoading ??= (async () => {
      await this.#writes
      const data = JSON.parse(await readFile(file, 'utf8'))
      if (generation !== this.generation || this.#observed || data.format !== 4 || data.accountId !== this.#accountId
        || data.acpVersion !== this.options.acpVersion || !Array.isArray(data.models)) return
      const models = new Map<string, CatalogModelEntry>()
      const levels = new Map<string, ThoughtLevelSelector>()
      for (const row of data.models) {
        if (typeof row?.id !== 'string' || typeof row.name !== 'string') return
        models.set(row.id, { id: row.id, name: row.name, ...(typeof row.description === 'string' ? { description: row.description } : {}),
          ...(Number.isSafeInteger(row.contextWindow) && row.contextWindow > 0 ? { contextWindow: row.contextWindow } : {}) })
        const level = row.thoughtLevel as ThoughtLevelSelector | undefined
        if (level && typeof level.configId === 'string' && Array.isArray(level.options) && level.options.length
          && level.options.every(opt => typeof opt?.value === 'string' && typeof opt.name === 'string')) levels.set(row.id, level)
      }
      this.#models = models
      this.#levels = levels
    })().catch(() => { /* Нет валидного кэша — ждём свежего объявления ACP. */ })
  }

  #save(): void {
    const file = this.#file()
    if (!file) return
    const data = { format: 4, accountId: this.#accountId, acpVersion: this.options.acpVersion,
      models: [...this.#models.values()].map(row => ({ ...row, thoughtLevel: this.#levels.get(row.id) })) }
    this.#writes = this.#writes.then(() => writeAtomicJson(file, data)).catch(() => { /* Кэш необязателен. */ })
  }
}
