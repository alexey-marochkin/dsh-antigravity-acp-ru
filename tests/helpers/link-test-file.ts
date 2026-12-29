import { mkdirSync, symlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Создаёт ссылку на каталог, в том числе на пока не существующую цель. */
export function linkTestDirectory(target: string, link: string): void {
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
}

/** На Windows без привилегии создания файловых ссылок перенаправляем отдельный каталог целиком. */
export function linkTestFile(target: string, linkDir: string): string {
  const link = join(linkDir, basename(target))
  if (process.platform === 'win32') {
    linkTestDirectory(dirname(target), linkDir)
  } else {
    mkdirSync(linkDir, { recursive: true })
    symlinkSync(target, link)
  }
  return link
}
