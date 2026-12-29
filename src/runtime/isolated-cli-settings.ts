/**
 * 隔离 `agy acp` 实际读取的 CLI 设置目录（`--cli_dir_name`）。
 *
 * 背景（见 docs/claims.md #64）：
 * - `agy 1.5.30` 修复了 `agy acp` 忽略 `settings.json` 中 `permissions` 规则的问题，
 *   合法形状为 `{"permissions":{"allow":[...],"deny":[...],"ask":[...]}}`；
 * - 真机实测：`allow` 命中桥工具（`mcp(<server>/<tool>)`）时 `agy` **不再发**
 *   `session/request_permission` 而直接放行，插件 `handleRequestPermission` 的参数校验、
 *   去重与回调全部失效；`deny` 则让桥工具被静默拒绝且插件毫无感知。
 *   `toolPermission: "always-proceed"` 同样可绕过该闸门；
 * - 原生 `read_file` 的 `PreToolUse force_ask` hook 优先级高于 `allow` 规则，不受影响；
 * - `--cli_dir_name <name>` 只重定向 `<appDataDir>/<name>/{settings.json,cache,log}`，
 *   凭据、`conversations/`、`brain/` 与 `conversation_summaries.db` 仍在 `<appDataDir>` 根，
 *   跨进程 `session/resume` 与多账号隔离均不受影响。
 *
 * 因此本模块把用户 `settings.json` 复制到 `<appDataDir>/<cliDirName>/settings.json` 并剔除
 * `permissions` / `toolPermission`，**绝不修改用户原文件**。
 */
import { open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { isRecord } from '../core/guards.js'
import { writeAtomicIfChanged } from '../storage/atomic-fs.js'
import { APP_DATA_DIR_NAME, appDataDirOf, geminiDirOf } from './agy-paths.js'

/** 插件托管的 CLI 设置子目录名（传给 `--cli_dir_name`）。 */
export const MANAGED_CLI_DIR_NAME = 'dsh-bridge'

/** `agy` 默认 app data 目录名（与 `agy-paths.ts` 的 `APP_DATA_DIR_NAME` 一致）。 */
export const DEFAULT_APP_DATA_DIR_NAME = APP_DATA_DIR_NAME

/**
 * 必须从隔离副本中剔除的字段：二者都能让 `agy` 跳过 `session/request_permission`，
 * 使插件的权限闸门失效。剔除后 `agy` 回落到默认 `toolPermission=request-review`。
 */
export const STRIPPED_SETTINGS_KEYS = ['permissions', 'toolPermission'] as const

export const MAX_SOURCE_SETTINGS_BYTES = 1_048_576

export interface ManagedCliSettingsPaths {
  /** 用户原始 `settings.json`（只读）。 */
  readonly sourcePath: string
  /** 插件托管的隔离副本。 */
  readonly targetPath: string
  readonly cliDirName: string
}

export interface EnsureIsolatedCliSettingsInput {
  /** 账号 HOME（系统账号为 `homedir()`，隔离账号为 `<accountDir>`）。 */
  readonly accountHome: string
  /** 覆盖 `.gemini`（对应 `--gemini-dir`）；缺省 `<accountHome>/.gemini`。 */
  readonly geminiDir?: string | undefined
  /** 覆盖 app data 目录名（对应 `--app-data-dir`）；缺省 `antigravity-cli`。 */
  readonly appDataDir?: string | undefined
  readonly cliDirName?: string | undefined
}

export interface IsolatedCliSettingsResult extends ManagedCliSettingsPaths {
  /** 实际从副本中剔除的字段名（源文件中存在且被移除）。 */
  readonly strippedKeys: readonly string[]
  /** 源文件是否存在且可解析为 JSON 对象。 */
  readonly sourceReadable: boolean
  /** 隔离副本内容是否发生变更（幂等写入时为 false）。 */
  readonly changed: boolean
}

function assertSafeDirSegment(segment: string, fieldName: string): string {
  if (!segment || segment === '.' || segment.includes('..') || /[/\\\0]/.test(segment)) {
    throw new Error(`非法的 ${fieldName} 目录名（禁止包含 .. 或路径分隔符）：${segment}`)
  }
  return segment
}

/** 解析托管 CLI 设置目录的源/目标路径。 */
export function resolveManagedCliSettingsPaths(input: EnsureIsolatedCliSettingsInput): ManagedCliSettingsPaths {
  const cliDirName = assertSafeDirSegment(input.cliDirName?.trim() || MANAGED_CLI_DIR_NAME, 'cliDirName')
  const customGeminiDir = input.geminiDir?.trim()
  const customAppDataDir = input.appDataDir?.trim()
  const appDataDirName = customAppDataDir ? assertSafeDirSegment(customAppDataDir, 'appDataDir') : APP_DATA_DIR_NAME
  // 与 agy `main.resolveGeminiDir` 一致：相对 `--gemini-dir` 一律锚定到用户 `$HOME`（accountHome），而非进程 cwd。
  const resolvedGeminiDir = customGeminiDir
    ? isAbsolute(customGeminiDir)
      ? customGeminiDir
      : join(input.accountHome, customGeminiDir)
    : geminiDirOf(input.accountHome)
  const appDataDir =
    !customGeminiDir && !customAppDataDir ? appDataDirOf(input.accountHome) : join(resolvedGeminiDir, appDataDirName)
  return {
    sourcePath: join(appDataDir, 'settings.json'),
    targetPath: join(appDataDir, cliDirName, 'settings.json'),
    cliDirName,
  }
}

/**
 * 从用户 `settings.json` 文本构造隔离副本文本。
 *
 * - 源不可读 / 非 JSON 对象 / 超限时返回 `{}`（fail-closed：宁可不带任何设置，也不放行权限旁路）；
 * - 保留其余全部字段（如 `trustedWorkspaces`、`customModels`、`auth`），仅剔除 `STRIPPED_SETTINGS_KEYS`。
 */
export function buildIsolatedSettingsText(sourceText: string | undefined): {
  readonly text: string
  readonly strippedKeys: readonly string[]
  readonly sourceReadable: boolean
} {
  const empty = {
    text: `${JSON.stringify({}, null, 2)}\n`,
    strippedKeys: [] as readonly string[],
    sourceReadable: false,
  }
  if (sourceText === undefined) return empty
  // `agy 1.5.30` 已能容忍 BOM，这里仍主动剥离以保证本模块自身可解析。
  const normalized = sourceText.charCodeAt(0) === 0xfeff ? sourceText.slice(1) : sourceText
  let parsed: unknown
  try {
    parsed = JSON.parse(normalized)
  } catch {
    return empty
  }
  if (!isRecord(parsed)) return empty
  const record = { ...parsed }
  const strippedKeys: string[] = []
  for (const key of STRIPPED_SETTINGS_KEYS) {
    if (Object.hasOwn(record, key)) {
      delete record[key]
      strippedKeys.push(key)
    }
  }
  return { text: `${JSON.stringify(record, null, 2)}\n`, strippedKeys, sourceReadable: true }
}

async function readBoundedSourceSettings(sourcePath: string): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(sourcePath, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_SOURCE_SETTINGS_BYTES) return undefined
    const maxRead = MAX_SOURCE_SETTINGS_BYTES + 1
    const chunkSize = Math.min(Math.max(info.size + 1, 4096), 64 * 1024)
    const chunks: Buffer[] = []
    let total = 0
    while (total < maxRead) {
      const toRead = Math.min(chunkSize, maxRead - total)
      const chunk = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(chunk, 0, toRead, null)
      if (bytesRead === 0) break
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead))
      total += bytesRead
    }
    if (total > MAX_SOURCE_SETTINGS_BYTES) return undefined
    return Buffer.concat(chunks, total).toString('utf8')
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * 幂等准备插件托管的隔离 CLI 设置：读取用户 `settings.json`（只读），
 * 剔除权限相关字段后写入 `<appDataDir>/<cliDirName>/settings.json`。
 *
 * 写入失败会抛出，由调用方阻断启动——否则 `agy` 会读到一份缺失或不存在的隔离设置，
 * 行为取决于版本，可能静默回落到用户原设置而重新打开权限旁路。
 */
export async function ensureIsolatedCliSettings(
  input: EnsureIsolatedCliSettingsInput,
): Promise<IsolatedCliSettingsResult> {
  const paths = resolveManagedCliSettingsPaths(input)
  const sourceText = await readBoundedSourceSettings(paths.sourcePath)
  const built = buildIsolatedSettingsText(sourceText)
  const changed = await writeAtomicIfChanged(paths.targetPath, built.text, 0o600)
  return { ...paths, strippedKeys: built.strippedKeys, sourceReadable: built.sourceReadable, changed }
}

const CLI_DIR_FLAG_NAMES = {
  geminiDir: ['--gemini-dir', '--gemini_dir'],
  appDataDir: ['--app-data-dir', '--app_data_dir'],
  cliDirName: ['--cli_dir_name'],
} as const

/**
 * 从 `extraArgs` 中解析 `--gemini-dir` / `--app-data-dir` / `--cli_dir_name` 覆盖值（同时支持
 * `--flag value` 与 `--flag=value` 两种写法），使隔离副本与 `agy` 实际读取位置一致。
 *
 * 遇到 `--` 立即停止解析；消费 `--flag value` 后跳过 value 本身；取最后一次出现，
 * 与 Go `flag` 包语义一致。
 */
export function readCliDirOverrides(extraArgs: readonly string[] | undefined): {
  readonly geminiDir?: string
  readonly appDataDir?: string
  readonly cliDirName?: string
} {
  const result: { geminiDir?: string; appDataDir?: string; cliDirName?: string } = {}
  const args = extraArgs ?? []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === undefined) continue
    if (arg === '--') break
    let consumedNext = false
    for (const [key, names] of Object.entries(CLI_DIR_FLAG_NAMES) as [
      keyof typeof CLI_DIR_FLAG_NAMES,
      readonly string[],
    ][]) {
      for (const name of names) {
        if (arg === name) {
          const next = args[i + 1]?.trim()
          // 下一个参数以 `-` 开头视为缺值，交给 agy 自身报错
          if (next && !next.startsWith('-')) {
            result[key] = next
            consumedNext = true
          }
        } else if (arg.startsWith(`${name}=`)) {
          const value = arg.slice(name.length + 1).trim()
          if (value) result[key] = value
        }
      }
    }
    if (consumedNext) i += 1
  }
  return result
}
