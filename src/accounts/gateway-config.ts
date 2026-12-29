/**
 * 官方 `agy` Enterprise LLM Gateway（`<HOME>/.gemini/config/config.json`，含 cc-switch 网关配置）
 * 的只读探测、严格校验、白名单净化、稳定摘要与隔离写入。
 *
 * 安全与隔离边界：
 * - 官方 `agy` 启动时会在普通 OAuth 账号目录自动写入插件迁移 `config/config.json`（不含 `gateway`），
 *   因此**绝不能**把 `config.json` 存在等同于已登录，必须严格校验 `gateway.enabled === true` 且 `gateway.url` 合法；
 * - 从宿主机 `~/.gemini/config/config.json` 或用户输入导入时，仅白名单复制 `gateway` 与可选 `models` 顶层键，
 *   绝不带入无关宿主机偏好或插件开关；
 * - 对外摘要（`GatewayConfigSummary`）绝不包含 `apiKey`、`headers` 值或 URL 凭据/查询串。
 */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type Stats, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isRecord } from '../core/guards.js'
import { isSafeCliHome, userConfigPathOf } from '../runtime/agy-paths.js'
import { writeAtomicJson } from '../storage/atomic-fs.js'

const MAX_CONFIG_FILE_BYTES = 256 * 1024
const CONTROL_CHAR_RE = /[\r\n\u0000-\u001f\u007f]/
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface GatewayConfigSummary {
  /** 脱敏后的展示用网关地址（不含用户名密码与查询参数）。 */
  readonly url: string
  readonly host: string
  readonly wireProtocol?: string
  readonly defaultModelId?: string
  readonly hasApiKey: boolean
  /** 对净化后 `{ gateway, models }` 做规范化排序 JSON 的 SHA-256 摘要，用于精准比对变更。 */
  readonly digest: string
}

export interface SanitizedGatewayConfig {
  readonly gateway: Record<string, unknown>
  readonly models?: Record<string, unknown>
}

export interface ParsedGatewayConfig {
  readonly config: SanitizedGatewayConfig
  readonly summary: GatewayConfigSummary
}

export interface HostGatewayConfigSnapshot extends ParsedGatewayConfig {
  readonly configPath: string
  readonly statSig: string
}

export interface ManualGatewayConfigInput {
  readonly url: string
  readonly apiKey?: string
  readonly wireProtocol?: string
  readonly defaultModelId?: string
}

function cloneSafeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 16) throw new Error('网关配置 JSON 嵌套层级过深')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('网关配置包含非法数值')
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneSafeJsonValue(item, depth + 1))
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (DANGEROUS_KEYS.has(key) || entry === undefined) continue
      out[key] = cloneSafeJsonValue(entry, depth + 1)
    }
    return out
  }
  throw new Error('网关配置包含不支持的 JSON 类型')
}

function canonicalizeForDigest(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeForDigest(item))
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      const entry = value[key]
      if (entry !== undefined) sorted[key] = canonicalizeForDigest(entry)
    }
    return sorted
  }
  return value
}

function computeConfigDigest(config: SanitizedGatewayConfig): string {
  const canonical = JSON.stringify(canonicalizeForDigest(config))
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/** 校验网关 URL 并返回原始 trimmed URL 与脱敏展示信息。 */
export function parseGatewayUrl(rawUrl: unknown): { raw: string; displayUrl: string; host: string } {
  if (typeof rawUrl !== 'string') {
    throw new Error('网关配置缺少有效的 gateway.url（需以 http:// 或 https:// 开头）')
  }
  const trimmed = rawUrl.trim()
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error('网关地址不能为空，且不能包含换行或控制字符')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('网关地址格式无效，请输入合法的 http:// 或 https:// URL')
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error('网关地址仅支持 http:// 或 https:// 协议且必须包含主机名')
  }
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname
  const displayUrl = `${parsed.protocol}//${parsed.host}${pathname}`
  return { raw: trimmed, displayUrl, host: parsed.host }
}

/**
 * 校验并白名单净化网关配置对象（仅保留 `gateway` 与可选 `models` 顶层键）。
 * - `defaultEnabled = false`（默认，用于磁盘校验/本机同步）：严格要求 `gateway.enabled === true`；
 * - `defaultEnabled = true`（用于用户手动粘贴 JSON）：允许省略 `gateway.enabled`（自动补 `true`），
 *   但显式为 `false` 时仍拒绝。
 */
export function parseAndValidateGatewayConfig(
  raw: unknown,
  options?: { defaultEnabled?: boolean },
): ParsedGatewayConfig {
  if (!isRecord(raw)) {
    throw new Error('网关配置必须是 JSON 对象')
  }
  const rawGateway = raw.gateway
  if (!isRecord(rawGateway)) {
    throw new Error('网关配置缺少 gateway 对象（需包含 gateway.enabled 与 gateway.url）')
  }
  const enabled = rawGateway.enabled
  if (enabled === false) {
    throw new Error('gateway.enabled 为 false，无法作为有效网关账号导入')
  }
  if (enabled !== true && !(options?.defaultEnabled === true && enabled === undefined)) {
    throw new Error('网关配置必须设置 gateway.enabled = true')
  }

  const parsedUrl = parseGatewayUrl(rawGateway.url)
  const gateway = cloneSafeJsonValue(rawGateway) as Record<string, unknown>
  gateway.enabled = true
  gateway.url = parsedUrl.raw

  if (gateway.apiKey !== undefined && typeof gateway.apiKey !== 'string') {
    throw new Error('gateway.apiKey 必须是字符串')
  }
  if (gateway.wireProtocol !== undefined) {
    if (typeof gateway.wireProtocol !== 'string' || !gateway.wireProtocol.trim()) {
      throw new Error('gateway.wireProtocol 必须是非空字符串')
    }
    gateway.wireProtocol = gateway.wireProtocol.trim()
  }

  let models: Record<string, unknown> | undefined
  if (raw.models !== undefined) {
    if (!isRecord(raw.models)) {
      throw new Error('models 字段必须是 JSON 对象')
    }
    models = cloneSafeJsonValue(raw.models) as Record<string, unknown>
    if (models.defaultModelId !== undefined) {
      if (typeof models.defaultModelId !== 'string' || !models.defaultModelId.trim()) {
        throw new Error('models.defaultModelId 必须是非空字符串')
      }
      models.defaultModelId = models.defaultModelId.trim()
    }
  }

  const config: SanitizedGatewayConfig = models ? { gateway, models } : { gateway }
  const wireProtocol = typeof gateway.wireProtocol === 'string' ? gateway.wireProtocol : undefined
  const defaultModelId = typeof models?.defaultModelId === 'string' ? models.defaultModelId : undefined
  const hasApiKey = typeof gateway.apiKey === 'string' && gateway.apiKey.trim().length > 0
  const digest = computeConfigDigest(config)

  return {
    config,
    summary: {
      url: parsedUrl.displayUrl,
      host: parsedUrl.host,
      ...(wireProtocol ? { wireProtocol } : {}),
      ...(defaultModelId ? { defaultModelId } : {}),
      hasApiKey,
      digest,
    },
  }
}

/** 解析用户粘贴的 `config.json` 文本（支持包含 `gateway` 根键的完整配置）。 */
export function parseGatewayConfigJsonText(rawText: string): ParsedGatewayConfig {
  const trimmed = rawText.trim()
  if (!trimmed) throw new Error('请粘贴网关 config.json 内容')
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_CONFIG_FILE_BYTES) {
    throw new Error('网关配置内容过大（上限 256 KB）')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed) as unknown
  } catch {
    throw new Error('网关配置不是合法的 JSON 格式')
  }
  return parseAndValidateGatewayConfig(parsed, { defaultEnabled: true })
}

/** 按手动表单输入构造标准 `config/config.json` 网关配置。 */
export function buildManualGatewayConfig(input: ManualGatewayConfigInput): ParsedGatewayConfig {
  const parsedUrl = parseGatewayUrl(input.url)
  const apiKey = input.apiKey?.trim()
  const wireProtocol = input.wireProtocol?.trim()
  const defaultModelId = input.defaultModelId?.trim()
  if (apiKey && CONTROL_CHAR_RE.test(apiKey)) {
    throw new Error('API Key 不能包含换行或控制字符')
  }
  if (wireProtocol && CONTROL_CHAR_RE.test(wireProtocol)) {
    throw new Error('协议类型（wireProtocol）不能包含换行或控制字符')
  }
  if (defaultModelId && CONTROL_CHAR_RE.test(defaultModelId)) {
    throw new Error('默认模型 ID 不能包含换行或控制字符')
  }
  const gateway: Record<string, unknown> = {
    enabled: true,
    url: parsedUrl.raw,
    ...(apiKey ? { apiKey } : {}),
    ...(wireProtocol ? { wireProtocol } : {}),
  }
  const raw: Record<string, unknown> = {
    gateway,
    ...(defaultModelId ? { models: { defaultModelId } } : {}),
  }
  return parseAndValidateGatewayConfig(raw)
}

/** 只从已校验的描述符限长读取。宿主允许链接，隔离账号禁止跟随配置文件链接。 */
function readGatewaySnapshot(configPath: string, isolated: boolean): HostGatewayConfigSnapshot | undefined {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (isolated ? (constants.O_NOFOLLOW ?? 0) : 0)
  const fd = openSync(configPath, flags)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_CONFIG_FILE_BYTES) return undefined
    const statSig = statSignature(stat)
    const matchesPath = () => {
      const current = isolated ? lstatSync(configPath) : statSync(configPath)
      return current.isFile() && statSignature(current) === statSig
    }
    // Windows 等不提供 O_NOFOLLOW 的平台在读取前核对链接和文件身份。
    if (isolated && !constants.O_NOFOLLOW && !matchesPath()) return undefined
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (n === 0) return undefined
      offset += n
    }
    if (statSignature(fstatSync(fd)) !== statSig || !matchesPath()) return undefined
    const parsed = parseAndValidateGatewayConfig(JSON.parse(bytes.toString('utf8')))
    return { ...parsed, configPath, statSig }
  } finally {
    closeSync(fd)
  }
}

/** 普通账号的插件迁移配置不含启用的网关，不能据此认定已登录。 */
export function readVerifiedGatewayConfig(accountDir: string): GatewayConfigSummary | undefined {
  if (!isSafeCliHome(accountDir)) return undefined
  try {
    return readGatewaySnapshot(userConfigPathOf(accountDir), true)?.summary
  } catch {
    return undefined
  }
}

/** 返回宿主机默认用户配置文件路径（`<hostHome>/.gemini/config/config.json`）。 */
export function hostUserConfigPath(hostHomeDir?: string): string {
  return userConfigPathOf(hostHomeDir ?? homedir())
}

function statSignature(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
}

/** 读取宿主机 `~/.gemini/config/config.json` 文件 stat 签名，用于自动同步零解析快路径。 */
export function readHostGatewayConfigStatSig(hostHomeDir?: string): string {
  const filePath = hostUserConfigPath(hostHomeDir)
  try {
    const stat = statSync(filePath)
    if (!stat.isFile()) return 'NOT_FILE'
    return statSignature(stat)
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' ? 'ENOENT' : 'ERR'
  }
}

/**
 * 只读探测宿主机 `~/.gemini/config/config.json` 中是否配置了有效的 Enterprise LLM Gateway
 * （如 cc-switch 写入的网关配置）。仅返回经白名单净化的 `gateway` + `models` 段及脱敏摘要。
 */
export function readHostGatewayConfig(hostHomeDir?: string): HostGatewayConfigSnapshot | undefined {
  const configPath = hostUserConfigPath(hostHomeDir)
  try {
    return readGatewaySnapshot(configPath, false)
  } catch {
    return undefined
  }
}

/** 将净化后的网关配置以 `0600` 权限原子写入隔离账号目录 `<accountDir>/.gemini/config/config.json`。 */
export async function writeIsolatedGatewayConfig(accountDir: string, config: SanitizedGatewayConfig): Promise<string> {
  const configPath = userConfigPathOf(accountDir)
  await writeAtomicJson(configPath, config, 0o600)
  return configPath
}
