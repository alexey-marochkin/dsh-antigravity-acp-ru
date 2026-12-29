/**
 * 统一的子进程最小环境变量构造（供 ACP server 与只读 agy CLI 共用）。
 *
 * - DSH subprocess 会合并 caller 传入的 env 到 scrubbed parent base 上，
 *   因此这里只白名单转发系统必需键，不透传 DSH_* 内部键；
 * - 隔离账号覆盖 HOME / ANTIGRAVITY_GEMINI_DIR / ANTIGRAVITY_APP_DATA_DIR / USERPROFILE，并清除宿主网关与认证覆盖；
 * - 系统账号（未传 homeDir）显式下发 `undefined` 墓碑，防止宿主 shell 中残留的
 *   `ANTIGRAVITY_GEMINI_DIR` / `ANTIGRAVITY_APP_DATA_DIR` / `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` / `SSH_CONNECTION` 泄漏进子进程；
 * - 出网代理合并：显式配置优先，留空继承宿主代理，始终确保 loopback 绕过。
 */
import { win32 } from 'node:path'
import { appDataDirOf, geminiDirOf } from './agy-paths.js'
import type { ProxySettings } from './proxy.js'
import { ambientProxyEnv, buildProxyEnv } from './proxy.js'

const FORWARD_SYSTEM_KEYS = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'PATH',
  'USERPROFILE',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'USER',
  'USERDOMAIN',
  'LOCALAPPDATA',
  'APPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
] as const

// agy 1.6.4：除 ParseEnvOverrides 的 AGY_LLM_GATEWAY_* 外，登录、后端选择和模型请求也会读取这些覆盖。
const HOST_AUTH_OVERRIDES = new Set([
  'AGY_ACP_ENABLE_GATEWAY_AUTH',
  'AGY_ADC_AUTH',
  'AGY_CDE_ENTERPRISE_AUTH',
  'AGY_CDE_SEAMLESS_AUTH',
  'CLOUD_CODE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_HOME',
  'GEMINI_CLI_HOME',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_OAUTH_ACCESS_TOKEN',
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
  'CLOUDSDK_CONFIG',
  'AGY_UNIFIED_LOGIN',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
])

/**
 * `agy 1.5.32+` 在 ACP `prepareTurnRequest` 中接入了 `AGY_CLI_AUTO_COMPACT_OVERRIDE`（见 docs/claims.md #68）：
 * 下发 `100%` 可让上游 `ClampCheckpointConfigForModelInfo` 按当前模型自动裁剪至 `contextWindow - maxOutputTokens`
 * （Gemini 4 系列 786,432 / Claude 5.5 系列 872,000 / Orchestrator Argon 983,040），解除默认 512K 硬切。
 */
export const DEFAULT_ACP_AUTO_COMPACT_OVERRIDE = '100%'

export function isolatedHomeEnv(homeDir: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env: Record<string, string> = {
    HOME: homeDir,
    ANTIGRAVITY_GEMINI_DIR: geminiDirOf(homeDir),
    ANTIGRAVITY_APP_DATA_DIR: appDataDirOf(homeDir),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
  }
  if (platform === 'win32') {
    env.USERPROFILE = homeDir
    env.APPDATA = win32.join(homeDir, 'AppData', 'Roaming')
    env.LOCALAPPDATA = win32.join(homeDir, 'AppData', 'Local')
    const match = /^([A-Za-z]:)(.*)$/.exec(homeDir)
    if (match) {
      env.HOMEDRIVE = match[1] as string
      env.HOMEPATH = match[2] as string
    }
  }
  return env
}

export interface SubprocessEnvOptions {
  /** 可选：追加到 PATH 前部的二进制目录（ACP server sibling 依赖）。 */
  binaryDir?: string
  /** 可选：覆盖 TEMP/TMP/TMPDIR（为受管官方 `agy` 子进程提供独立可写临时目录）。 */
  tmpDir?: string
  /** 可选：隔离账号 HOME（同时开启 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`）。 */
  homeDir?: string
  /** 可选：显式强制文件凭据存储（用于配合 `--gemini-dir` 隔离而不改 HOME）。 */
  forceFileTokenStorage?: boolean
  /** 可选：关闭官方 CLI 后台自动更新检查（全平台生效）。 */
  disableAutoUpdate?: boolean
  /** 可选：覆写 `agy acp` 1.5.32+ 的 `AGY_CLI_AUTO_COMPACT_OVERRIDE`（如 `'100%'`）。 */
  autoCompactOverride?: string | undefined
  /** 可选：显式代理配置；未传时继承 parent 中的代理环境。 */
  proxy?: ProxySettings | undefined
  /** 可选：调用方显式附加或覆写的环境变量（支持 `undefined` 墓碑）。 */
  extraEnv?: Readonly<Record<string, string | undefined>>
  parent?: Readonly<Record<string, string | undefined>>
  platform?: NodeJS.Platform
}

export function buildSubprocessEnv(options: SubprocessEnvOptions = {}): NodeJS.ProcessEnv {
  const parent = options.parent ?? process.env
  const platform = options.platform ?? process.platform
  const env: NodeJS.ProcessEnv = {}

  if (platform === 'win32') {
    // Windows 环境变量名大小写无关（例如默认键名为 Path）；统一查找并规范化到标准键名，避免对象里出现重复大小写键。
    const parentLower = new Map<string, string>()
    for (const [key, value] of Object.entries(parent)) {
      if (value === undefined || value === '') continue
      const lower = key.toLowerCase()
      if (!parentLower.has(lower)) parentLower.set(lower, value)
    }
    for (const key of FORWARD_SYSTEM_KEYS) {
      const exact = parent[key]
      const value = exact !== undefined && exact !== '' ? exact : parentLower.get(key.toLowerCase())
      if (value !== undefined && value !== '') env[key] = value
    }
  } else {
    for (const key of FORWARD_SYSTEM_KEYS) {
      const value = parent[key]
      if (value !== undefined && value !== '') env[key] = value
    }
  }

  if (options.binaryDir) {
    const pathPrefix = `${options.binaryDir}${platform === 'win32' ? ';' : ':'}`
    const parentPath = env.PATH ?? ''
    env.PATH = parentPath.startsWith(pathPrefix) ? parentPath : `${pathPrefix}${parentPath}`
  }

  if (options.tmpDir) {
    env.TEMP = options.tmpDir
    env.TMP = options.tmpDir
    env.TMPDIR = options.tmpDir
  }

  if (!env.SystemRoot && platform === 'win32') {
    env.SystemRoot = 'C:\\Windows'
  }

  // DSH 在父环境上合并 env，必须显式清除外部遥测配置；隔离账号还需防止宿主网关或认证覆盖。
  for (const key of Object.keys(parent)) {
    const name = platform === 'win32' ? key.toUpperCase() : key
    if (
      name.startsWith('ANTIGRAVITY_OTEL_') ||
      (options.homeDir && (name.startsWith('AGY_LLM_GATEWAY_') || HOST_AUTH_OVERRIDES.has(name)))
    ) {
      env[name] = undefined
    }
  }

  if (options.homeDir) {
    Object.assign(env, isolatedHomeEnv(options.homeDir, platform))
  } else {
    // 系统账号显式下发 undefined 墓碑，防止父进程 shell 中的隔离/SSH 环境变量泄漏进受管子进程。
    env.ANTIGRAVITY_GEMINI_DIR = undefined
    env.ANTIGRAVITY_APP_DATA_DIR = undefined
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = undefined
    env.SSH_CONNECTION = undefined
    env.SSH_CLIENT = undefined
    env.SSH_TTY = undefined
  }

  if (options.forceFileTokenStorage) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1'
  }

  if (options.disableAutoUpdate) {
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
  }

  const compactOverride = options.autoCompactOverride?.trim()
  if (compactOverride) {
    env.AGY_CLI_AUTO_COMPACT_OVERRIDE = compactOverride
  }

  // DSH 集成禁用 agy 原生工具（搜索统一走 DSH MCP 工具），关闭内嵌 ripgrep 解压以减少冷启动 I/O。
  env.ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP = 'true'

  const proxyEnv = (options.proxy ? buildProxyEnv(options.proxy) : undefined) ?? ambientProxyEnv(parent)
  if (proxyEnv) {
    for (const [key, value] of Object.entries(proxyEnv)) {
      if (typeof value === 'string' && value !== '') env[key] = value
    }
  }

  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      env[key] = value
    }
  }

  return env
}
