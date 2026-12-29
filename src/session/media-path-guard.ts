/**
 * Issue #13 极窄白名单路径守卫：
 * 仅允许 `agy` 原生只读 `read_file` / `view_file` 在当前回合已回传工具图片的前提下，
 * 读取位于当前账号当前会话 `.../brain/<sessionId>/.system_generated/steps/<N>/media_<I>.<ext>` 的落盘图片。
 *
 * 全链路 fail-closed：拒绝控制字符、双斜杠 Windows 盘符 URI、设备前缀、NTFS ADS、`..` 遍历与越界符号链接。
 */
import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { isRecord } from '../core/guards.js'
import { OFFLOADED_MEDIA_TAIL_RE, SAFE_GENERATED_IMAGE_FILENAME_RE } from '../shared/media-patterns.js'

export { OFFLOADED_MEDIA_TAIL_RE }

export const NATIVE_MEDIA_READ_TOOLS = new Set(['read_file', 'view_file'])
const NATIVE_IMAGE_GEN_TOOL = 'generate_image'
export const MEDIA_PATH_FIELDS = ['Path', 'path', 'file_path', 'filePath', 'AbsolutePath', 'absolute_path'] as const
const SAFE_IMAGE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i
const SUPPORTED_ASPECT_RATIOS = new Set(['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9'])
const MAX_REFERENCE_IMAGE_PATHS = 3

const CONTROL_CHARS_RE = /[\x00-\x1f]/
const WIN_DEVICE_PREFIX_RE = /^(?:\\\\|\/\/)[?.][\\/]/
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:(?=[\\/])/

export function stripFileScheme(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return undefined
  if (!/^file:\/\//i.test(trimmed)) return trimmed
  // WHATWG URL 会将双斜杠 Windows 盘符 URI（file://C:/...）静默规范化为 file:///C:/...，须显式拒绝
  if (/^file:\/\/[A-Za-z]:/i.test(trimmed)) return undefined
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'file:') return undefined
  if (parsed.hostname !== '' && parsed.hostname.toLowerCase() !== 'localhost') return undefined
  let out: string
  try {
    out = fileURLToPath(parsed)
  } catch {
    try {
      out = decodeURIComponent(parsed.pathname)
    } catch {
      return undefined
    }
  }
  if (!out || CONTROL_CHARS_RE.test(out)) return undefined
  const winDrive = /^\/([A-Za-z]:[\\/].*)$/.exec(out)
  return winDrive ? winDrive[1]! : out
}

export function hasUnsafePathSyntax(rawPath: string): boolean {
  if (!rawPath || CONTROL_CHARS_RE.test(rawPath)) return true
  if (WIN_DEVICE_PREFIX_RE.test(rawPath)) return true
  const withoutDrive = rawPath.replace(WIN_DRIVE_PREFIX_RE, '')
  // 拒绝 NTFS Alternate Data Streams（如 media_0.png:stream / ::$DATA）与无斜杠相对盘符（C:foo）
  if (withoutDrive.includes(':')) return true
  for (const segment of withoutDrive.split(/[\\/]+/)) {
    if (!segment) continue
    if (segment === '..' || (segment.length > 1 && segment.endsWith('.')) || segment.endsWith(' ')) {
      return true
    }
  }
  return false
}

function toPosixComparable(pathText: string): string {
  const unified = pathText.replace(/\\/g, '/')
  return /^[A-Za-z]:\//.test(unified) ? unified.toLowerCase() : unified
}

function errnoCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined
}

/**
 * 解析用于边界 containment 判定的真实路径（fail-closed）：
 * - `realpathSync` 命中直接返回；
 * - 遇到 `ELOOP`（符号链接循环）、`EACCES`/`EPERM` 等非 `ENOENT`/`ENOTDIR` 错误一律拒绝（返回 `undefined`）；
 * - 遇到 `ENOENT`/`ENOTDIR` 时：
 *   - 非 Windows 主机上的 Windows 盘符路径（跨平台测试/字符串路径）保留原样交给正则与前缀判定；
 *   - 本机路径先通过 `lstatSync` 拒绝悬空/断链符号链接，再回溯最深存在祖先做 `realpathSync`，
 *     确保任何符号链接祖先逃逸出 `allowedBrainRoots` 时均无法绕过。
 */
function resolveForContainment(rawPath: string): string | undefined {
  try {
    return realpathSync(rawPath)
  } catch (error) {
    const code = errnoCode(error)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
    if (WIN_DRIVE_PREFIX_RE.test(rawPath) && process.platform !== 'win32') return rawPath

    const abs = WIN_DRIVE_PREFIX_RE.test(rawPath) ? rawPath : resolve(rawPath)
    const tail: string[] = []
    let cursor = abs
    for (;;) {
      // Отсутствовать может сам файл или часть пути. Не считаем висячую ссылку
      // или junction обычным отсутствующим подкаталогом внутри разрешённого корня.
      try {
        if (lstatSync(cursor).isSymbolicLink()) return undefined
      } catch (statError) {
        const statCode = errnoCode(statError)
        if (statCode !== 'ENOENT' && statCode !== 'ENOTDIR') return undefined
      }
      const parent = dirname(cursor)
      if (parent === cursor) return abs
      tail.unshift(basename(cursor))
      cursor = parent
      try {
        const realParent = realpathSync(cursor)
        return join(realParent, ...tail)
      } catch (ancError) {
        const ancCode = errnoCode(ancError)
        if (ancCode !== 'ENOENT' && ancCode !== 'ENOTDIR') return undefined
      }
    }
  }
}

function isPathInsideDirectory(resolvedTarget: string, rootDir: string): boolean {
  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) return false
  if (hasUnsafePathSyntax(rootDir)) return false
  const resolvedRoot = resolveForContainment(rootDir)
  if (!resolvedRoot) return false
  if (WIN_DRIVE_PREFIX_RE.test(resolvedRoot) || WIN_DRIVE_PREFIX_RE.test(resolvedTarget)) {
    const prefix = `${toPosixComparable(resolvedRoot).replace(/\/+$/, '')}/`
    return toPosixComparable(resolvedTarget).startsWith(prefix)
  }
  const rel = relative(normalize(resolvedRoot), normalize(resolvedTarget))
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

function isInsideBrainSteps(resolvedTarget: string, sessionId: string, allowedBrainRoots: readonly string[]): boolean {
  if (allowedBrainRoots.length === 0) return false
  for (const root of allowedBrainRoots) {
    if (typeof root !== 'string' || root.trim().length === 0) continue
    if (hasUnsafePathSyntax(root)) continue
    const resolvedRoot = resolveForContainment(root)
    if (!resolvedRoot) continue
    const expectedSteps = join(resolvedRoot, sessionId, '.system_generated', 'steps')
    if (isPathInsideDirectory(resolvedTarget, expectedSteps)) return true
  }
  return false
}

function isDirectGeneratedImageInSessionBrain(
  resolvedTarget: string,
  sessionId: string,
  allowedBrainRoots: readonly string[],
): boolean {
  if (allowedBrainRoots.length === 0) return false
  const fileName = basename(resolvedTarget)
  if (!SAFE_GENERATED_IMAGE_FILENAME_RE.test(fileName) || fileName.includes('..')) return false
  const targetParent = toPosixComparable(normalize(dirname(resolvedTarget))).replace(/\/+$/, '')
  for (const root of allowedBrainRoots) {
    if (typeof root !== 'string' || root.trim().length === 0) continue
    if (hasUnsafePathSyntax(root)) continue
    const resolvedRoot = resolveForContainment(root)
    if (!resolvedRoot) continue
    const expectedSessionDir = toPosixComparable(normalize(join(resolvedRoot, sessionId))).replace(/\/+$/, '')
    if (targetParent === expectedSessionDir) return true
  }
  return false
}

function isInsideSessionBrainDir(
  resolvedTarget: string,
  sessionId: string,
  allowedBrainRoots: readonly string[],
): boolean {
  if (allowedBrainRoots.length === 0) return false
  for (const root of allowedBrainRoots) {
    if (typeof root !== 'string' || root.trim().length === 0) continue
    if (hasUnsafePathSyntax(root)) continue
    const resolvedRoot = resolveForContainment(root)
    if (!resolvedRoot) continue
    const expectedSessionDir = join(resolvedRoot, sessionId)
    if (isPathInsideDirectory(resolvedTarget, expectedSessionDir)) return true
  }
  return false
}

/**
 * 四重锁死极窄白名单（Issue #13 / Issue #25）：
 * - 当本回合已向 `agy` 回传过工具图片（`hasDeliveredImage`）时，允许 `agy` 原生只读
 *   `read_file` / `view_file` 读取当前账号当前会话刚落盘的
 *   `.../brain/<sessionId>/.system_generated/steps/<N>/media_<I>.<ext>` 图片文件；
 * - 当本回合已批准过原生生图（`hasGeneratedImage`）时，额外允许只读查看当前会话
 *   `.../brain/<sessionId>/<safeName>.<ext>` 刚生成的图片文件。
 */
export function matchOffloadedMediaRead(
  request: RequestPermissionRequest,
  context: {
    sessionId: string
    hasDeliveredImage: boolean
    hasGeneratedImage?: boolean
    allowedBrainRoots?: readonly string[]
  },
): string | undefined {
  const allowOffloaded = context.hasDeliveredImage === true
  const allowGenerated = context.hasGeneratedImage === true
  if (!allowOffloaded && !allowGenerated) return undefined
  if (request.sessionId !== context.sessionId || !request.toolCall.toolCallId) return undefined
  const name = request.toolCall.name
  if (typeof name !== 'string' || !NATIVE_MEDIA_READ_TOOLS.has(name)) return undefined
  const kind = request.toolCall.kind
  if (kind != null && kind !== 'read') return undefined

  const input = isRecord(request.toolCall.rawInput) ? request.toolCall.rawInput : undefined
  const candidates: string[] = []
  if (input) {
    for (const field of MEDIA_PATH_FIELDS) {
      const value = input[field]
      if (typeof value === 'string' && value.trim().length > 0) candidates.push(value)
    }
  }
  const locations = request.toolCall.locations
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (loc && typeof loc.path === 'string' && loc.path.trim().length > 0) {
        candidates.push(loc.path)
      }
    }
  }
  if (candidates.length === 0) return undefined

  let canonicalFirst: string | undefined
  for (const raw of candidates) {
    const stripped = stripFileScheme(raw)
    if (!stripped || hasUnsafePathSyntax(stripped)) return undefined
    const resolved = resolveForContainment(stripped)
    if (!resolved) return undefined
    const posix = resolved.replace(/\\/g, '/')
    const offloadedMatch = allowOffloaded ? OFFLOADED_MEDIA_TAIL_RE.exec(posix) : null
    const validOffloaded =
      offloadedMatch !== null &&
      offloadedMatch[1] === context.sessionId &&
      isInsideBrainSteps(resolved, context.sessionId, context.allowedBrainRoots ?? [])
    const validGenerated =
      allowGenerated &&
      isDirectGeneratedImageInSessionBrain(resolved, context.sessionId, context.allowedBrainRoots ?? [])
    if (!validOffloaded && !validGenerated) return undefined
    const comparable = toPosixComparable(resolved)
    if (canonicalFirst === undefined) canonicalFirst = comparable
    else if (canonicalFirst !== comparable) return undefined
  }
  return stripFileScheme(candidates[0]!)
}

export interface NativeImageGenerationMatch {
  readonly imageName: string
  readonly referenceCount: number
}

function readUniqueAliasField(
  input: Record<string, unknown>,
  aliases: readonly string[],
): { readonly present: boolean; readonly value: unknown; readonly conflict: boolean } {
  let present = false
  let value: unknown
  for (const key of aliases) {
    if (!(key in input) || input[key] === undefined) continue
    if (present) return { present: true, value: undefined, conflict: true }
    present = true
    value = input[key]
  }
  return { present, value, conflict: false }
}

/**
 * 原生 Nano Banana 生图（`generate_image`）权限守卫（Issue #25）：
 * 仅在显式开启 `enableNativeImageGeneration` 时放行，且全链路 fail-closed 校验：
 * 1. `Prompt` 为非空字符串，`ImageName` 满足安全文件名约束（禁止路径分隔符与穿越）；
 * 2. 若提供 `AspectRatio`，必须在官方支持的 7 种比例白名单内；
 * 3. 若提供 `ImagePaths`（最多 3 张参考图），每条路径均须经 `realpath` 解析防符号链接逃逸，
 *    且严格落在当前 DSH 工作区 `cwd` 或当前账号当前会话 `brain/<sessionId>/` 内、限图片扩展名。
 */
export function matchNativeImageGeneration(
  request: RequestPermissionRequest,
  context: {
    sessionId: string
    enabled: boolean
    cwd?: string
    allowedBrainRoots?: readonly string[]
  },
): NativeImageGenerationMatch | undefined {
  if (context.enabled !== true) return undefined
  if (request.sessionId !== context.sessionId || !request.toolCall.toolCallId) return undefined
  if (request.toolCall.name !== NATIVE_IMAGE_GEN_TOOL) return undefined
  const kind = request.toolCall.kind
  if (kind != null && kind !== 'other') return undefined

  const input = isRecord(request.toolCall.rawInput) ? request.toolCall.rawInput : undefined
  if (!input) return undefined

  const promptField = readUniqueAliasField(input, ['Prompt', 'prompt'])
  if (promptField.conflict || !promptField.present || typeof promptField.value !== 'string') return undefined
  if (promptField.value.trim().length === 0) return undefined

  const imageNameField = readUniqueAliasField(input, ['ImageName', 'image_name', 'imageName'])
  if (imageNameField.conflict || !imageNameField.present || typeof imageNameField.value !== 'string') return undefined
  const imageName = imageNameField.value.trim()
  if (!SAFE_IMAGE_NAME_RE.test(imageName) || imageName.includes('..') || imageName.endsWith('.')) return undefined

  const aspectField = readUniqueAliasField(input, ['AspectRatio', 'aspect_ratio', 'aspectRatio'])
  if (aspectField.conflict) return undefined
  if (aspectField.present && aspectField.value !== null && aspectField.value !== '') {
    if (typeof aspectField.value !== 'string' || !SUPPORTED_ASPECT_RATIOS.has(aspectField.value)) return undefined
  }

  const pathsField = readUniqueAliasField(input, ['ImagePaths', 'image_paths', 'imagePaths'])
  if (pathsField.conflict) return undefined
  let referenceCount = 0
  if (pathsField.present && pathsField.value !== null) {
    if (!Array.isArray(pathsField.value) || pathsField.value.length > MAX_REFERENCE_IMAGE_PATHS) return undefined
    const brainRoots = context.allowedBrainRoots ?? []
    for (const raw of pathsField.value) {
      if (typeof raw !== 'string') return undefined
      const stripped = stripFileScheme(raw)
      if (!stripped || hasUnsafePathSyntax(stripped)) return undefined
      // 参考图路径必须为绝对路径（POSIX `/` 或 Windows 盘符 `C:\`），防止相对路径错误锚定到宿主 process.cwd()。
      if (!isAbsolute(stripped) && !WIN_DRIVE_PREFIX_RE.test(stripped)) return undefined
      const resolved = resolveForContainment(stripped)
      if (!resolved || !IMAGE_FILE_EXT_RE.test(resolved)) return undefined
      const inWorkspace = context.cwd !== undefined && isPathInsideDirectory(resolved, context.cwd)
      const inSessionBrain = isInsideSessionBrainDir(resolved, context.sessionId, brainRoots)
      if (!inWorkspace && !inSessionBrain) return undefined
    }
    referenceCount = pathsField.value.length
  }

  return { imageName, referenceCount }
}
