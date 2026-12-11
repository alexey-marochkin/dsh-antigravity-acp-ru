/**
 * 官方 Antigravity ACP server 二进制定位与临时运行目录管理（v1.0 精简版）。
 *
 * 解析顺序：config.binaryPath → 环境变量 AGY_ACP_BIN → 缓存目录中已安装的对应版本 → 本机官方 `agy` CLI（agyCliPath / AGY_CLI_BIN / PATH / 默认安装目录）。
 * 不执行自动下载，找不到直接报 AGY_BINARY_MISSING。
 */
import { existsSync, readdirSync } from 'node:fs'
import { access, chmod, mkdir, readdir, rm } from 'node:fs/promises'
import { homedir as osHomedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { agyCliCandidates } from './agy-cli.js'

export const DEFAULT_ACP_SERVER_VERSION = '1.5.2'
export const CACHE_SUBPATH = ['cache', 'antigravity-acp'] as const
export const INSTALL_DIR_NAME = 'dsh-antigravity-host'
export const INSTALL_ROOT_ENV = 'AGY_ACP_HOME'

export const AGY_BINARY_ERROR = {
  INVALID_VERSION: 'AGY_INVALID_VERSION',
  ARCHIVE_LAYOUT: 'AGY_ARCHIVE_LAYOUT',
  BINARY_MISSING: 'AGY_BINARY_MISSING',
  PLATFORM_UNSUPPORTED: 'AGY_PLATFORM_UNSUPPORTED',
  LOW_INTEGRITY: 'AGY_BINARY_LOW_INTEGRITY',
} as const

export class AgyBinaryError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'AgyBinaryError'
  }
}

export type AcpPlatform = 'windows' | 'darwin' | 'linux'
export type AcpArch = 'x86_64' | 'aarch64'
export type ExecutableFlavor = 'windows' | 'posix'
export const ACP_BACKEND_MODES = ['auto', 'standalone', 'cli'] as const
export type AcpBackendMode = (typeof ACP_BACKEND_MODES)[number]
export type ResolvedAcpBackend = 'standalone' | 'cli' | 'none'

export const ACP_DISTRIBUTIONS = {
  windows: { directory: 'windows', executable: 'agy_acp_server.exe', defaultArgs: [] },
  darwin: { directory: 'macos', executable: 'agy_acp_server.par', defaultArgs: [] },
  linux: { directory: 'linux', executable: 'agy_acp_server.par', defaultArgs: ['--uid='] },
} as const

export function isAgyCliExecutable(executablePath: string): boolean {
  const base = executablePath.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
  return base === 'agy' || base === 'agy.exe' || base === 'antigravity' || base === 'antigravity.exe'
}

export function defaultAgentArgs(
  platform: NodeJS.Platform = process.platform,
  executablePath?: string,
): readonly string[] {
  if (executablePath && isAgyCliExecutable(executablePath)) return ['acp']
  return platform === 'linux' ? [...ACP_DISTRIBUTIONS.linux.defaultArgs] : []
}

/** 根据目标可执行文件类型构造启动参数：统一 `agy` CLI 自动补 `acp` 子命令且不重复、不附带旧版 `--uid=`。 */
export function resolveAgentArgs(
  executablePath: string,
  extraArgs?: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const extra = extraArgs ?? []
  if (isAgyCliExecutable(executablePath)) {
    return extra[0] === 'acp' ? [...extra] : ['acp', ...extra]
  }
  return [...defaultAgentArgs(platform), ...extra]
}

export function mapNodePlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { platform: AcpPlatform; arch: AcpArch } {
  const mappedPlatform: AcpPlatform | undefined =
    platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : undefined
  const mappedArch: AcpArch | undefined =
    arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : undefined
  if (!mappedPlatform || !mappedArch) {
    throw new AgyBinaryError(
      AGY_BINARY_ERROR.PLATFORM_UNSUPPORTED,
      `Текущая платформа/архитектура не поддерживается (platform=${platform}, arch=${arch})`,
    )
  }
  return { platform: mappedPlatform, arch: mappedArch }
}

/** 校验版本字符串，防止路径穿越。 */
export function assertValidVersion(version: string): string {
  const trimmed = version.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(trimmed) || trimmed.includes('..')) {
    throw new AgyBinaryError(AGY_BINARY_ERROR.INVALID_VERSION, `Некорректный формат acpVersion: ${version}`)
  }
  return trimmed
}

/** 数据缓存目录（模型目录缓存、会话映射等非可执行文件）。 */
export function resolveCacheDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = osHomedir(),
): string {
  const dshHome = env.DSH_HOME?.trim() || join(home, '.dsh')
  return join(dshHome, ...CACHE_SUBPATH)
}

/**
 * 可执行文件安装根目录（刻意避开 Windows 上带 Low 完整性标签的 `$DSH_HOME`）。
 */
export function resolveInstallRoot(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = osHomedir(),
): string {
  const override = env[INSTALL_ROOT_ENV]?.trim()
  if (override) return resolve(override)
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    return join(localAppData, INSTALL_DIR_NAME)
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', INSTALL_DIR_NAME)
  }
  const xdgData = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share')
  return join(xdgData, INSTALL_DIR_NAME)
}

export function versionCachePaths(installRoot: string, version: string): { versionDir: string; extractDir: string } {
  const safeVersion = assertValidVersion(version)
  const versionDir = join(installRoot, safeVersion)
  return { versionDir, extractDir: join(versionDir, `extract-${safeVersion}`) }
}

export function pickExecutablePath(entries: readonly string[], flavor: ExecutableFlavor): string {
  const candidates = entries.filter((entry) => {
    if (entry.endsWith('/')) return false
    const base = entry.split('/').at(-1) ?? ''
    if (flavor === 'windows') return /^(agy_acp_server|agy-acp-server)\.exe$/i.test(base)
    return base === 'agy_acp_server.par' || base === 'agy-acp-server' || base === 'agy_acp_server'
  })
  if (candidates.length === 0) {
    throw new AgyBinaryError(
      AGY_BINARY_ERROR.ARCHIVE_LAYOUT,
      `В каталоге не найден исполняемый файл ACP-сервера (flavor=${flavor}, записей=${entries.length})`,
    )
  }
  const depth = (entry: string): number => entry.split('/').length
  return candidates.slice().sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0))[0]!
}

export interface RuntimeDirectory {
  root: string
  tmpDir: string
}

export async function createRuntimeDirectory(baseDir = tmpdir()): Promise<RuntimeDirectory> {
  const root = join(baseDir, `agy-acp-run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const tmpDir = join(root, 'tmp')
  await mkdir(tmpDir, { recursive: true, mode: 0o700 })
  return { root, tmpDir }
}

export async function releaseRuntimeDirectory(directory: RuntimeDirectory): Promise<void> {
  await rm(directory.root, { recursive: true, force: true })
}

export interface AgentBinaryResolution {
  executablePath: string
  source: 'config' | 'env' | 'cache' | 'cli'
  version?: string
}

export interface AgentBinaryOptions {
  backend?: AcpBackendMode
  binaryPath?: string
  cliPath?: string
  version?: string
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  cacheDir?: string
  platform?: NodeJS.Platform
  arch?: string
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function findExtractedExecutable(extractDir: string, flavor: ExecutableFlavor): Promise<string | undefined> {
  if (!(await fileExists(extractDir))) return undefined
  const walk = async (dir: string, prefix: string): Promise<string[]> => {
    const items = await readdir(dir, { withFileTypes: true })
    const files: string[] = []
    for (const item of items) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name
      if (item.isDirectory()) files.push(...(await walk(join(dir, item.name), rel)))
      else files.push(rel)
    }
    return files
  }
  const entries = await walk(extractDir, '')
  try {
    return join(extractDir, pickExecutablePath(entries, flavor))
  } catch {
    return undefined
  }
}

export async function ensureAgentBinary(options: AgentBinaryOptions = {}): Promise<AgentBinaryResolution> {
  const env = options.env ?? process.env
  const home = options.home ?? osHomedir()
  const version = options.version ?? DEFAULT_ACP_SERVER_VERSION
  const platform = options.platform ?? process.platform
  const installRoot = options.cacheDir ?? resolveInstallRoot(env, platform, home)
  const backend = normalizeBackendMode(options.backend)

  if (options.binaryPath && options.binaryPath.trim().length > 0) {
    const candidate = options.binaryPath.trim()
    if (!(await fileExists(candidate))) {
      throw new AgyBinaryError(AGY_BINARY_ERROR.BINARY_MISSING, `Файл config.binaryPath не существует: ${candidate}`)
    }
    return { executablePath: resolve(candidate), source: 'config' }
  }

  const envPath = env.AGY_ACP_BIN?.trim()
  if (envPath) {
    const envIsCli = isAgyCliExecutable(envPath)
    if (acceptsEnvOverride(backend, envIsCli)) {
      if (!(await fileExists(envPath))) {
        throw new AgyBinaryError(AGY_BINARY_ERROR.BINARY_MISSING, `Файл, указанный в переменной среды AGY_ACP_BIN, не существует: ${envPath}`)
      }
      return { executablePath: resolve(envPath), source: 'env' }
    }
  }

  if (backend !== 'cli') {
    const mapped = mapNodePlatform(platform, options.arch ?? process.arch)
    const flavor: ExecutableFlavor = mapped.platform === 'windows' ? 'windows' : 'posix'
    const { extractDir } = versionCachePaths(installRoot, version)
    const cached = await findExtractedExecutable(extractDir, flavor)
    if (cached) {
      if (flavor === 'posix') await chmod(cached, 0o755).catch(() => undefined)
      return { executablePath: cached, source: 'cache', version }
    }
    if (backend === 'standalone') {
      throw new AgyBinaryError(
        AGY_BINARY_ERROR.BINARY_MISSING,
        `Отдельный ACP-сервер (agy_acp_server ${version}) не найден в кэше ${extractDir}. Установите его или переключите вариант запуска ACP на «Авто» / «Официальный CLI (agy acp)».`,
      )
    }
  }

  for (const candidate of agyCliCandidates(env, home, options.cliPath, platform)) {
    if (await fileExists(candidate)) {
      return { executablePath: resolve(candidate), source: 'cli' }
    }
  }

  if (backend === 'cli') {
    throw new AgyBinaryError(
      AGY_BINARY_ERROR.BINARY_MISSING,
      'Официальный agy CLI не найден (выбран режим «Официальный CLI (agy acp)»). Установите agy CLI или укажите путь к нему в настройках.',
    )
  }

  throw new AgyBinaryError(
    AGY_BINARY_ERROR.BINARY_MISSING,
    `Исполняемый файл ACP-сервера не найден (binaryPath не задан, AGY_ACP_BIN не установлен, версия ${version} отсутствует в кэше, а официальный agy CLI не найден в PATH или стандартных каталогах).`,
  )
}

function normalizeBackendMode(raw: AcpBackendMode | undefined): AcpBackendMode {
  return raw === 'standalone' || raw === 'cli' ? raw : 'auto'
}

function acceptsEnvOverride(backend: AcpBackendMode, envIsCli: boolean): boolean {
  return backend === 'auto' || (backend === 'cli' && envIsCli) || (backend === 'standalone' && !envIsCli)
}

/** Синхронно ищет распакованный исполняемый файл отдельного ACP-сервера в каталоге кэша. */
function findExtractedExecutableSync(extractDir: string, flavor: ExecutableFlavor): string | undefined {
  if (!existsSync(extractDir)) return undefined
  const walk = (dir: string, prefix: string): string[] => {
    const items = readdirSync(dir, { withFileTypes: true })
    const files: string[] = []
    for (const item of items) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name
      if (item.isDirectory()) files.push(...walk(join(dir, item.name), rel))
      else files.push(rel)
    }
    return files
  }
  try {
    const entries = walk(extractDir, '')
    return join(extractDir, pickExecutablePath(entries, flavor))
  } catch {
    return undefined
  }
}

/** Синхронно определяет фактически выбранный бэкенд ACP в точном соответствии с правилами ensureAgentBinary. */
export function resolveEffectiveBackendSync(options: AgentBinaryOptions = {}): ResolvedAcpBackend {
  const env = options.env ?? process.env
  const home = options.home ?? osHomedir()
  const version = options.version ?? DEFAULT_ACP_SERVER_VERSION
  const platform = options.platform ?? process.platform
  const installRoot = options.cacheDir ?? resolveInstallRoot(env, platform, home)
  const backend = normalizeBackendMode(options.backend)

  if (options.binaryPath && options.binaryPath.trim().length > 0) {
    const candidate = options.binaryPath.trim()
    return existsSync(candidate) ? (isAgyCliExecutable(candidate) ? 'cli' : 'standalone') : 'none'
  }

  const envPath = env.AGY_ACP_BIN?.trim()
  if (envPath) {
    const envIsCli = isAgyCliExecutable(envPath)
    if (acceptsEnvOverride(backend, envIsCli)) {
      return existsSync(envPath) ? (envIsCli ? 'cli' : 'standalone') : 'none'
    }
  }

  if (backend !== 'cli') {
    let mapped: { platform: AcpPlatform; arch: AcpArch }
    try {
      mapped = mapNodePlatform(platform, options.arch ?? process.arch)
    } catch {
      return 'none'
    }
    const flavor: ExecutableFlavor = mapped.platform === 'windows' ? 'windows' : 'posix'
    const { extractDir } = versionCachePaths(installRoot, version)
    if (findExtractedExecutableSync(extractDir, flavor)) return 'standalone'
    if (backend === 'standalone') return 'none'
  }

  for (const candidate of agyCliCandidates(env, home, options.cliPath, platform)) {
    if (existsSync(candidate)) return 'cli'
  }

  return 'none'
}
