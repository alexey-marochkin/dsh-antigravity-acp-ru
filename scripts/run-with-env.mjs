#!/usr/bin/env node
/**
 * Cross-platform helper to run a command with environment variable overrides
 * without relying on POSIX-only `KEY=VAL cmd` shell syntax (works on Linux, macOS, and Windows).
 *
 * Usage:
 *   node scripts/run-with-env.mjs KEY=VALUE [KEY2=VALUE2 ...] -- <command> [args...]
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function parseArgs(argv) {
  const separator = argv.indexOf('--')
  if (separator === -1 || separator === argv.length - 1) {
    throw new Error('Usage: node scripts/run-with-env.mjs KEY=VAL ... -- <command> [args...]')
  }
  const envOverrides = {}
  for (const entry of argv.slice(0, separator)) {
    const eq = entry.indexOf('=')
    if (eq <= 0) {
      throw new Error(`Invalid environment assignment "${entry}" (expected KEY=VALUE)`)
    }
    envOverrides[entry.slice(0, eq)] = entry.slice(eq + 1)
  }
  const [command, ...args] = argv.slice(separator + 1)
  return { envOverrides, command, args }
}

function resolveCommand(command) {
  if (command === 'npm' || command === 'npx') {
    return process.platform === 'win32' ? `${command}.cmd` : command
  }
  const binDir = join(REPO_ROOT, 'node_modules', '.bin')
  const candidate = process.platform === 'win32' ? join(binDir, `${command}.cmd`) : join(binDir, command)
  if (existsSync(candidate)) return candidate
  return command
}

const { envOverrides, command, args } = parseArgs(process.argv.slice(2))
const resolved = resolveCommand(command)
const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)

const child = spawn(resolved, args, {
  stdio: 'inherit',
  shell: useShell,
  env: {
    ...process.env,
    ...envOverrides,
  },
})

child.on('error', (error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 1)
})
