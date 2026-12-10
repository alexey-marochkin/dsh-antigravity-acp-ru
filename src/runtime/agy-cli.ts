import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

// Только поиск пути: обнаружение установленного CLI не требует запуска или входа.
export function agyCliCandidates(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  explicitPath?: string,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const override = explicitPath?.trim() || env.AGY_CLI_BIN?.trim()
  if (override) return [override]
  const paths = platform === 'win32' ? win32 : posix
  const executable = platform === 'win32' ? 'agy.exe' : 'agy'
  const searchPath = Object.entries(env).find(([key]) =>
    platform === 'win32' ? key.toLowerCase() === 'path' : key === 'PATH',
  )?.[1]
  const fromPath = (searchPath ?? '').split(paths.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter((entry) => paths.isAbsolute(entry))
    .map((entry) => paths.join(entry, executable))
  const localAppData = env.LOCALAPPDATA?.trim()
  const defaults = platform === 'win32'
    ? [
        ...(localAppData ? [win32.join(localAppData, 'agy', 'bin', 'agy.exe')] : []),
        win32.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
      ]
    : [posix.join(home, '.local', 'bin', 'agy'), posix.join(home, 'bin', 'agy')]
  return [...new Set([...fromPath, ...defaults])]
}
