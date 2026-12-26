/**
 * ACP 1.5+ 纯模型 / 思考档位 / 模式选择器路由。
 *
 * v1.0 破坏性清理：
 * - 只认显式 `category === 'model'` 与 `category === 'thought_level'`；
 * - 不再保留 `server-default` 占位 ID 与旧 agent 的档位后缀路由兼容路径；
 * - 思考档位不在 agent 声明选项内时直接抛 `AGY_EFFORT_UNSUPPORTED`（绝不静默收敛）。
 */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { agyError } from '../runtime/llm-error.js'
import type {
  SessionConfigOption,
  SessionConfigSelect,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
} from '@agentclientprotocol/sdk'
import type { AgentLink } from '../protocol/agent-link.js'

export const AGY_ROUTING_ERROR = {
  NO_MODEL_SELECTOR: 'AGY_NO_MODEL_SELECTOR',
  MODEL_SELECTION_MISMATCH: 'AGY_MODEL_SELECTION_MISMATCH',
  EFFORT_UNSUPPORTED: 'AGY_EFFORT_UNSUPPORTED',
} as const

export interface ModelSelector {
  configId: string
  options: readonly SessionConfigSelectOption[]
  currentValue?: string
}

export interface ThoughtLevelSelector {
  configId: string
  options: readonly SessionConfigSelectOption[]
  currentValue?: string
}

function isSelect(option: SessionConfigOption): option is SessionConfigOption & SessionConfigSelect & { type: 'select' } {
  return option.type === 'select'
}

export function flattenSelectOptions(options: SessionConfigSelect['options']): readonly SessionConfigSelectOption[] {
  if (!Array.isArray(options) || options.length === 0) return []
  const first = options[0] as SessionConfigSelectOption | SessionConfigSelectGroup | undefined
  if (!first) return []
  if ('group' in first) {
    const flat: SessionConfigSelectOption[] = []
    for (const group of options as SessionConfigSelectGroup[]) {
      for (const option of group.options) flat.push(option)
    }
    return flat
  }
  return [...(options as SessionConfigSelectOption[])]
}

export function findModelSelector(configOptions: readonly SessionConfigOption[] | null | undefined): ModelSelector | undefined {
  if (!configOptions?.length) return undefined
  const picked = configOptions.filter(isSelect).find((option) => option.category === 'model')
  if (!picked) return undefined
  return {
    configId: picked.id,
    options: flattenSelectOptions(picked.options),
    ...(picked.currentValue === undefined ? {} : { currentValue: picked.currentValue }),
  }
}

export function findThoughtLevelSelector(configOptions: readonly SessionConfigOption[] | null | undefined): ThoughtLevelSelector | undefined {
  if (!configOptions?.length) return undefined
  const picked = configOptions.filter(isSelect).find((option) => option.category === 'thought_level')
  if (!picked) return undefined
  return {
    configId: picked.id,
    options: flattenSelectOptions(picked.options),
    ...(picked.currentValue === undefined ? {} : { currentValue: picked.currentValue }),
  }
}

export function normalizeEffort(effort?: { toString(): string }): string | undefined {
  const raw = effort === undefined ? undefined : effort.toString().trim().toLowerCase()
  return raw === undefined || raw === '' ? undefined : raw
}

/**
 * 判断当前会话的 ACP `configOptions` 是否与目标模型 / 思考档位不一致，需要调用 `session/set_config_option` 原位同步。
 */
export function selectionNeedsUpdate(
  configOptions: readonly SessionConfigOption[] | null | undefined,
  model: string,
  effort?: { toString(): string },
): boolean {
  const modelSelector = findModelSelector(configOptions)
  if (!modelSelector || !modelSelector.options.some(opt => opt.value === model) || modelSelector.currentValue !== model) return true
  const requestedEffort = normalizeEffort(effort)
  if (requestedEffort !== undefined) {
    const thoughtSelector = findThoughtLevelSelector(configOptions)
    if (!thoughtSelector || !thoughtSelector.options.some(opt => opt.value === requestedEffort) || thoughtSelector.currentValue !== requestedEffort) return true
  }
  return false
}

/**
 * 为新建、恢复或复用的 ACP 会话设置模型与思考强度（ACP 1.5+ 双通道）。
 * 返回更新后的 configOptions（供 LiveSession / CatalogStore 同步）。
 */
export async function applySessionSelection(input: {
  link: AgentLink
  sessionId: string
  configOptions: readonly SessionConfigOption[] | null | undefined
  model: string
  effort?: { toString(): string }
  signal?: AbortSignal
  log?: { info(msg: string): void; warn(msg: string, err?: unknown): void }
  /** 每次 `session/set_config_option` 返回新 `configOptions` 时立即回调，防止模型切换成功但档位校验失败时状态漂移。 */
  onConfigOptions?: (options: readonly SessionConfigOption[]) => void
}): Promise<readonly SessionConfigOption[] | undefined> {
  let latestOptions = input.configOptions ?? undefined
  const modelSelector = findModelSelector(latestOptions)
  if (!modelSelector) {
    throw agyError('Сессия ACP не объявила селектор конфигурации model — невозможно выбрать модель', AGY_ROUTING_ERROR.NO_MODEL_SELECTOR)
  }

  if (!modelSelector.options.some(opt => opt.value === input.model)) {
    throw agyError(`Модель «${input.model}» недоступна в этой сессии ACP. Выберите другую модель в этом же чате.`, AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH)
  }

  // 1. Выбор модели (пропускаем лишний запрос, если текущее значение уже совпадает).
  if (modelSelector.currentValue !== input.model) {
    const resp = await input.link.setConfigOption(
      { sessionId: input.sessionId, configId: modelSelector.configId, value: input.model },
      { signal: input.signal },
    )
    if (resp.configOptions?.length) {
      latestOptions = resp.configOptions
      input.onConfigOptions?.(latestOptions)
    }
    const confirmed = findModelSelector(latestOptions)?.currentValue
    if (confirmed !== input.model) {
      throw agyError(
        `ACP не подтвердил модель «${input.model}». Выберите другую модель в этом же чате.`,
        AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH,
      )
    }
  }

  // 2. Выбор уровня рассуждений (только если задан явно).
  const requestedEffort = normalizeEffort(input.effort)
  if (requestedEffort !== undefined) {
    const thoughtSelector = findThoughtLevelSelector(latestOptions)
    if (!thoughtSelector || thoughtSelector.options.length === 0) {
      throw agyError(
        `Текущая модель или агент ACP не объявили канал thought_level — невозможно применить уровень рассуждений ${requestedEffort}`,
        AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED,
      )
    }
    const allowed = thoughtSelector.options.map((opt) => opt.value)
    if (!allowed.includes(requestedEffort)) {
      throw agyError(
        `Агент не объявил уровень рассуждений ${requestedEffort} (доступно: ${allowed.join(' / ')}). Выберите один из доступных уровней.`,
        AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED,
      )
    }
    if (thoughtSelector.currentValue !== requestedEffort) {
      const resp = await input.link.setConfigOption(
        { sessionId: input.sessionId, configId: thoughtSelector.configId, value: requestedEffort },
        { signal: input.signal },
      )
      if (resp.configOptions?.length) {
        latestOptions = resp.configOptions
        input.onConfigOptions?.(latestOptions)
      }
      if (findThoughtLevelSelector(resp.configOptions)?.currentValue !== requestedEffort) {
        throw agyError(`ACP не подтвердил уровень рассуждений «${requestedEffort}».`, AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED)
      }
    }
  }

  return latestOptions
}

export async function applyAgentMode(input: {
  link: AgentLink
  sessionId: string
  mode: string | undefined
  modes: { availableModes?: readonly { id: string }[] } | null | undefined
  signal?: AbortSignal
  log?: { info(msg: string): void; warn(msg: string, err?: unknown): void }
}): Promise<void> {
  const mode = input.mode?.trim() ?? ''
  if (!mode) return
  const declared = input.modes?.availableModes?.some((entry) => entry.id === mode) ?? false
  if (!declared) {
    input.log?.warn(`antigravity-acp: режим сессии ${mode} не объявлен агентом, используется режим по умолчанию`)
    return
  }
  try {
    await input.link.setMode({ sessionId: input.sessionId, modeId: mode }, { signal: input.signal })
    input.log?.info(`antigravity-acp: установлен режим сессии ${mode} session=${input.sessionId}`)
  } catch (error) {
    if (error instanceof LlmError && error.code === 'AGY_ACCOUNT_AUTH_REQUIRED') throw error
    input.log?.warn(`antigravity-acp: ошибка session/set_mode (mode=${mode})`, error)
  }
}
