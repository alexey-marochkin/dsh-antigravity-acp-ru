/**
 * 官方 `agy` 目录结构常量与路径计算（零向上依赖，打破 `accounts ↔ runtime` 循环依赖）。
 */
import { lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export const APP_DATA_DIR_NAME = 'antigravity-cli'
export const CLI_TOKEN_FILENAME = 'antigravity-oauth-token'
export const CLI_TOKEN_SUBPATH = ['.gemini', APP_DATA_DIR_NAME, CLI_TOKEN_FILENAME] as const
export const CLI_USER_CONFIG_DIR_NAME = 'config'
export const CLI_USER_CONFIG_FILENAME = 'config.json'
export const CLI_USER_CONFIG_SUBPATH = ['.gemini', CLI_USER_CONFIG_DIR_NAME, CLI_USER_CONFIG_FILENAME] as const

export function geminiDirOf(accountDir: string): string {
  return join(accountDir, '.gemini')
}

export function appDataDirOf(accountDir: string): string {
  return join(accountDir, '.gemini', APP_DATA_DIR_NAME)
}

export function userConfigDirOf(accountDir: string): string {
  return join(accountDir, '.gemini', CLI_USER_CONFIG_DIR_NAME)
}

export function userConfigPathOf(accountDir: string): string {
  return join(accountDir, ...CLI_USER_CONFIG_SUBPATH)
}

/** Проверяем пути по компонентам до любого чтения, не следуя за ссылками и junction в системный профиль. */
export function isSafeCliHome(home: string): boolean {
  if (!home || !isAbsolute(home)) return false
  try {
    const appData = appDataDirOf(home)
    for (const dir of [home, geminiDirOf(home), appData, userConfigDirOf(home)]) {
      const stat = lstatSync(dir, { throwIfNoEntry: false })
      if (stat && !stat.isDirectory()) return false
    }
    for (const path of [join(appData, CLI_TOKEN_FILENAME), join(appData, 'settings.json'), userConfigPathOf(home)]) {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (stat && (!stat.isFile() || stat.nlink !== 1)) return false
    }
    return true
  } catch {
    return false
  }
}
