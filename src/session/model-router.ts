/**
 * ACP 1.5+ 纯模型 / 思考档位 / 模式选择器路由。
 *
 * v1.0 破坏性清理：
 * - 只认显式 `category === 'model'` 与 `category === 'thought_level'`；
 * - 不再保留 `server-default` 占位 ID 与旧 agent 的档位后缀路由兼容路径；
 * - 思考档位不在 agent 声明选项内时直接抛 `AGY_EFFORT_UNSUPPORTED`（绝不静默收敛）。
 */

import type {
  SessionConfigOption,
  SessionConfigSelect,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
} from '@agentclientprotocol/sdk'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { AGY_ROUTING_ERROR } from '../core/errors.js'
import type { AgentLink } from '../protocol/agent-link.js'

export { AGY_ROUTING_ERROR }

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

function isSelect(
  option: SessionConfigOption,
): option is SessionConfigOption & SessionConfigSelect & { type: 'select' } {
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

export function findModelSelector(
  configOptions: readonly SessionConfigOption[] | null | undefined,
): ModelSelector | undefined {
  if (!configOptions?.length) return undefined
  const picked = configOptions.filter(isSelect).find((option) => option.category === 'model')
  if (!picked) return undefined
  return {
    configId: picked.id,
    options: flattenSelectOptions(picked.options),
    ...(picked.currentValue === undefined ? {} : { currentValue: picked.currentValue }),
  }
}

export function findThoughtLevelSelector(
  configOptions: readonly SessionConfigOption[] | null | undefined,
): ThoughtLevelSelector | undefined {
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
  if (!modelSelector || modelSelector.currentValue !== model) return true
  const requestedEffort = normalizeEffort(effort)
  if (requestedEffort !== undefined) {
    const thoughtSelector = findThoughtLevelSelector(configOptions)
    if (!thoughtSelector || thoughtSelector.currentValue !== requestedEffort) return true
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
  /** 为 true 时即使本地缓存的 `currentValue` 一致，也强制重发 `session/set_config_option` 以纠正上游静默漂移。 */
  force?: boolean
  signal?: AbortSignal
  log?: { info(msg: string): void; warn(msg: string, err?: unknown): void }
  /** 每次 `session/set_config_option` 返回新 `configOptions` 时立即回调，防止模型切换成功但档位校验失败时状态漂移。 */
  onConfigOptions?: (options: readonly SessionConfigOption[]) => void
}): Promise<readonly SessionConfigOption[] | undefined> {
  let latestOptions = input.configOptions ?? undefined
  const modelSelector = findModelSelector(latestOptions)
  if (!modelSelector) {
    throw LlmError.fromFailure({
      message: 'В сессии ACP недоступен выбор модели.',
      code: AGY_ROUTING_ERROR.NO_MODEL_SELECTOR,
    })
  }

  // 1. 选模型（若当前会话值已一致且未要求强制同步则跳过无谓往返）。
  if (input.force === true || modelSelector.currentValue !== input.model) {
    const resp = await input.link.setConfigOption(
      { sessionId: input.sessionId, configId: modelSelector.configId, value: input.model },
      { signal: input.signal },
    )
    if (!Array.isArray(resp.configOptions) || resp.configOptions.length === 0) {
      throw LlmError.fromFailure({
        message: `ACP не вернул параметры для подтверждения выбора модели ${input.model}.`,
        code: AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH,
      })
    }
    latestOptions = resp.configOptions
    input.onConfigOptions?.(latestOptions)
    const confirmed = findModelSelector(latestOptions)?.currentValue
    if (confirmed !== input.model) {
      throw LlmError.fromFailure({
        message: `ACP не подтвердил выбор модели ${input.model}. Текущее значение: ${confirmed ?? 'не указано'}.`,
        code: AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH,
      })
    }
  }

  // 2. 选思考强度（仅当用户显式指定了档位）。
  const requestedEffort = normalizeEffort(input.effort)
  if (requestedEffort !== undefined) {
    const thoughtSelector = findThoughtLevelSelector(latestOptions)
    if (!thoughtSelector || thoughtSelector.options.length === 0) {
      throw LlmError.fromFailure({
        message: `ACP не объявил параметр thought_level для выбранной модели. Уровень рассуждений ${requestedEffort} не применён.`,
        code: AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED,
      })
    }
    const allowed = thoughtSelector.options.map((opt) => opt.value)
    if (!allowed.includes(requestedEffort)) {
      throw LlmError.fromFailure({
        message: `Уровень рассуждений ${requestedEffort} недоступен. Выберите один из вариантов: ${allowed.join(' / ')}.`,
        code: AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED,
      })
    }
    if (input.force === true || thoughtSelector.currentValue !== requestedEffort) {
      const resp = await input.link.setConfigOption(
        { sessionId: input.sessionId, configId: thoughtSelector.configId, value: requestedEffort },
        { signal: input.signal },
      )
      if (!Array.isArray(resp.configOptions) || resp.configOptions.length === 0) {
        throw LlmError.fromFailure({
          message: `ACP не вернул параметры для подтверждения уровня рассуждений ${requestedEffort}.`,
          code: AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED,
        })
      }
      latestOptions = resp.configOptions
      input.onConfigOptions?.(latestOptions)
      const confirmed = findThoughtLevelSelector(latestOptions)?.currentValue
      if (confirmed !== requestedEffort) {
        throw LlmError.fromFailure({
          message: `ACP не подтвердил уровень рассуждений ${requestedEffort}. Текущее значение: ${confirmed ?? 'не указано'}.`,
          code: AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED,
        })
      }
    }
  }

  return latestOptions
}

/**
 * 强制将 ACP 会话锁定在 `default` 模式：
 * 权限管理全权归 DSH，`agy` 不得工作在 `auto` / `accept-edits` 等会跳过 `session/request_permission`
 * 直接放行原生工具的模式。仅当 agent 当前模式偏离 `default` 且声明支持 `default` 时发起 `session/set_mode`。
 */
export async function enforceDefaultAgentMode(input: {
  link: AgentLink
  sessionId: string
  modes: { currentModeId?: string; availableModes?: readonly { id: string }[] } | null | undefined
  signal?: AbortSignal
  log?: { info(msg: string): void; warn(msg: string, err?: unknown): void }
}): Promise<void> {
  const current = input.modes?.currentModeId?.trim()
  if (!current || current === 'default') return
  const declared = input.modes?.availableModes?.some((entry) => entry.id === 'default') ?? false
  if (!declared) {
    input.log?.warn(
      `antigravity-acp: 会话当前处于非默认模式 ${current} 且 agent 未声明 default 模式 session=${input.sessionId}`,
    )
    return
  }
  await input.link.setMode({ sessionId: input.sessionId, modeId: 'default' }, { signal: input.signal })
  input.log?.info(
    `antigravity-acp: 已将 ACP 会话模式由 ${current} 强制锁定为 default（权限由 DSH 统一接管）session=${input.sessionId}`,
  )
}
