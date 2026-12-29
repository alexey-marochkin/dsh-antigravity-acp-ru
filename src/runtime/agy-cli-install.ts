/**
 * 官方 Antigravity CLI（`agy`）的一键安装。
 *
 * 为什么由插件自己实现，而不是执行官方脚本
 * `curl -fsSL https://antigravity.google/cli/install.sh | bash`（Unix）或
 * `irm https://antigravity.google/cli/install.ps1 | iex`（Windows）：
 *
 * 1. **不执行远端脚本**。把网络返回直接交给 shell / PowerShell，等于让远端决定本机
 *    执行什么；插件里出现这种调用之后，任何上游跳转或镜像劫持都能直接变成代码执行。
 *    这里只复现官方脚本的**行为**：查 manifest、下载、校验、落盘。
 * 2. **校验是硬性的**。官方 manifest 带 `sha512`，脚本也是先校验再安装；这里
 *    保持同样顺序，且校验失败一律不落盘（临时文件在 `finally` 中回收）。
 * 3. **流式低内存管线**。`response.body` 边下载边计算 SHA-512，同时按包格式走
 *    `createGunzip()` + 流式 tar 解包（Unix `.tar.gz`）或直写裸可执行文件（Windows `.exe`），
 *    320+ MiB 官方包的峰值内存保持在 10 MB 以内。
 * 4. **只装到用户目录**。Unix 安装目标是 `~/.local/bin/agy`，Windows 安装目标是
 *    `%LOCALAPPDATA%\agy\bin\agy.exe`（与官方脚本默认一致），不需要管理员权限，
 *    也不碰 DSH home（后者在 Windows 上带 Low 强制完整性标签）。
 *
 * 与官方脚本的差异（刻意为之）：
 * - 不跑 `agy install` 那一步（它改 shell rc / 用户 PATH），插件通过默认候选路径自动发现二进制；
 * - `.tar.gz` 解包只取单个可执行文件，不展开整个归档；
 * - 下载限制在 {@link AGY_CLI_DOWNLOAD_HOSTS} 白名单内，且拒绝重定向。
 */

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { access, chmod, mkdir, open, rm, stat } from 'node:fs/promises'
import { homedir as osHomedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import type { Gunzip } from 'node:zlib'
import { createGunzip, gunzip as gunzipCallback } from 'node:zlib'
import type { CliInstallProgress } from '../shared/rpc-contract.js'
import { renameWithRetry } from '../storage/atomic-fs.js'

const gunzipAsync = promisify(gunzipCallback)

/** 官方 release manifest 的服务端点（与官方 install.sh 的 DOWNLOAD_BASE_URL 一致）。 */
export const AGY_CLI_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app'

/**
 * 允许下载的域名。
 *
 * manifest 服务给出真实下载地址，落在 Google 的公共存储桶上；两处都必须显式列出，
 * 否则一次被篡改的 manifest 就能把下载引到任意主机。
 */
export const AGY_CLI_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  'antigravity-cli-auto-updater-974169037036.us-central1.run.app',
  'storage.googleapis.com',
])

/** 默认 manifest 请求超时与大包流式下载无进展空闲超时（毫秒）。 */
export const AGY_CLI_INSTALL_TIMEOUT_MS = 60_000
/** 默认大包流式下载总超时上限（15 分钟，适配 320+ MiB 官方安装包在代理/慢网环境下持续传输）。 */
export const AGY_CLI_DOWNLOAD_TIMEOUT_MS = 15 * 60_000

export const AGY_CLI_INSTALL_ERROR = {
  UNSUPPORTED_PLATFORM: 'AGY_CLI_UNSUPPORTED_PLATFORM',
  MANIFEST_UNAVAILABLE: 'AGY_CLI_MANIFEST_UNAVAILABLE',
  MANIFEST_INVALID: 'AGY_CLI_MANIFEST_INVALID',
  DOWNLOAD_REJECTED: 'AGY_CLI_DOWNLOAD_REJECTED',
  DOWNLOAD_FAILED: 'AGY_CLI_DOWNLOAD_FAILED',
  CHECKSUM_MISMATCH: 'AGY_CLI_CHECKSUM_MISMATCH',
  EXTRACT_FAILED: 'AGY_CLI_EXTRACT_FAILED',
  INSTALL_FAILED: 'AGY_CLI_INSTALL_FAILED',
} as const

export class AgyCliInstallError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'AgyCliInstallError'
  }
}

export interface AgyCliManifest {
  version: string
  url: string
  sha512: string
}

export interface AgyCliTarget {
  /** manifest 里的 platform 段名，例如 `linux_amd64`、`darwin_arm64`、`linux_amd64_musl`、`windows_amd64`。 */
  platform: string
  /** 安装后的文件名（Unix 为 `agy`，Windows 为 `agy.exe`）。 */
  executable: string
}

/** Linux 下通过 `process.report.getReport()` 自动探测当前运行时是否为 musl libc。 */
function detectLinuxMusl(): boolean {
  if (process.platform !== 'linux') return false
  try {
    const report = process.report?.getReport?.() as
      | { header?: { glibcVersionRuntime?: unknown }; sharedObjects?: unknown }
      | undefined
    if (!report || typeof report !== 'object') return false
    if (
      Array.isArray(report.sharedObjects) &&
      report.sharedObjects.some((item) => typeof item === 'string' && /musl/i.test(item))
    ) {
      return true
    }
    if (report.header && typeof report.header === 'object') {
      const glibc = report.header.glibcVersionRuntime
      return typeof glibc !== 'string' || glibc.trim() === ''
    }
    return false
  } catch {
    return false
  }
}

/**
 * 按 OS / 架构 / libc 决定要下载哪个平台包。
 *
 * 规则逐条对齐官方 `install.sh` 与 `install.ps1`：
 * - Windows：`windows_amd64` / `windows_arm64`（`agy.exe`）；
 * - macOS：`darwin_amd64` / `darwin_arm64`；
 * - Linux / Android：Termux（`android` 或 `isAndroid`）用 Bionic 包，musl 系统用 `_musl` 变体，其余用 glibc 包。
 */
export function resolveAgyCliTarget(
  input: { platform?: NodeJS.Platform; arch?: string; isMusl?: boolean; isAndroid?: boolean } = {},
): AgyCliTarget {
  const platform = input.platform ?? process.platform
  const arch = input.arch ?? process.arch
  const normalizedArch = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined
  if (normalizedArch === undefined) {
    throw new AgyCliInstallError(
      AGY_CLI_INSTALL_ERROR.UNSUPPORTED_PLATFORM,
      `官方 CLI 只提供 64 位包，当前架构是 ${arch}`,
    )
  }
  if (platform === 'win32') {
    return { platform: `windows_${normalizedArch}`, executable: 'agy.exe' }
  }
  if (platform === 'darwin') {
    return { platform: `darwin_${normalizedArch}`, executable: 'agy' }
  }
  if (platform === 'android') {
    return { platform: `android_${normalizedArch}`, executable: 'agy' }
  }
  if (platform === 'linux') {
    if (input.isAndroid === true) {
      return { platform: `android_${normalizedArch}`, executable: 'agy' }
    }
    const isMusl = input.isMusl ?? detectLinuxMusl()
    return {
      platform: isMusl ? `linux_${normalizedArch}_musl` : `linux_${normalizedArch}`,
      executable: 'agy',
    }
  }
  throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.UNSUPPORTED_PLATFORM, `不支持的平台：${platform}`)
}

/**
 * 解析官方 CLI 的平台默认安装目录，与官方 `install.sh` / `install.ps1` 及 `agyCliCandidates` 保持一致：
 * - Windows：`%LOCALAPPDATA%\agy\bin`（缺省回退 `<home>\AppData\Local\agy\bin`），避开带 Low 完整性标签的 `$DSH_HOME`；
 * - macOS / Linux / Android：`<home>/.local/bin`。
 */
export function resolveDefaultAgyCliInstallDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = osHomedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    const localAppData = Object.entries(env)
      .find(([key]) => key.toLowerCase() === 'localappdata')?.[1]
      ?.trim()
    return localAppData ? win32.join(localAppData, 'agy', 'bin') : win32.join(home, 'AppData', 'Local', 'agy', 'bin')
  }
  return posix.join(home, '.local', 'bin')
}

/** 只接受 https 且主机在白名单内的地址。 */
export function assertAgyCliUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.DOWNLOAD_REJECTED, `下载地址不是合法 URL：${raw}`)
  }
  if (url.protocol !== 'https:') {
    throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.DOWNLOAD_REJECTED, `下载地址必须是 https：${raw}`)
  }
  if (!AGY_CLI_DOWNLOAD_HOSTS.has(url.hostname)) {
    throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.DOWNLOAD_REJECTED, `下载地址主机不在白名单内：${url.hostname}`)
  }
  return url
}

/** 解析 manifest；字段缺失或类型不对一律拒绝，不猜默认值。 */
export function parseAgyCliManifest(payload: unknown): AgyCliManifest {
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined
  const version = record?.version
  const url = record?.url
  const sha512 = record?.sha512
  if (typeof url !== 'string' || url === '' || typeof sha512 !== 'string' || !/^[a-f0-9]{128}$/i.test(sha512)) {
    throw new AgyCliInstallError(
      AGY_CLI_INSTALL_ERROR.MANIFEST_INVALID,
      'manifest 缺少可用的 url 或 sha512，已放弃安装',
    )
  }
  return {
    version: typeof version === 'string' && version !== '' ? version : 'unknown',
    url,
    sha512: sha512.toLowerCase(),
  }
}

/** 安装结果；`installed: false` 表示已存在、本次未改动。 */
export interface AgyCliInstallResult {
  installed: boolean
  path: string
  version: string
}

export interface AgyCliInstallOptions {
  /** 安装目录；与官方脚本一致（Unix 为 `$HOME/.local/bin`，Windows 为 `%LOCALAPPDATA%\agy\bin`）。 */
  targetDir: string
  /** manifest 抓取；注入便于测试与代理复用。 */
  fetchImpl: typeof fetch
  /** 平台事实覆盖（测试用）。 */
  target?: AgyCliTarget
  /** 可选：为 true 时即使目标二进制已存在也强制下载并原子覆盖升级。 */
  force?: boolean
  signal?: AbortSignal
  /** manifest 请求超时与大包下载空闲超时（默认 {@link AGY_CLI_INSTALL_TIMEOUT_MS} = 60_000 ms）。 */
  timeoutMs?: number
  /** 大包下载总超时上限（默认 {@link AGY_CLI_DOWNLOAD_TIMEOUT_MS} = 900_000 ms）。 */
  downloadTimeoutMs?: number
  /** 进度回调：`stage` 是给用户看的短句。 */
  onStage?: (stage: string) => void
  /** 结构化进度回调（供设置页进度条展示阶段、已下载/总字节、百分比与实时速率）。 */
  onProgress?: (progress: CliInstallProgress, stage: string) => void
  /** 已存在的二进制探测（默认读文件可执行性）。 */
  exists?: (path: string) => Promise<boolean>
  /** `.tar.gz` 解压输出字节上限（默认 {@link MAX_BINARY_UNCOMPRESSED_BYTES}，测试可覆写）。 */
  maxUncompressedBytes?: number
}

/** tar 头长度（USTAR）。 */
const TAR_BLOCK = 512
/** PAX / GNU LongName 扩展头单条目上限（1 MiB），防止恶意元数据头 OOM。 */
const MAX_TAR_META_BYTES = 1024 * 1024

interface PaxMetadata {
  path?: string
  size?: number
}

/** 从 tar 头里读一个字段，去掉 NUL 与结尾空白。 */
function tarField(header: Buffer, offset: number, length: number): string {
  const slice = header.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice
    .subarray(0, end === -1 ? slice.length : end)
    .toString('utf8')
    .trim()
}

/** 读 tar 长度字段：支持标准八进制与 GNU base-256 正整数；非法格式返回 NaN。 */
function tarSize(header: Buffer): number {
  const first = header[124] ?? 0
  if (first & 0x80) {
    if (first !== 0x80 || header[125] !== 0 || header[126] !== 0 || header[127] !== 0 || header[128] !== 0) {
      return Number.NaN
    }
    let value = 0
    for (let i = 129; i < 136; i++) {
      value = value * 256 + (header[i] ?? 0)
    }
    return Number.isSafeInteger(value) ? value : Number.NaN
  }
  const raw = tarField(header, 124, 12)
  if (raw === '') return 0
  if (!/^[0-7]+$/.test(raw)) return Number.NaN
  const parsed = Number.parseInt(raw, 8)
  return Number.isSafeInteger(parsed) ? parsed : Number.NaN
}

function parsePaxHeader(data: Buffer): PaxMetadata {
  const result: PaxMetadata = {}
  let offset = 0
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset)
    if (space === -1) {
      throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar PAX 扩展头格式非法')
    }
    const lenStr = data.subarray(offset, space).toString('ascii')
    if (!/^\d+$/.test(lenStr)) {
      throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar PAX 扩展头长度字段非法')
    }
    const recordLen = Number.parseInt(lenStr, 10)
    if (!Number.isSafeInteger(recordLen) || recordLen <= space - offset + 1 || offset + recordLen > data.length) {
      throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar PAX 扩展头长度越界')
    }
    const recordEnd = offset + recordLen
    const bodyEnd = data[recordEnd - 1] === 0x0a ? recordEnd - 1 : recordEnd
    const body = data.subarray(space + 1, bodyEnd).toString('utf8')
    const eq = body.indexOf('=')
    if (eq > 0) {
      const key = body.slice(0, eq)
      const value = body.slice(eq + 1)
      if (key === 'path' && value.length > 0) {
        result.path = value
      } else if (key === 'size' && /^\d+$/.test(value)) {
        const parsedSize = Number.parseInt(value, 10)
        if (!Number.isSafeInteger(parsedSize) || parsedSize < 0) {
          throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar PAX size 字段非法')
        }
        result.size = parsedSize
      }
    }
    offset = recordEnd
  }
  return result
}

function parseGnuLongName(data: Buffer): string {
  const nul = data.indexOf(0)
  return (nul === -1 ? data : data.subarray(0, nul)).toString('utf8')
}

function tarEntryBasename(fullPath: string): string {
  if (!fullPath || fullPath.includes('\0') || fullPath.endsWith('/')) return ''
  const parts = fullPath.split('/')
  return parts[parts.length - 1] ?? ''
}

function resolveTarEntryMeta(
  header: Buffer,
  pendingPax: PaxMetadata | undefined,
  pendingGnuLongName: string | undefined,
): { fullName: string; base: string; size: number; typeFlag: string } {
  const name = tarField(header, 0, 100)
  const prefix = tarField(header, 345, 155)
  const ustarName = prefix === '' ? name : `${prefix}/${name}`
  const typeFlag = String.fromCharCode(header[156] ?? 0)
  const rawSize = tarSize(header)
  const isMetaEntry = typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L' || typeFlag === 'K'
  const fullName = isMetaEntry ? ustarName : (pendingGnuLongName ?? pendingPax?.path ?? ustarName)
  const size = !isMetaEntry && pendingPax?.size !== undefined ? pendingPax.size : rawSize
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, `tar 条目长度非法：${fullName}`)
  }
  return { fullName, base: tarEntryBasename(fullName), size, typeFlag }
}

/**
 * 从内存中的 tar 字节里取出目标可执行文件（支持 USTAR、PAX `x` 与 GNU LongName `L`，严格边界校验）。
 */
export function extractExecutableFromTar(archive: Uint8Array, candidates: readonly string[]): Buffer {
  const buffer = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength)
  let offset = 0
  let pendingPax: PaxMetadata | undefined
  let pendingGnuLongName: string | undefined
  while (offset + TAR_BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + TAR_BLOCK)
    if (header.every((byte) => byte === 0)) break
    const { fullName, base, size, typeFlag } = resolveTarEntryMeta(header, pendingPax, pendingGnuLongName)
    const dataStart = offset + TAR_BLOCK
    if (dataStart + size > buffer.length) {
      throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, `tar 条目数据被截断：${fullName}`)
    }
    const padded = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    if (typeFlag === 'x') {
      if (size > MAX_TAR_META_BYTES) {
        throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar PAX 扩展头超过大小上限')
      }
      pendingPax = { ...pendingPax, ...parsePaxHeader(buffer.subarray(dataStart, dataStart + size)) }
    } else if (typeFlag === 'L') {
      if (size > MAX_TAR_META_BYTES) {
        throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar GNU LongName 扩展头超过大小上限')
      }
      pendingGnuLongName = parseGnuLongName(buffer.subarray(dataStart, dataStart + size))
    } else {
      pendingPax = undefined
      pendingGnuLongName = undefined
      if ((typeFlag === '0' || typeFlag === '\0') && candidates.includes(base)) {
        return buffer.subarray(dataStart, dataStart + size)
      }
    }
    offset = dataStart + padded
  }
  throw new AgyCliInstallError(
    AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED,
    `归档里没有找到可执行文件（期望 ${candidates.join(' 或 ')}）`,
  )
}

/** 增量流式 tar 提取器：边解包边将命中条目直写目标文件句柄，保持恒定低内存占用。 */
class StreamingTarExtractor {
  #state: 'header' | 'meta-pax' | 'meta-gnu-name' | 'extract' | 'skip' | 'eof' = 'header'
  readonly #headerBuf = Buffer.alloc(TAR_BLOCK)
  #headerFilled = 0
  #metaChunks: Buffer[] = []
  #metaRemaining = 0
  #entryRemaining = 0
  #skipRemaining = 0
  #pendingPax: PaxMetadata | undefined
  #pendingGnuLongName: string | undefined
  #found = false
  readonly #candidates: readonly string[]
  readonly #maxUncompressedBytes: number
  readonly #openOutput: () => Promise<void>
  readonly #writeOutput: (chunk: Buffer) => Promise<void>

  constructor(options: {
    candidates: readonly string[]
    maxUncompressedBytes: number
    openOutput: () => Promise<void>
    writeOutput: (chunk: Buffer) => Promise<void>
  }) {
    this.#candidates = options.candidates
    this.#maxUncompressedBytes = options.maxUncompressedBytes
    this.#openOutput = options.openOutput
    this.#writeOutput = options.writeOutput
  }

  get found(): boolean {
    return this.#found
  }

  async push(chunk: Buffer): Promise<void> {
    let pos = 0
    while (pos < chunk.length) {
      if (this.#state === 'eof') return
      if (this.#state === 'header') {
        const take = Math.min(TAR_BLOCK - this.#headerFilled, chunk.length - pos)
        chunk.copy(this.#headerBuf, this.#headerFilled, pos, pos + take)
        this.#headerFilled += take
        pos += take
        if (this.#headerFilled === TAR_BLOCK) {
          this.#headerFilled = 0
          await this.#processHeader(this.#headerBuf)
        }
        continue
      }
      if (this.#state === 'meta-pax' || this.#state === 'meta-gnu-name') {
        const take = Math.min(this.#metaRemaining, chunk.length - pos)
        this.#metaChunks.push(Buffer.from(chunk.subarray(pos, pos + take)))
        this.#metaRemaining -= take
        pos += take
        if (this.#metaRemaining === 0) {
          const metaBuf = Buffer.concat(this.#metaChunks)
          this.#metaChunks = []
          if (this.#state === 'meta-pax') {
            this.#pendingPax = { ...this.#pendingPax, ...parsePaxHeader(metaBuf) }
          } else {
            this.#pendingGnuLongName = parseGnuLongName(metaBuf)
          }
          this.#state = this.#skipRemaining > 0 ? 'skip' : 'header'
        }
        continue
      }
      if (this.#state === 'extract') {
        const take = Math.min(this.#entryRemaining, chunk.length - pos)
        if (take > 0) {
          await this.#writeOutput(chunk.subarray(pos, pos + take))
          this.#entryRemaining -= take
          pos += take
        }
        if (this.#entryRemaining === 0) {
          this.#found = true
          this.#state = this.#skipRemaining > 0 ? 'skip' : 'header'
        }
        continue
      }
      if (this.#state === 'skip') {
        const take = Math.min(this.#skipRemaining, chunk.length - pos)
        this.#skipRemaining -= take
        pos += take
        if (this.#skipRemaining === 0) {
          this.#state = 'header'
        }
      }
    }
  }

  finish(): void {
    if (this.#state === 'extract' || this.#state === 'meta-pax' || this.#state === 'meta-gnu-name') {
      throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar 归档条目数据被截断')
    }
    if (this.#state === 'header' && this.#headerFilled > 0) {
      for (let i = 0; i < this.#headerFilled; i++) {
        if (this.#headerBuf[i] !== 0) {
          throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar 归档头不完整')
        }
      }
    }
    if (this.#state === 'skip' && this.#skipRemaining >= TAR_BLOCK) {
      throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar 归档条目数据被截断')
    }
  }

  async #processHeader(header: Buffer): Promise<void> {
    if (header.every((byte) => byte === 0)) {
      this.#state = 'eof'
      return
    }
    const { fullName, base, size, typeFlag } = resolveTarEntryMeta(header, this.#pendingPax, this.#pendingGnuLongName)
    if (size > this.#maxUncompressedBytes) {
      throw new AgyCliInstallError(
        AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED,
        `tar 条目体积超过安全上限（${size} 字节）：${fullName}`,
      )
    }
    const padding = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK

    if (typeFlag === 'x') {
      if (size > MAX_TAR_META_BYTES) {
        throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar PAX 扩展头超过大小上限')
      }
      if (size === 0) return
      this.#metaChunks = []
      this.#metaRemaining = size
      this.#skipRemaining = padding
      this.#state = 'meta-pax'
      return
    }
    if (typeFlag === 'L') {
      if (size > MAX_TAR_META_BYTES) {
        throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED, 'tar GNU LongName 扩展头超过大小上限')
      }
      if (size === 0) {
        this.#pendingGnuLongName = ''
        return
      }
      this.#metaChunks = []
      this.#metaRemaining = size
      this.#skipRemaining = padding
      this.#state = 'meta-gnu-name'
      return
    }

    this.#pendingPax = undefined
    this.#pendingGnuLongName = undefined

    if (!this.#found && (typeFlag === '0' || typeFlag === '\0') && this.#candidates.includes(base)) {
      await this.#openOutput()
      if (size === 0) {
        this.#found = true
        this.#state = 'header'
        return
      }
      this.#entryRemaining = size
      this.#skipRemaining = padding
      this.#state = 'extract'
      return
    }

    const totalSkip = size + padding
    if (totalSkip > 0) {
      this.#skipRemaining = totalSkip
      this.#state = 'skip'
    }
  }
}

function combineNetworkSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
}

interface DownloadWatchdog {
  readonly signal: AbortSignal
  touch(): void
  dispose(): void
}

/**
 * 为大体积二进制下载提供「空闲超时 + 总时长上限」双看门狗：
 * - 响应头迟迟不返回或流式传输中途停顿超过 `idleTimeoutMs` 时立刻中止；
 * - 只要字节持续流入就会重置空闲计时，避免 320+ MiB 安装包在代理/慢网下被 60s 硬超时误杀；
 * - 仍受 `totalTimeoutMs` 总上限与外部 `callerSignal` 双重约束。
 */
function createDownloadWatchdog(
  callerSignal: AbortSignal | undefined,
  idleTimeoutMs: number,
  totalTimeoutMs: number,
): DownloadWatchdog {
  const controller = new AbortController()
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let totalTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const abortWith = (message: string): void => {
    if (disposed || controller.signal.aborted) return
    controller.abort(new DOMException(message, 'TimeoutError'))
  }

  const armIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer)
    if (disposed || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return
    idleTimer = setTimeout(() => abortWith(`下载空闲超时（>${idleTimeoutMs}ms 无新数据）`), idleTimeoutMs)
    idleTimer.unref?.()
  }

  if (Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0) {
    totalTimer = setTimeout(() => abortWith(`下载总耗时超过上限（>${totalTimeoutMs}ms）`), totalTimeoutMs)
    totalTimer.unref?.()
  }
  armIdle()

  const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal
  return {
    signal,
    touch() {
      armIdle()
    },
    dispose() {
      disposed = true
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer)
        idleTimer = undefined
      }
      if (totalTimer !== undefined) {
        clearTimeout(totalTimer)
        totalTimer = undefined
      }
    },
  }
}

/** 抓 manifest；HTTP 非 2xx、JSON 非法都归一成可读错误。 */
async function fetchManifest(options: AgyCliInstallOptions, target: AgyCliTarget): Promise<AgyCliManifest> {
  const url = assertAgyCliUrl(`${AGY_CLI_MANIFEST_BASE}/manifests/${target.platform}.json`)
  const signal = combineNetworkSignal(options.signal, options.timeoutMs ?? AGY_CLI_INSTALL_TIMEOUT_MS)
  let response: Response
  try {
    response = await options.fetchImpl(url, { signal, redirect: 'error' } as RequestInit)
  } catch (error) {
    throw new AgyCliInstallError(
      AGY_CLI_INSTALL_ERROR.MANIFEST_UNAVAILABLE,
      `无法连接官方安装服务（${target.platform}）：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (!response.ok) {
    throw new AgyCliInstallError(
      AGY_CLI_INSTALL_ERROR.MANIFEST_UNAVAILABLE,
      `官方安装服务返回 HTTP ${response.status}（${target.platform}）`,
    )
  }
  const payload = await response.json().catch(() => undefined)
  return parseAgyCliManifest(payload)
}

/** 下载字节上限（1 GiB）；超过上限立即取消流。 */
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024

/**
 * `.tar.gz` 解压后的最大输出字节数。
 *
 * 官方 `agy` 二进制现约 320+ MiB，下限不低于 512 MiB 且对齐下载上限（1 GiB），
 * 既避免误杀真实官方二进制，又阻断数 GB 以上的 gzip 解压炸弹。
 */
export const MAX_BINARY_UNCOMPRESSED_BYTES = Math.max(512 * 1024 * 1024, MAX_DOWNLOAD_BYTES)

/** 解压 `.tar.gz` 归档并强制限制解压输出上限，阻断 gzip 炸弹。 */
export async function gunzipArchive(
  compressed: Uint8Array,
  maxOutputLength: number = MAX_BINARY_UNCOMPRESSED_BYTES,
): Promise<Buffer> {
  try {
    return await gunzipAsync(compressed, { maxOutputLength })
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'ERR_BUFFER_TOO_LARGE' || error instanceof RangeError) {
      throw new AgyCliInstallError(
        AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED,
        `安装包解压后体积超过安全上限（>${maxOutputLength} 字节），已中止`,
        { cause: error },
      )
    }
    throw new AgyCliInstallError(
      AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED,
      `安装包解压失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

function waitForDrainOrEnd(stream: Gunzip): Promise<void> {
  if (stream.destroyed || stream.writableEnded || stream.errored) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const onDone = (): void => {
      stream.off('drain', onDone)
      stream.off('error', onDone)
      stream.off('close', onDone)
      stream.off('finish', onDone)
      resolve()
    }
    stream.once('drain', onDone)
    stream.once('error', onDone)
    stream.once('close', onDone)
    stream.once('finish', onDone)
  })
}

async function writeBufferFully(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset)
    if (bytesWritten <= 0) {
      throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.INSTALL_FAILED, '写入临时文件时未推进字节数')
    }
    offset += bytesWritten
  }
}

const DOWNLOAD_PROGRESS_THROTTLE_MS = 500

function formatDownloadMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function createDownloadProgressReporter(
  version: string,
  totalBytes: number | undefined,
  emitProgress: (progress: CliInstallProgress, stage: string) => void,
  hasListeners: boolean,
): {
  reportChunk(chunkBytes: number): void
  getDownloadedBytes(): number
} {
  let downloaded = 0
  if (!hasListeners) {
    return {
      reportChunk(chunkBytes: number) {
        downloaded += chunkBytes
      },
      getDownloadedBytes: () => downloaded,
    }
  }
  const startedAt = Date.now()
  let lastReportedAt = 0
  return {
    reportChunk(chunkBytes: number) {
      downloaded += chunkBytes
      const now = Date.now()
      const isComplete = totalBytes !== undefined && downloaded >= totalBytes
      if (!isComplete && lastReportedAt !== 0 && now - lastReportedAt < DOWNLOAD_PROGRESS_THROTTLE_MS) return
      lastReportedAt = now
      const elapsedMs = now - startedAt
      const bytesPerSecond = elapsedMs >= 200 ? Math.round((downloaded * 1000) / elapsedMs) : undefined
      if (totalBytes !== undefined && totalBytes > 0) {
        const percent = Math.min(100, Math.round((downloaded / totalBytes) * 100))
        emitProgress(
          {
            phase: 'downloading',
            version,
            downloadedBytes: downloaded,
            totalBytes,
            percent,
            ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
          },
          `下载 ${version}… ${formatDownloadMb(downloaded)} / ${formatDownloadMb(totalBytes)} (${percent}%)`,
        )
      } else {
        emitProgress(
          {
            phase: 'downloading',
            version,
            downloadedBytes: downloaded,
            ...(bytesPerSecond !== undefined ? { bytesPerSecond } : {}),
          },
          `下载 ${version}… ${formatDownloadMb(downloaded)}`,
        )
      }
    },
    getDownloadedBytes: () => downloaded,
  }
}

async function* readResponseChunks(
  response: Response,
  maxBytes: number,
  options?: { signal?: AbortSignal; onChunk?: () => void },
): AsyncGenerator<Buffer> {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const signal = options?.signal
    const onAbort = (): void => {
      void reader.cancel(signal?.reason).catch(() => undefined)
    }
    if (signal) {
      if (signal.aborted) {
        await reader.cancel(signal.reason).catch(() => undefined)
        reader.releaseLock()
        throw new AgyCliInstallError(
          AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED,
          `下载流读取失败：${signal.reason instanceof Error ? signal.reason.message : '已取消'}`,
          { cause: signal.reason },
        )
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (signal?.aborted) {
          throw new AgyCliInstallError(
            AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED,
            `下载流读取失败：${signal.reason instanceof Error ? signal.reason.message : '已取消'}`,
            { cause: signal.reason },
          )
        }
        if (done) break
        if (!value || value.byteLength === 0) continue
        options?.onChunk?.()
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED, `安装包过大（>${maxBytes} 字节）`)
        }
        yield Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined)
      if (error instanceof AgyCliInstallError) throw error
      throw new AgyCliInstallError(
        AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED,
        `下载流读取失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    } finally {
      signal?.removeEventListener('abort', onAbort)
      reader.releaseLock()
    }
    return
  }

  let bytes: Buffer
  try {
    bytes = Buffer.from(await response.arrayBuffer())
  } catch (error) {
    throw new AgyCliInstallError(
      AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED,
      `下载流读取失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (bytes.byteLength > maxBytes) {
    throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED, `安装包过大（${bytes.byteLength} 字节）`)
  }
  if (bytes.byteLength > 0) yield bytes
}

/**
 * 安装官方 CLI 到 `targetDir`，返回最终路径。
 *
 * 流程与官方脚本一致：manifest → 流式下载（同步计算 SHA-512 + 解压/解包直写临时文件）→
 * 校验 SHA-512 → `chmod 0o755` → 原子 `rename` 替换目标文件。
 * 校验失败或任何中途异常都会关闭并清理临时文件，绝不污染目标路径。
 */
export async function installAgyCli(options: AgyCliInstallOptions): Promise<AgyCliInstallResult> {
  const target = options.target ?? resolveAgyCliTarget()
  const isWindowsHost = process.platform === 'win32'
  const isWindowsTarget = target.platform.startsWith('windows_')
  const destination = join(options.targetDir, target.executable)
  const exists =
    options.exists ??
    (async (path: string) => {
      try {
        const info = await stat(path)
        if (!info.isFile()) return false
        if (!isWindowsHost && !isWindowsTarget) {
          await access(path, constants.X_OK)
          if ((info.mode & 0o111) === 0) return false
        }
        return true
      } catch {
        return false
      }
    })
  if (!options.force && (await exists(destination))) {
    return { installed: false, path: destination, version: 'unknown' }
  }

  const emitProgress = (progress: CliInstallProgress, stage: string): void => {
    options.onStage?.(stage)
    options.onProgress?.(progress, stage)
  }

  emitProgress({ phase: 'manifest' }, '读取官方发布信息…')
  const manifest = await fetchManifest(options, target)

  emitProgress({ phase: 'downloading', version: manifest.version, downloadedBytes: 0 }, `下载 ${manifest.version}…`)
  const downloadUrl = assertAgyCliUrl(manifest.url)
  const idleTimeoutMs = options.timeoutMs ?? AGY_CLI_INSTALL_TIMEOUT_MS
  const totalTimeoutMs = options.downloadTimeoutMs ?? Math.max(AGY_CLI_DOWNLOAD_TIMEOUT_MS, idleTimeoutMs)
  const watchdog = createDownloadWatchdog(options.signal, idleTimeoutMs, totalTimeoutMs)
  let response: Response
  try {
    response = await options.fetchImpl(downloadUrl, { signal: watchdog.signal, redirect: 'error' } as RequestInit)
  } catch (error) {
    watchdog.dispose()
    throw new AgyCliInstallError(
      AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED,
      `下载失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (!response.ok) {
    watchdog.dispose()
    throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED, `下载失败：HTTP ${response.status}`)
  }
  watchdog.touch()
  const declared = Number.parseInt(response.headers.get('content-length') ?? '', 10)
  if (Number.isSafeInteger(declared) && declared > MAX_DOWNLOAD_BYTES) {
    watchdog.dispose()
    await response.body?.cancel().catch(() => undefined)
    throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.DOWNLOAD_FAILED, `安装包过大（${declared} 字节）`)
  }
  const totalBytes = Number.isSafeInteger(declared) && declared > 0 ? declared : undefined
  if (totalBytes !== undefined) {
    emitProgress(
      { phase: 'downloading', version: manifest.version, downloadedBytes: 0, totalBytes, percent: 0 },
      `下载 ${manifest.version}… 0.0 MB / ${formatDownloadMb(totalBytes)} (0%)`,
    )
  }
  const progressReporter = createDownloadProgressReporter(
    manifest.version,
    totalBytes,
    emitProgress,
    options.onStage !== undefined || options.onProgress !== undefined,
  )

  const isTarGz = /\.tar\.gz(\?|$)/i.test(manifest.url)
  if (/\.zip(\?|$)/i.test(manifest.url)) {
    watchdog.dispose()
    await response.body?.cancel().catch(() => undefined)
    throw new AgyCliInstallError(
      AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED,
      `不支持的官方安装包归档格式（.zip）：${manifest.url}`,
    )
  }
  const archiveCandidates = isWindowsTarget ? ['agy.exe', 'antigravity.exe'] : ['agy', 'antigravity']
  const maxUncompressedBytes = options.maxUncompressedBytes ?? MAX_BINARY_UNCOMPRESSED_BYTES
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`
  let handle: FileHandle | undefined
  let ownsTemp = false

  const openTempFile = async (): Promise<FileHandle> => {
    if (handle) return handle
    try {
      await mkdir(options.targetDir, { recursive: true })
      handle = await open(temporary, 'wx', 0o755)
      ownsTemp = true
      return handle
    } catch (error) {
      throw new AgyCliInstallError(
        AGY_CLI_INSTALL_ERROR.INSTALL_FAILED,
        `创建临时文件失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  const closeTempHandle = async (): Promise<void> => {
    if (!handle) return
    const current = handle
    handle = undefined
    await current.close().catch(() => undefined)
  }

  try {
    const hash = createHash('sha512')

    if (isTarGz) {
      const gunzip = createGunzip()
      let uncompressedBytes = 0
      let limitError: AgyCliInstallError | undefined
      let extractError: unknown
      const extractor = new StreamingTarExtractor({
        candidates: archiveCandidates,
        maxUncompressedBytes,
        openOutput: async () => {
          await openTempFile()
        },
        writeOutput: async (slice) => {
          const out = await openTempFile()
          await writeBufferFully(out, slice)
        },
      })

      const consumer = (async () => {
        for await (const raw of gunzip) {
          const decompressed = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array)
          uncompressedBytes += decompressed.byteLength
          if (uncompressedBytes > maxUncompressedBytes) {
            limitError = new AgyCliInstallError(
              AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED,
              `安装包解压后体积超过安全上限（>${maxUncompressedBytes} 字节），已中止`,
            )
            gunzip.destroy(limitError)
            return
          }
          await extractor.push(decompressed)
        }
        extractor.finish()
      })().catch((error) => {
        extractError = error
      })

      try {
        for await (const chunk of readResponseChunks(response, MAX_DOWNLOAD_BYTES, {
          signal: watchdog.signal,
          onChunk: () => watchdog.touch(),
        })) {
          progressReporter.reportChunk(chunk.byteLength)
          hash.update(chunk)
          if (limitError) throw limitError
          if (!extractError && !gunzip.destroyed) {
            if (!gunzip.write(chunk)) {
              await waitForDrainOrEnd(gunzip)
            }
          }
          if (limitError) throw limitError
        }
        if (!extractError && !gunzip.destroyed) {
          gunzip.end()
        }
        await consumer
      } catch (error) {
        if (!gunzip.destroyed) gunzip.destroy()
        await consumer
        throw error
      }

      if (limitError) throw limitError

      const downloadedBytes = progressReporter.getDownloadedBytes()
      emitProgress(
        {
          phase: 'verifying',
          version: manifest.version,
          downloadedBytes,
          ...(totalBytes !== undefined ? { totalBytes } : {}),
          percent: 100,
        },
        '校验安装包…',
      )
      const digest = hash.digest('hex')
      if (digest !== manifest.sha512) {
        throw new AgyCliInstallError(
          AGY_CLI_INSTALL_ERROR.CHECKSUM_MISMATCH,
          '安装包 SHA-512 与官方清单不符，已中止（文件可能损坏或被篡改）',
        )
      }

      if (extractError) {
        if (extractError instanceof AgyCliInstallError) throw extractError
        throw new AgyCliInstallError(
          AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED,
          `安装包解压失败：${extractError instanceof Error ? extractError.message : String(extractError)}`,
          { cause: extractError },
        )
      }
      if (!extractor.found) {
        throw new AgyCliInstallError(
          AGY_CLI_INSTALL_ERROR.EXTRACT_FAILED,
          `归档里没有找到可执行文件（期望 ${archiveCandidates.join(' 或 ')}）`,
        )
      }
    } else {
      const out = await openTempFile()
      for await (const chunk of readResponseChunks(response, MAX_DOWNLOAD_BYTES, {
        signal: watchdog.signal,
        onChunk: () => watchdog.touch(),
      })) {
        progressReporter.reportChunk(chunk.byteLength)
        hash.update(chunk)
        await writeBufferFully(out, chunk)
      }
      const downloadedBytes = progressReporter.getDownloadedBytes()
      emitProgress(
        {
          phase: 'verifying',
          version: manifest.version,
          downloadedBytes,
          ...(totalBytes !== undefined ? { totalBytes } : {}),
          percent: 100,
        },
        '校验安装包…',
      )
      const digest = hash.digest('hex')
      if (digest !== manifest.sha512) {
        throw new AgyCliInstallError(
          AGY_CLI_INSTALL_ERROR.CHECKSUM_MISMATCH,
          '安装包 SHA-512 与官方清单不符，已中止（文件可能损坏或被篡改）',
        )
      }
    }

    const finalBytes = progressReporter.getDownloadedBytes()
    emitProgress(
      {
        phase: 'writing',
        version: manifest.version,
        downloadedBytes: finalBytes,
        ...(totalBytes !== undefined ? { totalBytes } : {}),
        percent: 100,
      },
      '写入安装目录…',
    )
    try {
      const out = await openTempFile()
      await out.sync()
      await closeTempHandle()
      if (!isWindowsHost && !isWindowsTarget) {
        await chmod(temporary, 0o755).catch(() => undefined)
      }
      await renameWithRetry(temporary, destination, {
        platform: isWindowsHost || isWindowsTarget ? 'win32' : process.platform,
        retries: 10,
        baseDelayMs: 250,
      })
      ownsTemp = false
    } catch (error) {
      if (error instanceof AgyCliInstallError) throw error
      const code = (error as NodeJS.ErrnoException | null)?.code
      const lockedHint =
        (isWindowsHost || isWindowsTarget) && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
          ? '（请检查目录权限，或确认 agy.exe 未被其他进程占用）'
          : ''
      throw new AgyCliInstallError(
        AGY_CLI_INSTALL_ERROR.INSTALL_FAILED,
        `写入 ${destination} 失败：${error instanceof Error ? error.message : String(error)}${lockedHint}`,
        { cause: error },
      )
    }

    return { installed: true, path: destination, version: manifest.version }
  } finally {
    watchdog.dispose()
    await closeTempHandle()
    if (ownsTemp) {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
  }
}
