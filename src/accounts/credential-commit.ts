import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ACP_HOME_SUBPATH, ACP_SETTINGS_FILENAME, ACP_TOKEN_FILENAME, CLI_TOKEN_SUBPATH } from '../auth/token-store.js'
import { AUTH_GUARD_REL } from '../auth/refresh-guard.js'
import { renameSyncWithRetry } from '../storage/atomic-json.js'
import { isContainedDir } from './store.js'

export const SETTINGS_REL = join(...ACP_HOME_SUBPATH, ACP_SETTINGS_FILENAME)
const nativeToken = join(...CLI_TOKEN_SUBPATH)
const nativeSettings = join(dirname(nativeToken), 'settings.json')

// Неполная или подменённая область CLI не считается пригодной для выбора аккаунта.
export function resolveNativeCliHome(accountHome: string): string | undefined {
  const home = join(accountHome, '.native-cli')
  const token = join(home, nativeToken)
  if (!isContainedDir(accountHome, token) || !isContainedDir(accountHome, join(home, nativeSettings))) {
    throw new Error('Недопустимый путь профиля CLI.')
  }
  try { if (lstatSync(token).isFile()) return home }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  throw new Error('Некорректный файл входа CLI.')
}

const allowedNativeFiles = [nativeToken, nativeSettings] as const

function validateNativeFiles(files: readonly string[]): Set<string> {
  const selected = new Set(files.map(rel => rel.replace(/[\\/]/g, '/')))
  if (!selected.has(nativeToken.replace(/\\/g, '/')) || [...selected].some(rel => !allowedNativeFiles.some(x => x.replace(/\\/g, '/') === rel))) {
    throw new Error('CLI не подтвердил известный формат файлов авторизации.')
  }
  return selected
}

function stageNativeFile(base: string, stage: string, from: string, to: string): void {
  if (!isContainedDir(base, to) || !isContainedDir(stage, from)) throw new Error('Недопустимый путь файла авторизации CLI.')
  if (!lstatSync(from).isFile() || lstatSync(from).nlink !== 1) throw new Error('Некорректный файл авторизации CLI.')
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
  chmodSync(from, 0o600)
  renameSyncWithRetry(from, to)
}

// Транзакция включает только подтверждённые файлы авторизации. Не переносим probes, журнал, историю или standalone OAuth.
export function publishNativeRelogin(base: string, accountHome: string, stage: string, files: readonly string[], commit: () => void): void {
  const home = join(accountHome, '.native-cli')
  const selected = validateNativeFiles(files)
  if (!isContainedDir(base, stage) || !isContainedDir(base, home)) throw new Error('Недопустимый путь профиля CLI.')
  const backupDir = mkdtempSync(join(base, '.native-backup-'))
  const undo: Array<() => void> = []
  let clean = true
  try {
    for (const [i, rel] of allowedNativeFiles.entries()) {
      const from = join(stage, rel), to = join(home, rel), backup = join(backupDir, String(i))
      if (!isContainedDir(base, to) || !isContainedDir(stage, from)) throw new Error('Недопустимый путь файла авторизации CLI.')
      const hasNew = selected.has(rel.replace(/\\/g, '/'))
      const hasOld = existsSync(to)
      if (hasOld) {
        if (!lstatSync(to).isFile()) throw new Error('Некорректный файл профиля CLI.')
        copyFileSync(to, backup)
      }
      if (hasNew) {
        stageNativeFile(base, stage, from, to)
      } else if (hasOld) unlinkSync(to)
      else continue
      undo.push(() => { if (hasOld) renameSyncWithRetry(backup, to); else unlinkSync(to) })
    }
    commit()
  } catch (error) {
    for (const restore of undo.reverse()) { try { restore() } catch { clean = false } }
    if (!clean) throw new Error('Не удалось полностью отменить замену профиля CLI. Резервные копии сохранены.')
    throw error
  } finally { if (clean) rmSync(backupDir, { recursive: true, force: true }) }
}

/** Атомарно создаёт новый каталог карточки аккаунта с файлами авторизации официального CLI и откатывает при сбое записи реестра. */
export function publishNativeAdd(base: string, accountHome: string, stage: string, files: readonly string[], commit: () => void): void {
  const selected = validateNativeFiles(files)
  if (!isContainedDir(base, stage) || !isContainedDir(base, accountHome)) throw new Error('Недопустимый путь профиля CLI.')
  if (existsSync(accountHome)) throw new Error('Каталог этого аккаунта уже существует.')
  const accountStage = mkdtempSync(join(base, '.native-add-'))
  const nativeHome = join(accountStage, '.native-cli')
  try {
    for (const rel of allowedNativeFiles) {
      if (!selected.has(rel.replace(/\\/g, '/'))) continue
      stageNativeFile(base, stage, join(stage, rel), join(nativeHome, rel))
    }
    renameSyncWithRetry(accountStage, accountHome)
    try {
      commit()
    } catch (error) {
      try {
        renameSyncWithRetry(accountHome, accountStage)
      } catch {
        // Не затираем исходную ошибку записи реестра при сбое отката каталога.
      }
      throw error
    }
  } finally {
    if (existsSync(accountStage)) rmSync(accountStage, { recursive: true, force: true })
  }
}

const credentials = [SETTINGS_REL, join(...CLI_TOKEN_SUBPATH), join(...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME), AUTH_GUARD_REL]

// Заменяет только файлы входа. Если запись или обновление реестра не удастся, возвращает прежние файлы.
export function publishRelogin(base: string, home: string, stage: string, commitRegistry: () => void): void {
  const published: { path: string; backup?: string }[] = []
  try {
    for (const [i, rel] of credentials.entries()) {
      const path = join(home, rel)
      if (!isContainedDir(base, path) || !isContainedDir(base, stage)) throw new Error('Недопустимый каталог профиля.')
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const backup = existsSync(path) ? join(stage, `previous-${i}`) : undefined
      if (backup) {
        if (!lstatSync(path).isFile()) throw new Error('Данные входа профиля не являются обычным файлом.')
        copyFileSync(path, backup)
      }
      renameSyncWithRetry(join(stage, rel), path)
      published.push({ path, backup })
    }
    commitRegistry()
  } catch (error) {
    for (const { path, backup } of published.reverse()) {
      try {
        if (backup) renameSyncWithRetry(backup, path)
        else unlinkSync(path)
      } catch {
        // Не прерываем откат остальных файлов и не затираем исходную ошибку.
      }
    }
    throw error
  }
}
