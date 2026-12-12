/**
 * 插件配置唯一定义（v1.0 破坏性精简版）。
 *
 * 移除了历史兼容字段（`proxyBypass`、`modelOverrides.{name,target}`）：
 * - 模型列表只管理显示/隐藏（`hiddenModels`）；
 * - 思考强度属于模型元数据，由 ACP 1.5+ `thought_level` 驱动；
 */
import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import { ACP_BACKEND_MODES, DEFAULT_ACP_SERVER_VERSION } from './runtime/binary.js'
import type { AcpBackendMode } from './runtime/binary.js'
import { QUOTA_PILL_PLACEMENTS, QUOTA_PILL_STYLES } from './shared/rpc-contract.js'
import type { QuotaPillPlacement, QuotaPillStyle } from './shared/rpc-contract.js'

export interface AntigravityHostConfig {
  /** 隐藏的模型 ID 列表（不出现在 DSH 模型选择器中；进行中的会话不受影响）。 */
  hiddenModels?: string[]
  /** Вариант запуска ACP: auto (кэш 1.5.2, затем agy CLI), standalone (agy_acp_server) или cli (agy acp). */
  acpBackend?: AcpBackendMode
  /** 会话模式（agent 声明的 mode id，如 plan / auto / accept-edits）；留空沿用默认。 */
  agentMode?: string
  /** 官方 agy CLI 路径；留空依次查 AGY_CLI_BIN、PATH 和默认安装目录。 */
  agyCliPath?: string
  /** 官方 ACP server 或 agy CLI 可执行文件路径；优先级高于 AGY_ACP_BIN、缓存目录与本机 agy CLI 自动发现。 */
  binaryPath?: string
  /** 传给 ACP server 的额外命令行参数。 */
  extraArgs?: string[]
  /** 期望的 ACP server 版本（用于匹配缓存目录与目录缓存，不触发下载）。 */
  acpVersion?: string
  /** 单个 ACP 请求默认超时（毫秒）。 */
  requestTimeoutMs?: number
  /** initialize 握手等待上限（毫秒）。 */
  handshakeTimeoutMs?: number
  /** authenticate（浏览器 OAuth）等待上限（毫秒）。 */
  authTimeoutMs?: number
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
  /** Автоматически переключаться на аккаунт с максимальным остатком квоты при исчерпании лимита (429 / RESOURCE_EXHAUSTED). */
  autoSwitchAccountOnQuota?: boolean
  /** Расположение плашки квоты: в поле ввода (input-right) или в нижней панели статуса (composer-dock). */
  quotaPillPlacement?: QuotaPillPlacement
  /** Вид плашки квоты: пилюля с линейками и процентами (bars), компактная строка с кольцами (inline) или только процент (compact). */
  quotaPillStyle?: QuotaPillStyle
}

export const LIVE_SETTING_KEYS = [
  'hiddenModels',
  'acpBackend',
  'agentMode',
  'agyCliPath',
  'proxyUrl',
  'resumeSessions',
  'cancelGraceMs',
  'idleRecycleMs',
  'autoSwitchAccountOnQuota',
  'quotaPillPlacement',
  'quotaPillStyle',
] as const

export type LiveSettingKey = (typeof LIVE_SETTING_KEYS)[number]

export type AntigravityPluginConfig = Omit<AntigravityHostConfig, LiveSettingKey> & {
  /** Старые конфиги могут содержать этот ключ; он не влияет на получение квоты. */
  cliQuotaEnabled?: boolean
} & {
  [K in LiveSettingKey]?: AntigravityHostConfig[K] | Volatile<AntigravityHostConfig[K]>
}

function readSetting<T>(value: T | Volatile<T>): T {
  if (value !== null && typeof value === 'object' && 'get' in value && typeof (value as Volatile<T>).get === 'function') {
    return (value as Volatile<T>).get() as T
  }
  return value as T
}

/** 把含 Volatile 的插件配置包装为每次读取都取最新值的普通只读视图。 */
export function liveHostConfig(config: AntigravityPluginConfig): AntigravityHostConfig {
  const { cliQuotaEnabled: _legacyQuota, ...current } = config
  return {
    ...current,
    get hiddenModels() { return readSetting(config.hiddenModels) },
    get acpBackend() { return readSetting(config.acpBackend) },
    get agentMode() { return readSetting(config.agentMode) },
    get agyCliPath() { return readSetting(config.agyCliPath) },
    get proxyUrl() { return readSetting(config.proxyUrl) },
    get resumeSessions() { return readSetting(config.resumeSessions) },
    get cancelGraceMs() { return readSetting(config.cancelGraceMs) },
    get idleRecycleMs() { return readSetting(config.idleRecycleMs) },
    get autoSwitchAccountOnQuota() { return readSetting(config.autoSwitchAccountOnQuota) },
    get quotaPillPlacement() { return readSetting(config.quotaPillPlacement) },
    get quotaPillStyle() { return readSetting(config.quotaPillStyle) },
  }
}

export const Config = Schema.object({
  hiddenModels: Schema.array(Schema.string()).default([]).volatile().description('Список ID моделей, скрытых из селектора моделей DSH'),
  acpBackend: Schema.union(ACP_BACKEND_MODES).default('auto').volatile().description('Вариант запуска ACP: auto (отдельный сервер из кэша, иначе agy CLI), standalone (только отдельный agy_acp_server) или cli (единый agy acp)'),
  agentMode: Schema.string().volatile().description('Режим сессии (mode id, объявленный агентом, например plan); если пусто — используется режим по умолчанию, влияет только на новые и восстановленные сессии'),
  agyCliPath: Schema.string().volatile().description('Путь к официальному agy CLI; если пусто — поиск по AGY_CLI_BIN, PATH и каталогам установки по умолчанию'),
  binaryPath: Schema.string().description('Путь к официальному ACP server или agy CLI; если пусто — поиск по AGY_ACP_BIN → кэш → локальный agy CLI (agyCliPath / AGY_CLI_BIN / PATH / каталог по умолчанию)'),
  extraArgs: Schema.array(Schema.string()).default([]).description('Дополнительные аргументы командной строки для ACP server'),
  acpVersion: Schema.string().default(DEFAULT_ACP_SERVER_VERSION).description('Ожидаемая версия ACP server; используется для каталога кэша и кэша моделей'),
  requestTimeoutMs: Schema.natural().default(30_000).description('Таймаут одного запроса ACP по умолчанию (мс)'),
  handshakeTimeoutMs: Schema.natural().min(1000).default(120_000).description('Таймаут ожидания рукопожатия initialize (мс)'),
  authTimeoutMs: Schema.natural().default(300_000).description('Таймаут ожидания авторизации authenticate (мс)'),
  promptTimeoutMs: Schema.natural().default(1_800_000).description('Таймаут неактивности session/prompt (мс); продлевается при потоке данных и вызовах инструментов, приостанавливается на время выполнения инструментов хостом'),
  bridgeParkSettleMs: Schema.natural().default(50).description('Окно агрегации параллельных вызовов MCP tools/call (мс)'),
  proxyUrl: Schema.string().volatile().description('Адрес исходящего прокси (например, http://127.0.0.1:7890); если пусто — наследуется прокси хоста'),
  resumeSessions: Schema.boolean().default(true).volatile().description('Восстанавливать прежнюю сессию ACP через session/resume после перезапуска'),
  cancelGraceMs: Schema.natural().max(60_000).default(30_000).volatile().description('Таймаут ожидания подтверждения остановки агента после отмены (мс); 0 — немедленный сброс процесса'),
  idleRecycleMs: Schema.natural().max(3_600_000).default(900_000).volatile().description('Время удержания простаивающего процесса ACP (мс); по умолчанию 15 минут, 0 — не завершать'),
  autoSwitchAccountOnQuota: Schema.boolean().default(true).volatile().description('Автоматически переключаться на другой аккаунт с максимальным остатком квоты при исчерпании лимита (HTTP 429 / RESOURCE_EXHAUSTED)'),
  quotaPillPlacement: Schema.union(QUOTA_PILL_PLACEMENTS).default('input-right').volatile().description('Расположение плашки квоты: input-right (в поле ввода рядом с моделью) или composer-dock (в нижней панели статуса под полем ввода)'),
  quotaPillStyle: Schema.union(QUOTA_PILL_STYLES).default('bars').volatile().description('Вид плашки квоты: bars (пилюля с линейками и процентами), inline (строка с кольцевыми индикаторами) или compact (компактная с одним процентом)'),
  cliQuotaEnabled: Schema.boolean().hidden(),
})
