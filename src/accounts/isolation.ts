/**
 * 官方 `agy` 多账号目录隔离与只读元数据校验。
 *
 * 原则：
 * - 常规登录、状态探测、额度取数与对话启动均**不打开或读取** `agy` 的凭据文件内容；
 * - Для прежних карточек DevOS корень CLI — `<accountDir>/.native-cli`, у новых — `<accountDir>`.
 *   Изоляция использует официальные `--gemini-dir`,
 *   `--app-data-dir antigravity-cli` 与 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` 隔离；
 * - 登录/导入期间以 `.dsh-isolation-unverified` 实施 fail-closed 保护：唯有官方 `agy`
 *   确实在隔离目录落盘并完成隔离验证后才移除标记，防止静默退回系统钥匙串；
 * - 唯一写凭据入口仅限显式「导入 Refresh Token」：仅写入不含 `client_id` / `client_secret`
 *   的过期种子文件，后续换发与校验全部交由官方 `agy` 自身完成。
 */
import { lstatSync, mkdirSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  APP_DATA_DIR_NAME,
  appDataDirOf,
  CLI_TOKEN_FILENAME,
  CLI_TOKEN_SUBPATH,
  CLI_USER_CONFIG_FILENAME,
  CLI_USER_CONFIG_SUBPATH,
  geminiDirOf,
  isSafeCliHome,
  userConfigDirOf,
  userConfigPathOf,
} from '../runtime/agy-paths.js'
import { writeAtomicJson, writeAtomicJsonSync } from '../storage/atomic-fs.js'
import { readVerifiedGatewayConfig } from './gateway-config.js'

export {
  APP_DATA_DIR_NAME,
  appDataDirOf,
  CLI_TOKEN_FILENAME,
  CLI_TOKEN_SUBPATH,
  CLI_USER_CONFIG_FILENAME,
  CLI_USER_CONFIG_SUBPATH,
  geminiDirOf,
  userConfigDirOf,
  userConfigPathOf,
}

export const ISOLATION_UNVERIFIED_FILENAME = '.dsh-isolation-unverified'
export const NATIVE_CLI_SUBDIR = '.native-cli'

const MAX_EMAIL_LEN = 254
const EMAIL_SHAPE = /^[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[^\s@<>"',;:]+$/
const LOG_EMAIL_PATTERNS = [/OAuth: authenticated successfully as (\S+)/g, /applyAuthResult: email=([^,\s]+)/g] as const

export interface StoreFileStat {
  readonly size: number
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly ino: number
}

/** Не читаем содержимое токена: CLI сам проверяет его при работе с выбранным профилем. */
function tokenStat(home: string): StoreFileStat | undefined {
  if (!isSafeCliHome(home)) return undefined
  try {
    const stat = lstatSync(join(home, ...CLI_TOKEN_SUBPATH), { throwIfNoEntry: false })
    if (stat?.isFile() && stat.nlink === 1 && stat.size > 0) {
      return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino }
    }
  } catch {
    // Недоступное хранилище не подтверждает вход.
  }
  return undefined
}

/** В DevOS рядом с рабочим CLI мог сохраниться токен standalone. Не переносим и не смешиваем эти профили. */
export function resolveEffectiveAccountDir(accountDir: string): string {
  if (!accountDir || basename(accountDir) === NATIVE_CLI_SUBDIR) return accountDir
  const native = join(accountDir, NATIVE_CLI_SUBDIR)
  try {
    if (!lstatSync(accountDir, { throwIfNoEntry: false })?.isDirectory()) return accountDir
    if (!lstatSync(native, { throwIfNoEntry: false })?.isDirectory()) return accountDir
    if (tokenStat(native)) return native
    // При утрате токена вход в пустую карточку должен восстановить доступ к прежней истории CLI.
    if (!tokenStat(accountDir) && !readVerifiedGatewayConfig(accountDir) && isSafeCliHome(native)) return native
  } catch {
    // Не используем ссылку или недоступный каталог как HOME.
  }
  return accountDir
}

export function isolationUnverifiedFileOf(accountDir: string): string {
  return join(accountDir, ISOLATION_UNVERIFIED_FILENAME)
}

export function ensureAccountSubdirs(accountDir: string): void {
  if (!isSafeCliHome(accountDir)) throw new Error('Недопустимый каталог изолированного профиля CLI.')
  mkdirSync(appDataDirOf(accountDir), { recursive: true, mode: 0o700 })
}

/** Пустой HOME недопустим: без аргументов изоляции CLI мог бы выбрать системный профиль. */
export function isolationArgsForAccount(accountDir: string): string[] {
  if (!accountDir) throw new Error('Не указан изолированный профиль CLI.')
  return ['--gemini-dir', geminiDirOf(resolveEffectiveAccountDir(accountDir)), '--app-data-dir', APP_DATA_DIR_NAME]
}

export function isIsolationUnverified(accountDir: string): boolean {
  try {
    lstatSync(isolationUnverifiedFileOf(accountDir))
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    return code !== 'ENOENT'
  }
}

export function markIsolationUnverified(accountDir: string): void {
  mkdirSync(accountDir, { recursive: true, mode: 0o700 })
  // 使用原子临时文件 + rename 写入，避免目录内存在恶意符号链接时被覆写目标文件。
  writeAtomicJsonSync(isolationUnverifiedFileOf(accountDir), { unverifiedAt: new Date().toISOString() }, 0o600)
}

export function clearIsolationUnverified(accountDir: string): void {
  rmSync(isolationUnverifiedFileOf(accountDir), { force: true })
}

/**
 * 仅通过文件元数据（`lstatSync`，绝不打开或读取文件内容）
 * 快照 `<accountDir>/.gemini/antigravity-cli/antigravity-oauth-token` 的非空状态。
 */
export function snapshotIsolatedStoreFiles(accountDir: string): Map<string, StoreFileStat> {
  const files = new Map<string, StoreFileStat>()
  const stat = tokenStat(resolveEffectiveAccountDir(accountDir))
  if (stat) files.set(CLI_TOKEN_FILENAME, stat)
  return files
}

export function hasIsolatedStoreFile(accountDir: string): boolean {
  const home = resolveEffectiveAccountDir(accountDir)
  return tokenStat(home) !== undefined || readVerifiedGatewayConfig(home) !== undefined
}

export function hasVerifiedIsolatedSignIn(accountDir: string): boolean {
  const home = resolveEffectiveAccountDir(accountDir)
  return (
    !isIsolationUnverified(accountDir) &&
    (home === accountDir || !isIsolationUnverified(home)) &&
    hasIsolatedStoreFile(home)
  )
}

export function hasUpdatedIsolatedStoreFile(
  before: ReadonlyMap<string, StoreFileStat>,
  after: ReadonlyMap<string, StoreFileStat>,
): boolean {
  for (const [name, stat] of after.entries()) {
    const prev = before.get(name)
    if (
      !prev ||
      prev.size !== stat.size ||
      prev.mtimeMs !== stat.mtimeMs ||
      prev.ctimeMs !== stat.ctimeMs ||
      prev.ino !== stat.ino
    ) {
      return true
    }
  }
  return false
}

/**
 * 从官方 `agy acp --login --log-file` 日志中提取最后一次记录的登录邮箱（不含任何凭据）。
 */
export function emailFromAgyLog(text: string): string | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined
  for (const pattern of LOG_EMAIL_PATTERNS) {
    let found: string | undefined
    for (const match of text.matchAll(pattern)) {
      if (match[1]) found = match[1]
    }
    if (found && found.length <= MAX_EMAIL_LEN && EMAIL_SHAPE.test(found)) {
      return found
    }
  }
  return undefined
}

/**
 * 为「导入 Refresh Token」在隔离账号目录写入最小过期种子文件（0600 原子落盘）。
 *
 * 不含任何 `client_id` / `client_secret`，也不调用 Google OAuth HTTP；
 * 写入后立刻交由官方 `agy` 自身用内置 OAuth 客户端刷新、校验并回写正式凭据。
 */
export async function writeRefreshTokenSeed(accountDir: string, refreshToken: string): Promise<string> {
  const tokenPath = join(accountDir, ...CLI_TOKEN_SUBPATH)
  await writeAtomicJson(
    tokenPath,
    {
      token: {
        access_token: '',
        token_type: 'Bearer',
        refresh_token: refreshToken,
        expiry: '1970-01-01T00:00:00Z',
      },
      auth_method: 'consumer',
    },
    0o600,
  )
  return tokenPath
}
