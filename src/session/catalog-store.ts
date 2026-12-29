/**
 * 全局唯一的模型目录与元数据仓库（单一 Per-Model 状态 Map 架构）。
 *
 * 职责：
 * - 只观测，不自造：模型来自 ACP `session/new` / `config_option_update` 观测（或同版本磁盘缓存）
 *   与官方只读 `agy models` 清单并集；
 * - 按模型维度隔离 `thought_level` 档位元数据（并集官方 CLI 家族档位，避免 Hydrogen/Neon 的
 *   `xhigh` 串台到 Carbon/Claude 或被其它模型冲掉）；
 * - 统一管理实测上下文窗口容量与图像输入能力；
 * - 统一应用 `hiddenModels` 过滤，对设置页提供未过滤的完整行。
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { LlmModelInfo, LlmModelReasoningInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { throwIfAborted, withAbort } from '../core/abort.js'
import { isRecord } from '../core/guards.js'
import { type CliModelEntry, effortRank, foldCliModelFamilies, TIER_LABELS } from '../shared/model-families.js'
import { canonicalHiddenModels } from '../shared/model-groups.js'
import { type ModelQuotaMode, PROVIDER_ID } from '../shared/rpc-contract.js'
import { writeAtomicJson } from '../storage/atomic-fs.js'
import type { ThoughtLevelSelector } from './model-router.js'
import { findModelSelector, findThoughtLevelSelector } from './model-router.js'

const CATALOG_CACHE_FORMAT = 3
const CATALOG_FILE = 'catalog.json'
const LEGACY_ACP_VERSION = '1.5.2'
const MAX_CATALOG_BYTES = 2 * 1024 * 1024

export interface CatalogModelEntry {
  id: string
  name: string
  description?: string
}

export interface CachedThoughtLevel {
  configId: string
  options: Array<{ value: string; name: string; description?: string }>
  currentValue?: string
}

interface CatalogCacheFile {
  format: number
  scope?: string
  models: Array<CatalogModelEntry & { contextWindow?: number }>
  modelThoughtLevels?: Record<string, CachedThoughtLevel>
  acpFamilyTiers?: Record<string, string[]>
}

interface ModelCatalogState {
  acp?: CatalogModelEntry
  acpTiers?: readonly string[]
  cli?: CliModelEntry
  contextWindow?: number
  thoughtLevel?: ThoughtLevelSelector
  cachedThoughtLevel?: ThoughtLevelSelector
  cachedAcpTiers?: readonly string[]
}

export interface SessionAvailableModel {
  readonly modelId: string
  readonly name?: string
  readonly description?: string
}

export interface SessionModelsContainer {
  readonly models?: {
    readonly availableModels?: readonly SessionAvailableModel[] | null
  } | null
  readonly availableModels?: readonly SessionAvailableModel[] | null
}

export interface CatalogStoreOptions {
  cacheDir?: string
  modelQuotaMode?: ModelQuotaMode
  readHiddenModels?: () => readonly string[] | undefined
  canReadImages?: () => boolean
  loadCliModels?: (force?: boolean, signal?: AbortSignal) => Promise<readonly CliModelEntry[]>
  onCatalogChanged?: () => void
  log?: { info?(message: string): void; warn(message: string, error?: unknown): void }
}

/** 宿主提前压缩策略，依据历史 Checkpoint 实测（docs/claims.md #46、#68），不是模型声明的容量。 */
export const AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW = 786_432
export const AGY_ACP_CLAUDE_MAX_CONTEXT_WINDOW = 872_000
export const AGY_ACP_ARGON_MAX_CONTEXT_WINDOW = 983_040

const DEFAULT_FALLBACK_CONTEXT_WINDOW = 128_000
/** 仅对有历史实测依据的目录使用本地提前压缩策略，未知模型不截断原生 size。 */
export function effectiveMaxContextWindowFor(modelId: string): number | undefined {
  if (modelId === 'gemini-pro-orchestrator-argon') return AGY_ACP_ARGON_MAX_CONTEXT_WINDOW
  if (modelId === 'claude-opus-5-5' || modelId === 'claude-sonnet-5-5') return AGY_ACP_CLAUDE_MAX_CONTEXT_WINDOW
  if (/^gemini-(?:4-(?:neon|carbon|hydrogen)|helium|pro-orchestrator(?:-neon)?)$/.test(modelId))
    return AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW
  return undefined
}

/**
 * 非权威观测时要保留的 `currentValue`：只在它仍是这个模型声明的档位时才留下。
 * 指向未声明档位的默认值会被 DSH 判为非法元数据，整条模型不可用。
 */
function keepDeclared(current: string | undefined, options: readonly { value: string }[]): string | undefined {
  if (current === undefined) return undefined
  return options.some((opt) => opt.value === current) ? current : undefined
}

/**
 * 校验并清洗磁盘缓存中的 `thoughtLevel.options` 项，确保完全满足 DSH `LlmRuntime.normalizeModelInfo` 契约
 * （非空 `value` / 非空 `name` / 可选字符串 `description`），防止损坏缓存触发 `INVALID_MODEL_REASONING`。
 */
function sanitizeCachedThoughtOptions(raw: unknown): ThoughtLevelSelector['options'] {
  if (!Array.isArray(raw)) return []
  const cleaned: Array<{ value: string; name: string; description?: string }> = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (typeof item.value !== 'string' || item.value.trim().length === 0) continue
    if (typeof item.name !== 'string' || item.name.trim().length === 0) continue
    if (item.description !== undefined && typeof item.description !== 'string') continue
    cleaned.push({
      value: item.value,
      name: item.name,
      ...(item.description === undefined ? {} : { description: item.description }),
    })
  }
  return cleaned
}

function serializeThoughtLevel(selector: ThoughtLevelSelector): CachedThoughtLevel {
  return {
    configId: selector.configId,
    options: selector.options.map((opt) => ({
      value: opt.value,
      name: opt.name,
      ...(opt.description ? { description: opt.description } : {}),
    })),
    ...(selector.currentValue ? { currentValue: selector.currentValue } : {}),
  }
}

function sameModelEntry(a: CatalogModelEntry | undefined, b: CatalogModelEntry | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.id === b.id && a.name === b.name && a.description === b.description
}

function sameTierList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isStateEmpty(state: ModelCatalogState): boolean {
  return (
    state.acp === undefined &&
    state.acpTiers === undefined &&
    state.cli === undefined &&
    state.contextWindow === undefined &&
    state.thoughtLevel === undefined &&
    state.cachedThoughtLevel === undefined &&
    state.cachedAcpTiers === undefined
  )
}

/** Не передаём в RPC вывод процесса, пути, содержимое переменных окружения и исходное исключение. */
function cliModelsError(error?: unknown): Error {
  if (isRecord(error) && error.code === 'region-unavailable') {
    return Object.assign(new Error('Список моделей недоступен в этом регионе.'), { code: 'region-unavailable' })
  }
  return Object.assign(new Error('Не удалось получить список моделей CLI.'), { code: 'cli-models-unavailable' })
}

/** Для имён файлов используются только хеши, а не идентификаторы из настроек. */
function cacheKey(scope: string): string {
  return createHash('sha256').update(scope).digest('hex')
}

/** Новый снимок не затирает другую карточку или файл предыдущей версии. */
function catalogFile(scope: string | undefined): string {
  return scope === undefined ? CATALOG_FILE : `catalog-${cacheKey(scope)}.json`
}

/** Читаем только обычные файлы без ссылок, сверяя путь с открытым дескриптором и после чтения. */
async function readCatalogFile(cacheDir: string, name: string): Promise<Record<string, unknown> | undefined> {
  const file = join(cacheDir, name)
  const dir = dirname(file)
  const safeDir = async () =>
    (await lstat(cacheDir)).isDirectory() && (dir === cacheDir || (await lstat(dir)).isDirectory())
  try {
    if (!(await safeDir())) return
    const stat = await lstat(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > MAX_CATALOG_BYTES) return
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const matches = (current: typeof stat) =>
        current.isFile() &&
        current.nlink === 1 &&
        current.dev === stat.dev &&
        current.ino === stat.ino &&
        current.size === stat.size &&
        current.ctimeMs === stat.ctimeMs
      if (!matches(await handle.stat())) return
      const bytes = Buffer.alloc(stat.size)
      if ((await handle.read(bytes)).bytesRead !== stat.size || !matches(await lstat(file))) return
      if (!(await safeDir())) return
      const data: unknown = JSON.parse(bytes.toString('utf8'))
      return isRecord(data) ? data : undefined
    } finally {
      await handle.close()
    }
  } catch {
    // Отсутствующий или повреждённый снимок не блокирует чтение каталога.
    return undefined
  }
}

/** Недействительные строки не мешают восстановлению из более раннего подходящего снимка. */
function isCatalogRow(row: unknown): row is CatalogModelEntry & { contextWindow?: number; thoughtLevel?: unknown } {
  return (
    isRecord(row) &&
    typeof row.id === 'string' &&
    row.id.trim().length > 0 &&
    typeof row.name === 'string' &&
    row.name.trim().length > 0
  )
}

/** В DevOS 1.2.13 уровни находились внутри моделей; файл standalone имеет другой ключ и не читается. */
async function readLegacyCatalog(cacheDir: string, accountId: string): Promise<Record<string, unknown> | undefined> {
  const id = `${accountId}::cli`
  const key = cacheKey(JSON.stringify([id, LEGACY_ACP_VERSION]))
  const data = await readCatalogFile(cacheDir, join('catalogs', `${key}.json`))
  if (
    data?.format !== 4 ||
    data.accountId !== id ||
    data.acpVersion !== LEGACY_ACP_VERSION ||
    !Array.isArray(data.models) ||
    !data.models.every(isCatalogRow)
  )
    return
  return {
    models: data.models,
    modelThoughtLevels: Object.fromEntries(data.models.map((row) => [row.id, row.thoughtLevel])),
  }
}

export class CatalogStore {
  /** 单一按模型 ID 索引的状态仓库，消除多 Map 漂移。 */
  #entries = new Map<string, ModelCatalogState>()
  #scope: string | undefined
  #account: { id: string; revision?: number } | undefined
  #legacyAccountId: string | undefined
  // После повторного входа прежний снимок недоступен до записи наблюдений новой ревизии.
  readonly #cacheRevisions = new Map<string, number | undefined>()
  #modelQuotaMode: ModelQuotaMode | undefined
  #imageSupported: boolean | undefined
  #hasDiskCache = false
  #cliRefreshError: Error | undefined
  #cliRefreshRequested = false
  #cacheLoading: Promise<void> | undefined
  #cliRefreshing: Promise<void> | undefined
  #cliAbort: AbortController | undefined
  #cliRefreshForced = false
  #cliAuthoritative = false
  // Счётчик меняется и при смене карточки или режима, в том числе во время чтения диска.
  #cliEpoch = 0
  /** 检测到 ACP 模型目录收缩或磁盘缓存疑似残缺时置位，促使 `listAllModels` 触发 CLI 补齐。 */
  #catalogShrinkDetected = false
  #writes: Promise<void> = Promise.resolve()
  readonly #options: CatalogStoreOptions

  constructor(options: CatalogStoreOptions = {}) {
    this.#options = options
    this.#modelQuotaMode = options.modelQuotaMode
  }

  /** Для прежних прямых потребителей загрузчик по-прежнему включает объединение с CLI. */
  get #mode(): ModelQuotaMode {
    return this.#modelQuotaMode ?? (this.#options.loadCliModels ? 'cli' : 'acp')
  }

  /** Кэш без привязки допустим только для старого API без выбора режима и карточки. */
  get #cacheDir(): string | undefined {
    if (this.#scope === 'none' || (this.#scope === undefined && this.#modelQuotaMode !== undefined)) return undefined
    return this.#options.cacheDir
  }

  /** Меняем только источник дополнения каталога. Уведомления и сетевые запросы остаются за Host. */
  setModelQuotaMode(mode: ModelQuotaMode): void {
    if (mode === this.#mode) return
    this.#modelQuotaMode = mode
    this.clearCliModels()
    if (mode === 'acp' && this.#legacyAccountId && !this.#hasAcpModels()) this.#cacheLoading = undefined
  }

  /** 账号切换、重登或网关配置变化时，不能将旧 ACP 目录、档位和上下文带入新账号。 */
  selectAccount(
    account: { id: string; revision?: number; authKind?: string; gatewayDigest?: string } | undefined,
  ): void {
    const scope = account ? JSON.stringify([account.id, account.authKind, account.gatewayDigest]) : 'none'
    if (scope === this.#scope && account?.revision === this.#account?.revision) return
    if (account && !this.#cacheRevisions.has(scope)) this.#cacheRevisions.set(scope, account.revision)
    const relogin = this.#cacheRevisions.get(scope) !== account?.revision
    this.#scope = scope
    this.#account = account ? { id: account.id, revision: account.revision } : undefined
    this.#legacyAccountId =
      account?.authKind === 'oauth' && account.gatewayDigest === undefined ? account.id : undefined
    this.clearCliModels()
    this.#entries = new Map()
    this.#imageSupported = undefined
    this.#catalogShrinkDetected = false
    this.#hasDiskCache = false
    this.#cacheLoading = undefined
    this.#cliRefreshRequested = relogin
  }

  /** 已退位的链路可以完成在途回合，但不能将旧目录重新写回。 */
  acceptsAccount(account: { id: string; revision?: number } | undefined): boolean {
    return (
      this.#scope === undefined ||
      (!!account && account.id === this.#account?.id && account.revision === this.#account.revision)
    )
  }

  get imageSupported(): boolean | undefined {
    return this.#imageSupported
  }

  get shrinkDetected(): boolean {
    return this.#catalogShrinkDetected
  }

  /** Безопасная причина последнего отказа CLI для настроек, в том числе при автоматическом чтении. */
  get cliRefreshError(): Error | undefined {
    return this.#cliRefreshError
  }

  setImageSupported(supported: boolean): void {
    if (this.#imageSupported === supported) return
    this.#imageSupported = supported
    this.#options.onCatalogChanged?.()
  }

  clearCliModels(): void {
    this.#cliEpoch += 1
    this.#cliAbort?.abort()
    this.#cliAbort = undefined
    this.#cliRefreshing = undefined
    this.#cliRefreshForced = false
    this.#cliAuthoritative = false
    this.#cliRefreshError = undefined
    this.#cliRefreshRequested = true
    for (const [id, state] of this.#entries) {
      if (state.cli !== undefined) delete state.cli
      if (isStateEmpty(state)) this.#entries.delete(id)
    }
  }

  noteContextWindow(modelId: string, size: number): void {
    if (!modelId || !Number.isSafeInteger(size) || size <= 0) return
    const state = this.#getOrCreate(modelId)
    if (state.contextWindow === size) return
    state.contextWindow = size
    this.#enqueueSave()
    this.#options.onCatalogChanged?.()
  }

  /**
   * 吸收一次 agent `session/new` / `set_config_option` / `config_option_update` 返回的 configOptions。
   *
   * - `currentValue`（思考档位）会成为模型元数据的 `defaultEffort`，**只有聊天会话有权写它**
   *   （标题 / 压缩 / 探针等 `authoritative: false` 观测只学选项表、保留已有 `currentValue`）。
   * - 同时按 `modelSelector.currentValue` 分模型记录 `state.thoughtLevel`，彻底避免
   *   Hydrogen/Neon 的 `xhigh` 串台到 Carbon/Claude 或被低档位模型覆盖。
   */
  observeConfigOptions(
    configOptions: readonly SessionConfigOption[] | null | undefined,
    options?: { readonly authoritative?: boolean; readonly modelId?: string; readonly allowShrink?: boolean },
  ): boolean {
    if (!configOptions?.length) return false
    const authoritative = options?.authoritative !== false
    let changed = false

    const modelSelector = findModelSelector(configOptions)
    if (modelSelector && modelSelector.options.length > 0) {
      const next = new Map<string, CatalogModelEntry>()
      for (const opt of modelSelector.options) {
        next.set(opt.value, {
          id: opt.value,
          name: opt.name,
          ...(opt.description ? { description: opt.description } : {}),
        })
      }

      const prevAcpIds: string[] = []
      const missingIds: string[] = []
      for (const [id, state] of this.#entries) {
        if (!state.acp) continue
        prevAcpIds.push(id)
        if (!next.has(id)) missingIds.push(id)
      }

      for (const [id, entry] of next) {
        const state = this.#getOrCreate(id)
        if (!sameModelEntry(state.acp, entry)) {
          state.acp = entry
          changed = true
        }
      }
      if (missingIds.length > 0 && options?.allowShrink !== true) {
        // 防止上游常驻 ACP 进程瞬时拉取残缺目录后覆盖整表并持久化到 `catalog.json`（Issue #15）：
        // 被动 ACP 观测发生收缩时保留既有条目，仅合并新增或更新已有条目元数据。
        this.#catalogShrinkDetected = true
        this.#options.log?.warn(
          `antigravity-acp: 观测到 ACP 模型目录收缩（${prevAcpIds.length} → ${next.size}，缺失 ${missingIds.join(', ')}），` +
            '已保留既有目录缓存并拒绝降级覆盖',
        )
      } else {
        if (missingIds.length > 0) {
          for (const id of missingIds) {
            const state = this.#entries.get(id)
            if (state) {
              delete state.acp
              if (isStateEmpty(state)) this.#entries.delete(id)
              changed = true
            }
          }
        }
        // 按 agent 声明的新顺序更新条目，保持 `listAllModels()` 展示顺序稳定。
        const nextIds = [...next.keys()]
        const orderChanged = prevAcpIds.length !== nextIds.length || prevAcpIds.some((id, idx) => id !== nextIds[idx])
        if (orderChanged) {
          this.#reorderFront(nextIds)
          changed = true
        }
      }
    }

    const activeModelId = modelSelector?.currentValue ?? options?.modelId
    const thought = findThoughtLevelSelector(configOptions)
    if (thought && activeModelId) {
      const state = this.#getOrCreate(activeModelId)
      const prevModel = state.thoughtLevel
      const modelCurrent = authoritative
        ? thought.currentValue
        : keepDeclared((prevModel ?? state.cachedThoughtLevel)?.currentValue, thought.options)
      const nextModel: ThoughtLevelSelector = {
        configId: thought.configId,
        options: thought.options,
        ...(modelCurrent === undefined ? {} : { currentValue: modelCurrent }),
      }
      if (JSON.stringify(prevModel ?? null) !== JSON.stringify(nextModel)) {
        state.thoughtLevel = nextModel
        changed = true
      }
    }

    if (changed) {
      this.#enqueueSave()
      this.#options.onCatalogChanged?.()
    }
    return changed
  }

  /**
   * 吸收 ACP `session/new` 或 `session/resume` 响应里附带的 `models.availableModels`
   *（含带 `-low/-medium/-high/-xhigh` 后缀的完整模型组合），直接折叠得到各家族精确的
   * `thought_level` 档位清单，无需额外部署或调用 `agy models` CLI 子进程。
   */
  observeAvailableModels(
    source: SessionModelsContainer | unknown,
    options?: { readonly allowShrink?: boolean },
  ): boolean {
    if (!isRecord(source)) return false
    const modelsObj = isRecord(source.models) ? source.models : undefined
    const rawList = Array.isArray(source.availableModels)
      ? source.availableModels
      : Array.isArray(modelsObj?.availableModels)
        ? modelsObj.availableModels
        : undefined
    if (!rawList || rawList.length === 0) return false

    const entries: CliModelEntry[] = []
    for (const item of rawList) {
      if (!isRecord(item)) continue
      const modelId = typeof item.modelId === 'string' ? item.modelId.trim() : ''
      if (!modelId) continue
      const name = typeof item.name === 'string' && item.name.trim().length > 0 ? item.name.trim() : modelId
      entries.push({ id: modelId, name })
    }
    if (entries.length === 0) return false

    const folded = foldCliModelFamilies(entries)
    const nextIds = new Set(folded.map((row) => row.id))
    let tiersChanged = false
    let modelsChanged = false
    for (const row of folded) {
      const state = this.#getOrCreate(row.id)
      if (row.tiers !== undefined && !sameTierList(state.acpTiers, row.tiers)) {
        state.acpTiers = row.tiers
        tiersChanged = true
      }
      if (!state.acp) {
        state.acp = { id: row.id, name: row.name }
        modelsChanged = true
      }
    }

    if (options?.allowShrink === true) {
      for (const [id, state] of this.#entries) {
        if ((state.acpTiers !== undefined || state.cachedAcpTiers !== undefined) && !nextIds.has(id)) {
          delete state.acpTiers
          delete state.cachedAcpTiers
          if (isStateEmpty(state)) this.#entries.delete(id)
          tiersChanged = true
        }
      }
    }

    if (modelsChanged || tiersChanged) {
      this.#enqueueSave()
      this.#options.onCatalogChanged?.()
      return true
    }
    return false
  }

  /** 等待所有排队的目录缓存落盘完成。 */
  async flush(): Promise<void> {
    await this.#writes
  }

  /**
   * 刷新 CLI 只读清单（用于补齐 ACP 尚未观测到的模型以及每个家族的实际思考档位）。
   *
   * 单飞 + 世代守卫：`clearCliModels()` 递增 `#cliEpoch` 并分离在途句柄，防止旧刷新脏写。
   */
  async refreshCliModels(force = false, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal, '模型目录刷新已取消')
    if (this.#mode !== 'cli' || this.#scope === 'none') return
    if (!this.#options.loadCliModels) {
      this.#cliRefreshError ??= cliModelsError()
      if (force) throw this.#cliRefreshError
      return
    }
    if (!force && (this.#hasCliModels() || this.#cliRefreshError)) return
    const epoch = this.#cliEpoch
    let inflight = this.#cliRefreshing
    // 若当前在途是非强制刷新，显式 force=true 必须等其结束后独立发起强制刷新，
    // 避免降级并入 force=false 而跳过退役模型收敛。
    if (inflight && force && !this.#cliRefreshForced) {
      await withAbort(inflight, signal, '模型目录刷新已取消')
      if (epoch !== this.#cliEpoch) return
      inflight = this.#cliRefreshing
    }
    if (!inflight) {
      this.#cliRefreshForced = force
      const cliAbort = new AbortController()
      this.#cliAbort = cliAbort
      let run!: Promise<void>
      run = (async () => {
        let changed = false
        try {
          changed = await this.#loadCliModels(force, epoch, cliAbort.signal)
        } finally {
          if (this.#cliRefreshing === run) {
            this.#cliRefreshing = undefined
            this.#cliAbort = undefined
            this.#cliRefreshForced = false
          }
        }
        if (changed && epoch === this.#cliEpoch) this.#options.onCatalogChanged?.()
      })()
      void run.catch(() => undefined)
      this.#cliRefreshing = run
      inflight = run
      if (signal) {
        try {
          await withAbort(inflight, signal, '模型目录刷新已取消')
        } catch (error) {
          if (signal.aborted && this.#cliRefreshing === run) {
            cliAbort.abort(signal.reason)
          }
          throw error
        }
        return
      }
    }
    // Фоновый вызов, присоединившийся к явному обновлению, не должен сломать чтение последнего снимка.
    await withAbort(force ? inflight : inflight.catch(() => undefined), signal, '模型目录刷新已取消')
  }

  async #loadCliModels(force: boolean, epoch: number, signal: AbortSignal): Promise<boolean> {
    const loadCliModels = this.#options.loadCliModels
    if (!loadCliModels) return false
    try {
      const rows = await withAbort(loadCliModels(force, signal), signal)
      if (epoch !== this.#cliEpoch || signal.aborted) return false
      if (rows.length === 0) throw cliModelsError()
      if (force) await this.#ensureCacheLoaded()
      if (epoch !== this.#cliEpoch || signal.aborted) return false
      const next = new Map(rows.map((row) => [row.id, row]))

      let changed = false
      for (const [id, state] of this.#entries) {
        if (!next.has(id)) {
          if (state.cli !== undefined) {
            delete state.cli
            changed = true
          }
          if (isStateEmpty(state)) this.#entries.delete(id)
        }
      }
      for (const [id, item] of next) {
        const state = this.#getOrCreate(id)
        if (!sameModelEntry(state.cli, item) || !sameTierList(state.cli?.tiers, item.tiers)) {
          state.cli = item
          changed = true
        }
      }

      this.#catalogShrinkDetected = false
      this.#cliRefreshError = undefined
      this.#cliRefreshRequested = false
      if (force) {
        if (this.#modelQuotaMode === undefined) {
          if (this.#pruneRetiredAcpEntriesAgainstCli(next)) changed = true
        } else if (!this.#cliAuthoritative) {
          // После ручной сверки скрываем отсутствующие в CLI строки, но не удаляем их из снимка ACP.
          this.#cliAuthoritative = true
          for (const state of this.#entries.values()) {
            if (state.acp && !state.cli) changed = true
          }
        }
      }
      return changed
    } catch (error) {
      if (epoch !== this.#cliEpoch || signal.aborted) return false
      // Не запускаем CLI заново для каждой строки селектора. Ручной повтор и смена источника снимают блокировку.
      const failure = cliModelsError(error)
      if (this.#modelQuotaMode === 'cli') this.#cliRefreshError = failure
      if (force) throw failure
      return false
    }
  }

  /**
   * 用户显式强制刷新（`agy models` 返回非空权威清单）时，收敛真正已下线的历史 ACP 缓存条目，
   * 避免防收缩保护把官方已退役的模型永久钉死在 `catalog.json` 中。
   */
  #pruneRetiredAcpEntriesAgainstCli(cliModels: ReadonlyMap<string, unknown>): boolean {
    let pruned = false
    for (const [id, state] of this.#entries) {
      if (cliModels.has(id)) continue
      if (
        state.acp !== undefined ||
        state.cachedAcpTiers !== undefined ||
        state.cachedThoughtLevel !== undefined ||
        state.acpTiers !== undefined ||
        state.thoughtLevel !== undefined ||
        state.contextWindow !== undefined
      ) {
        delete state.acp
        delete state.cachedAcpTiers
        delete state.cachedThoughtLevel
        delete state.acpTiers
        delete state.thoughtLevel
        delete state.contextWindow
        if (isStateEmpty(state)) this.#entries.delete(id)
        pruned = true
      }
    }
    if (pruned) this.#enqueueSave()
    return pruned
  }

  /** 给 DSH 模型选择器的列表（已过滤 `hiddenModels`）。 */
  async listVisibleModels(provider = PROVIDER_ID): Promise<LlmModelInfo[]> {
    const epoch = this.#cliEpoch
    const all = await this.listAllModels(provider)
    if (epoch !== this.#cliEpoch) return []
    const hidden = new Set(canonicalHiddenModels(this.#options.readHiddenModels?.()))
    return all.filter((model) => !hidden.has(model.id))
  }

  /** 给设置页展示的完整模型列表（不含隐藏过滤，以便重新启用）。 */
  async listAllModels(provider = PROVIDER_ID): Promise<LlmModelInfo[]> {
    const epoch = this.#cliEpoch
    await this.#ensureCacheLoaded()
    if (epoch !== this.#cliEpoch) return []
    const needsCliUnion = this.#modelQuotaMode === 'cli' || !this.#hasDiskCache || this.#cliRefreshRequested
    if (
      this.#mode === 'cli' &&
      (!this.#hasAcpModels() || this.#catalogShrinkDetected || needsCliUnion) &&
      !this.#hasCliModels()
    ) {
      await this.refreshCliModels(false)
    }
    return epoch === this.#cliEpoch ? this.#listModels(provider) : []
  }

  /** Для ответа Host после ошибки обновления возвращаем имеющийся снимок без повторного запуска CLI. */
  async listCachedModels(provider = PROVIDER_ID): Promise<LlmModelInfo[]> {
    const epoch = this.#cliEpoch
    await this.#ensureCacheLoaded()
    return epoch === this.#cliEpoch ? this.#listModels(provider) : []
  }

  /** Описания ACP имеют приоритет для моделей, присутствующих в обоих источниках. */
  #listModels(provider: string): LlmModelInfo[] {
    const merged = new Map<string, CatalogModelEntry>()
    for (const [id, state] of this.#entries) {
      if (state.acp && (!this.#cliAuthoritative || state.cli)) merged.set(id, state.acp)
    }
    for (const [id, state] of this.#entries) {
      if (state.cli && !merged.has(id)) merged.set(id, state.cli)
    }
    const modalities = this.#inputModalities()
    return [...merged.values()].map((entry) => ({
      provider,
      id: entry.id,
      name: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      ...(modalities === undefined ? {} : { inputModalities: modalities }),
    }))
  }

  async resolveModel(provider: string, modelId: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    throwIfAborted(signal, '模型信息解析已取消')
    const epoch = this.#cliEpoch
    await withAbort(this.#ensureCacheLoaded(), signal, '模型信息解析已取消')
    const observed = this.#entries.get(modelId)
    const knownFromAcp = observed?.acpTiers !== undefined || observed?.thoughtLevel !== undefined
    if (
      epoch === this.#cliEpoch &&
      this.#mode === 'cli' &&
      !knownFromAcp &&
      !this.#hasCliModels() &&
      this.#options.loadCliModels
    ) {
      await this.refreshCliModels(false, signal)
    }
    throwIfAborted(signal, '模型信息解析已取消')
    const entry = epoch === this.#cliEpoch ? this.#entries.get(modelId) : undefined
    const state = this.#cliAuthoritative && !entry?.cli ? undefined : entry
    const known: CatalogModelEntry | undefined = state?.acp ?? state?.cli
    const modalities = this.#inputModalities()
    const limit = effectiveMaxContextWindowFor(modelId)
    const contextWindow =
      limit === undefined
        ? (state?.contextWindow ?? DEFAULT_FALLBACK_CONTEXT_WINDOW)
        : Math.min(state?.contextWindow ?? limit, limit)
    const reasoning = this.#buildReasoningInfo(state)
    return {
      provider,
      id: modelId,
      name: known?.name ?? modelId,
      ...(known?.description ? { description: known.description } : {}),
      ...(modalities === undefined ? {} : { inputModalities: modalities }),
      context: { contextWindow },
      ...(reasoning ? { reasoning } : {}),
    }
  }

  #getOrCreate(modelId: string, entries = this.#entries): ModelCatalogState {
    let state = entries.get(modelId)
    if (!state) {
      state = {}
      entries.set(modelId, state)
    }
    return state
  }

  #reorderFront(orderedIds: readonly string[]): void {
    const front = new Map<string, ModelCatalogState>()
    for (const id of orderedIds) {
      const state = this.#entries.get(id)
      if (state) front.set(id, state)
    }
    const rest: Array<[string, ModelCatalogState]> = []
    for (const [id, state] of this.#entries) {
      if (!front.has(id)) rest.push([id, state])
    }
    this.#entries.clear()
    for (const [id, state] of front) this.#entries.set(id, state)
    for (const [id, state] of rest) this.#entries.set(id, state)
  }

  #hasAcpModels(entries = this.#entries): boolean {
    for (const state of entries.values()) {
      if (state.acp !== undefined) return true
    }
    return false
  }

  #hasCliModels(): boolean {
    for (const state of this.#entries.values()) {
      if (state.cli !== undefined) return true
    }
    return false
  }

  #inputModalities(): readonly ('text' | 'image')[] | undefined {
    if (!(this.#options.canReadImages?.() ?? false)) return ['text']
    if (this.#imageSupported === undefined) return undefined
    return this.#imageSupported ? ['text', 'image'] : ['text']
  }

  #buildReasoningInfo(state: ModelCatalogState | undefined): LlmModelReasoningInfo | undefined {
    if (!state) return undefined
    // 单一来源，空列表也有意义。磁盘观测不能扩大当前 ACP 或 CLI 的声明。
    const tiers = state.acpTiers ?? state.cli?.tiers
    const selector = state.thoughtLevel ?? (tiers === undefined ? state.cachedThoughtLevel : undefined)
    const options: ThoughtLevelSelector['options'] =
      selector?.options ??
      (tiers ?? state.cachedAcpTiers ?? []).map((value) => ({ value, name: TIER_LABELS[value] ?? value }))
    const optionByValue = new Map(options.map((opt) => [opt.value, opt]))
    const efforts = [...optionByValue.values()]
      .sort((a, b) => effortRank(a.value) - effortRank(b.value))
      .map((opt) => ({
        id: ReasoningEffortId(opt.value),
        name: opt.name,
        ...(opt.description ? { description: opt.description } : {}),
      }))
    if (efforts.length === 0) return undefined

    const preferred = keepDeclared(selector?.currentValue, options)
    return { efforts, ...(preferred ? { defaultEffort: ReasoningEffortId(preferred) } : {}) }
  }

  async #ensureCacheLoaded(): Promise<void> {
    const cacheDir = this.#cacheDir
    if (!cacheDir) return
    const scope = this.#scope
    const entries = this.#entries
    const revision = this.#account?.revision
    const legacyAccountId = this.#mode === 'acp' ? this.#legacyAccountId : undefined
    this.#cacheLoading ??= (async () => {
      try {
        // A → B → A: сначала завершаем уже поставленные в очередь записи обеих карточек.
        await this.#writes
        if (scope !== undefined && this.#cacheRevisions.get(scope) !== revision) return
        let parsed: Record<string, unknown> | undefined
        const files = scope === undefined ? [CATALOG_FILE] : [catalogFile(scope), CATALOG_FILE]
        for (const file of files) {
          const data = await readCatalogFile(cacheDir, file)
          if (
            data?.format === CATALOG_CACHE_FORMAT &&
            data.scope === scope &&
            Array.isArray(data.models) &&
            data.models.some(isCatalogRow)
          ) {
            parsed = data
            break
          }
        }
        if (!parsed && this.#mode === 'acp' && legacyAccountId && !this.#hasAcpModels(entries)) {
          parsed = await readLegacyCatalog(cacheDir, legacyAccountId)
          if (this.#mode !== 'acp' || this.#hasAcpModels(entries)) return
        }
        if (!parsed) return
        if (Array.isArray(parsed.models)) {
          if (entries === this.#entries && parsed.models.length > 0) this.#hasDiskCache = true
          for (const row of parsed.models) {
            if (!isCatalogRow(row)) continue
            const state = this.#getOrCreate(row.id, entries)
            if (
              typeof row.contextWindow === 'number' &&
              Number.isSafeInteger(row.contextWindow) &&
              row.contextWindow > 0
            ) {
              state.contextWindow ??= row.contextWindow
            }
            if (!state.acp) {
              state.acp = {
                id: row.id,
                name: row.name,
                ...(typeof row.description === 'string' ? { description: row.description } : {}),
              }
            }
          }
        }
        if (isRecord(parsed.modelThoughtLevels)) {
          for (const [modelId, entry] of Object.entries(parsed.modelThoughtLevels)) {
            if (!modelId || !isRecord(entry)) continue
            const existing = entries.get(modelId)
            if (existing?.thoughtLevel !== undefined) continue
            if (typeof entry.configId !== 'string' || entry.configId.length === 0) continue
            const validOptions = sanitizeCachedThoughtOptions(entry.options)
            if (validOptions.length === 0 && !(Array.isArray(entry.options) && entry.options.length === 0)) continue
            const currentValue = keepDeclared(
              typeof entry.currentValue === 'string' ? entry.currentValue : undefined,
              validOptions,
            )
            this.#getOrCreate(modelId, entries).cachedThoughtLevel = {
              configId: entry.configId,
              options: validOptions,
              ...(currentValue === undefined ? {} : { currentValue }),
            }
          }
        }
        if (isRecord(parsed.acpFamilyTiers)) {
          for (const [modelId, tiers] of Object.entries(parsed.acpFamilyTiers)) {
            if (!modelId || !Array.isArray(tiers)) continue
            const existing = entries.get(modelId)
            if (existing?.acpTiers !== undefined) continue
            const cleaned = tiers.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            this.#getOrCreate(modelId, entries).cachedAcpTiers = cleaned
          }
        }
        // 若旧版磁盘缓存曾被残缺目录污染（`models` 收缩但 `modelThoughtLevels` / `acpFamilyTiers` 仍残留缺失模型），
        // 标记收缩态，促使 `listAllModels` 自动拉一次 `agy models` 补齐，无需人工删 `catalog.json`。
        if (entries === this.#entries && this.#hasAcpModels()) {
          for (const state of entries.values()) {
            if (!state.acp && (state.cachedThoughtLevel !== undefined || state.cachedAcpTiers !== undefined)) {
              this.#catalogShrinkDetected = true
              break
            }
          }
        }
      } catch {
        // 缓存缺失或损坏静默忽略。
      }
    })()
    await this.#cacheLoading
  }

  #enqueueSave(): void {
    if (!this.#cacheDir) return
    const scope = this.#scope
    // У задания свой снимок области. Смена карточки меняет Map, но не удаляет ожидающую запись.
    const entries = this.#entries
    const revision = this.#account?.revision
    const loaded = this.#ensureCacheLoaded()
    this.#writes = this.#writes
      .then(async () => {
        await loaded
        await this.#saveCache(entries, scope, revision)
      })
      .catch(() => {
        // 缓存写失败不影响正常对话。
      })
  }

  async #saveCache(entries: Map<string, ModelCatalogState>, scope?: string, revision?: number): Promise<void> {
    if (!this.#options.cacheDir || !this.#hasAcpModels(entries)) return
    const models: CatalogCacheFile['models'] = []
    const modelThoughtLevels: Record<string, CachedThoughtLevel> = {}
    const acpFamilyTiers: Record<string, string[]> = {}
    for (const [modelId, state] of entries) {
      if (state.acp) {
        const win = state.contextWindow
        models.push(win === undefined ? state.acp : { ...state.acp, contextWindow: win })
      }
      const selector = state.thoughtLevel ?? (state.acpTiers === undefined ? state.cachedThoughtLevel : undefined)
      if (selector) modelThoughtLevels[modelId] = serializeThoughtLevel(selector)
      const tiers = state.acpTiers ?? state.cachedAcpTiers
      if (tiers !== undefined) acpFamilyTiers[modelId] = [...tiers]
    }
    const payload: CatalogCacheFile = {
      format: CATALOG_CACHE_FORMAT,
      ...(scope === undefined ? {} : { scope }),
      models,
      ...(Object.keys(modelThoughtLevels).length > 0 ? { modelThoughtLevels } : {}),
      ...(Object.keys(acpFamilyTiers).length > 0 ? { acpFamilyTiers } : {}),
    }
    await writeAtomicJson(join(this.#options.cacheDir, catalogFile(scope)), payload, 0o600)
    if (scope !== undefined) this.#cacheRevisions.set(scope, revision)
  }
}
