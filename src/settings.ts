/**
 * 插件配置唯一定义。
 *
 * - 模型列表只管理显示/隐藏（`hiddenModels`）；
 * - 思考强度属于模型元数据，由 ACP 1.5+ `thought_level` 驱动；
 * - 统一运行官方 `agy` CLI（`agyCliPath` / `AGY_CLI_BIN` / `PATH` / 默认目录）。
 */

import type { Volatile } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import {
  MODEL_QUOTA_MODES,
  type ModelQuotaMode,
  normalizeModelQuotaMode,
  QUOTA_PILL_PLACEMENTS,
  QUOTA_PILL_STYLES,
  type QuotaPillPlacement,
  type QuotaPillStyle,
} from './shared/rpc-contract.js'

export interface AntigravityHostConfig {
  acpBackend?: 'cli' | 'auto' | 'standalone'
  modelQuotaMode?: ModelQuotaMode
  /** 隐藏的模型 ID 列表（不出现在 DSH 模型选择器中；进行中的会话不受影响）。 */
  hiddenModels?: string[]
  /** 官方 agy CLI 路径；留空依次查 AGY_CLI_BIN、PATH 和默认安装目录。 */
  agyCliPath?: string
  /** 传给 `agy acp` 的额外命令行参数。 */
  extraArgs?: string[]
  /** 单个 ACP 请求默认超时（毫秒）。 */
  requestTimeoutMs?: number
  /** initialize 握手等待上限（毫秒）。 */
  handshakeTimeoutMs?: number
  /** `session/prompt` 无活动超时上限（毫秒）；收到流式更新/权限/工具回喂时自动续期，宿主执行工具期间暂停计时。 */
  promptTimeoutMs?: number
  /** 并发 MCP tools/call 聚合窗口（毫秒）。 */
  bridgeParkSettleMs?: number
  /** 出网代理地址（如 http://127.0.0.1:7890）；留空继承宿主代理，宿主未配置时直连。 */
  proxyUrl?: string
  /** 跨进程恢复 ACP 会话（`session/resume`）。 */
  resumeSessions?: boolean
  /** 用户取消后等待 agent 确认停止的上限（毫秒）；0 表示立即回收。 */
  cancelGraceMs?: number
  /** 空闲 ACP 进程保留时长（毫秒）；超时回收，下次按 `session/resume` 接回。0 表示不回收。 */
  idleRecycleMs?: number
  /** 在对话输入框旁显示 Antigravity 额度药丸；关闭后同时停止药丸的后台定时轮询。 */
  showComposerQuota?: boolean
  autoSwitchAccountOnQuota?: boolean
  quotaPillPlacement?: QuotaPillPlacement
  quotaPillStyle?: QuotaPillStyle
  /** 允许模型调用 agy 内置 Nano Banana（`generate_image`）生图（默认关闭；开启后经 PreToolUse 严格校验路径边界，需 agy >= 1.5.27）。 */
  enableNativeImageGeneration?: boolean
}

export const LIVE_SETTING_KEYS = [
  'modelQuotaMode',
  'hiddenModels',
  'agyCliPath',
  'proxyUrl',
  'resumeSessions',
  'cancelGraceMs',
  'idleRecycleMs',
  'showComposerQuota',
  'autoSwitchAccountOnQuota',
  'quotaPillPlacement',
  'quotaPillStyle',
  'enableNativeImageGeneration',
] as const

export type LiveSettingKey = (typeof LIVE_SETTING_KEYS)[number]

export type AntigravityPluginConfig = Omit<AntigravityHostConfig, LiveSettingKey> & {
  [K in LiveSettingKey]?: AntigravityHostConfig[K] | Volatile<AntigravityHostConfig[K]>
}

function readSetting<T>(value: T | Volatile<T>): T {
  if (
    value !== null &&
    typeof value === 'object' &&
    'get' in value &&
    typeof (value as Volatile<T>).get === 'function'
  ) {
    return (value as Volatile<T>).get() as T
  }
  return value as T
}

/** 把含 Volatile 的插件配置包装为每次读取都取最新值的普通只读视图。 */
export function liveHostConfig(config: AntigravityPluginConfig): AntigravityHostConfig {
  return {
    ...config,
    get modelQuotaMode() {
      return normalizeModelQuotaMode(readSetting(config.modelQuotaMode))
    },
    get hiddenModels() {
      return readSetting(config.hiddenModels)
    },
    get agyCliPath() {
      return readSetting(config.agyCliPath)
    },
    get proxyUrl() {
      return readSetting(config.proxyUrl)
    },
    get resumeSessions() {
      return readSetting(config.resumeSessions)
    },
    get cancelGraceMs() {
      return readSetting(config.cancelGraceMs)
    },
    get idleRecycleMs() {
      return readSetting(config.idleRecycleMs)
    },
    get showComposerQuota() {
      return readSetting(config.showComposerQuota)
    },
    get autoSwitchAccountOnQuota() {
      return readSetting(config.autoSwitchAccountOnQuota)
    },
    get quotaPillPlacement() {
      return readSetting(config.quotaPillPlacement)
    },
    get quotaPillStyle() {
      return readSetting(config.quotaPillStyle)
    },
    get enableNativeImageGeneration() {
      return readSetting(config.enableNativeImageGeneration)
    },
  }
}

export const Config = Schema.object({
  // В профилях 1.x уже есть acpBackend. Старый standalone нельзя молча заменить другим аккаунтом.
  acpBackend: Schema.union(['cli', 'auto', 'standalone']).default('cli').hidden(),
  modelQuotaMode: Schema.union(MODEL_QUOTA_MODES)
    .default('acp')
    .volatile()
    .description('Модели и квоты: ACP и Google Code Assist либо команды CLI. Чат в обоих режимах работает через ACP.'),
  autoSwitchAccountOnQuota: Schema.boolean()
    .default(true)
    .volatile()
    .description('Переключать изолированный аккаунт при исчерпании квоты'),
  quotaPillPlacement: Schema.union(QUOTA_PILL_PLACEMENTS)
    .default('input-right')
    .volatile()
    .description('Расположение индикатора квоты'),
  quotaPillStyle: Schema.union(QUOTA_PILL_STYLES).default('bars').volatile().description('Вид индикатора квоты'),
  hiddenModels: Schema.array(Schema.string())
    .default([])
    .volatile()
    .description('Идентификаторы моделей, скрытых в списке DSH'),
  agyCliPath: Schema.string()
    .volatile()
    .description('Путь к agy. Если не задан, используем AGY_CLI_BIN, PATH и стандартные каталоги установки'),
  extraArgs: Schema.array(Schema.string()).default([]).description('Дополнительные аргументы agy acp'),
  requestTimeoutMs: Schema.natural().default(30_000).description('Тайм-аут одного запроса ACP, мс'),
  handshakeTimeoutMs: Schema.natural()
    .min(1000)
    .default(120_000)
    .description('Время ожидания ответа на initialize, мс'),
  promptTimeoutMs: Schema.natural()
    .default(1_800_000)
    .description('Тайм-аут бездействия session/prompt, мс. Во время работы инструментов DSH отсчёт приостановлен'),
  bridgeParkSettleMs: Schema.natural().default(50).description('Интервал группировки параллельных вызовов MCP, мс'),
  proxyUrl: Schema.string()
    .volatile()
    .description('Прокси для внешних подключений. Если не задан, используем настройки DSH'),
  resumeSessions: Schema.boolean()
    .default(true)
    .volatile()
    .description('Возобновлять сеансы ACP после перезапуска через session/resume'),
  cancelGraceMs: Schema.natural()
    .max(60_000)
    .default(30_000)
    .volatile()
    .description('Ожидание подтверждения отмены, мс. 0 — не ждать'),
  idleRecycleMs: Schema.natural()
    .max(3_600_000)
    .default(900_000)
    .volatile()
    .description('Время до завершения бездействующего процесса ACP, мс. По умолчанию 15 минут, 0 — не завершать'),
  showComposerQuota: Schema.boolean()
    .default(true)
    .volatile()
    .description('Показывать квоту рядом с полем ввода. При отключении индикатор перестаёт опрашивать квоты'),
  enableNativeImageGeneration: Schema.boolean()
    .default(false)
    .volatile()
    .description(
      'Разрешить встроенную генерацию изображений agy (Nano Banana, generate_image). Требуется agy 1.5.27 или новее',
    ),
})
