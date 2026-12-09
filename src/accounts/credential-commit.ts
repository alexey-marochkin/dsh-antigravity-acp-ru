import { copyFileSync, existsSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ACP_HOME_SUBPATH, ACP_SETTINGS_FILENAME, ACP_TOKEN_FILENAME, CLI_TOKEN_SUBPATH } from '../auth/token-store.js'
import { renameSyncWithRetry } from '../storage/atomic-json.js'
import { isContainedDir } from './store.js'

export const SETTINGS_REL = join(...ACP_HOME_SUBPATH, ACP_SETTINGS_FILENAME)
const credentials = [SETTINGS_REL, join(...CLI_TOKEN_SUBPATH), join(...ACP_HOME_SUBPATH, ACP_TOKEN_FILENAME)]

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
