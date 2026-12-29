/**
 * 账号列表的持久化：统一经 `atomic-fs.ts` 原子写，严格校验目录包含性（含符号链接逃逸防护）与 schema 版本。
 */
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isRecord } from '../core/guards.js'
import { writeAtomicJsonSync } from '../storage/atomic-fs.js'
import { accountsFilePath } from './paths.js'
import type { AccountRecord } from './types.js'

const FILE_VERSION = 1

export interface AccountsFile {
  version: number
  accounts: AccountRecord[]
  activeAccountId?: string
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/

export function isValidAccountId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id) && id !== 'primary' && id !== 'system'
}

/** Не принимаем за карточку ссылку или junction, даже если она указывает на соседний аккаунт. */
export function isContainedDir(baseDir: string, dir: unknown): dir is string {
  if (typeof dir !== 'string' || !isAbsolute(dir)) return false
  let current = resolve(baseDir)
  const rel = relative(current, dir)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false
  try {
    for (const part of rel.split(sep)) {
      current = join(current, part)
      const stat = lstatSync(current, { throwIfNoEntry: false })
      if (!stat) return true
      if (!stat.isDirectory()) return false
    }
    return true
  } catch {
    return false
  }
}

export function normalizeAccounts(baseDir: string, raw: unknown): AccountRecord[] {
  const source = isRecord(raw) ? raw : {}
  const rows = Array.isArray(source.accounts) ? source.accounts : []
  const seen = new Set<string>()
  const accounts: AccountRecord[] = []
  for (const row of rows) {
    if (!isRecord(row)) continue
    const id = row.id
    if (row.system === true || !isValidAccountId(id) || seen.has(id)) continue
    const dir = row.dir
    if (!isContainedDir(baseDir, dir)) continue
    const email = typeof row.email === 'string' && row.email.trim() ? row.email.trim().slice(0, 254) : undefined
    const authKind = row.authKind === 'gateway' || row.authKind === 'oauth' ? row.authKind : undefined
    const gatewayUrl =
      typeof row.gatewayUrl === 'string' && row.gatewayUrl.trim() ? row.gatewayUrl.trim().slice(0, 2048) : undefined
    const gatewayHost =
      typeof row.gatewayHost === 'string' && row.gatewayHost.trim() ? row.gatewayHost.trim().slice(0, 255) : undefined
    const autoSyncHostConfig = typeof row.autoSyncHostConfig === 'boolean' ? row.autoSyncHostConfig : undefined
    const alias =
      typeof row.alias === 'string' && row.alias.trim()
        ? row.alias.trim().slice(0, 80)
        : (email ?? (gatewayHost ? `Gateway (${gatewayHost})` : `账号 ${accounts.length + 1}`))
    const createdAt = typeof row.createdAt === 'number' && Number.isFinite(row.createdAt) ? row.createdAt : Date.now()
    seen.add(id)
    accounts.push({
      id,
      alias,
      ...(email ? { email } : {}),
      ...(authKind ? { authKind } : {}),
      ...(gatewayUrl ? { gatewayUrl } : {}),
      ...(gatewayHost ? { gatewayHost } : {}),
      ...(autoSyncHostConfig !== undefined ? { autoSyncHostConfig } : {}),
      dir,
      createdAt,
      ...(typeof row.lastUsedAt === 'number' && Number.isFinite(row.lastUsedAt) ? { lastUsedAt: row.lastUsedAt } : {}),
    })
  }
  return accounts
}

function readAccountsFile(file: string): AccountsFile | undefined {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const parsed = JSON.parse(raw) as unknown
  if (!isRecord(parsed)) {
    throw new Error(`账号文件结构无效（不是对象）: ${file}`)
  }
  if (typeof parsed.version === 'number' && parsed.version > FILE_VERSION) {
    throw new Error(`不支持的账号文件版本 ${parsed.version}（当前仅支持 <= ${FILE_VERSION}）: ${file}`)
  }
  if (!Array.isArray(parsed.accounts)) throw new Error(`账号文件缺少 accounts 数组: ${file}`)
  return {
    version: FILE_VERSION,
    accounts: parsed.accounts as AccountRecord[],
    ...(typeof parsed.activeAccountId === 'string' ? { activeAccountId: parsed.activeAccountId } : {}),
  }
}

export function loadAccountsFile(baseDir: string): AccountsFile {
  const primary = readAccountsFile(accountsFilePath(baseDir))
  if (primary) return { ...primary, accounts: normalizeAccounts(baseDir, primary) }
  return { version: FILE_VERSION, accounts: [] }
}

export function saveAccountsFile(baseDir: string, data: AccountsFile, knownIds?: ReadonlySet<string>): void {
  const own = normalizeAccounts(baseDir, data)
  const accounts = [...own]
  if (knownIds) {
    const seen = new Set(own.map((row) => row.id))
    for (const row of loadAccountsFile(baseDir).accounts) {
      if (knownIds.has(row.id) || seen.has(row.id)) continue
      accounts.push(row)
      seen.add(row.id)
    }
  }
  const payload: AccountsFile = {
    version: FILE_VERSION,
    accounts,
    ...(data.activeAccountId ? { activeAccountId: data.activeAccountId } : {}),
  }
  writeAtomicJsonSync(accountsFilePath(baseDir), payload, 0o600)
}

export function accountDirFor(baseDir: string, id: string): string {
  return join(baseDir, id)
}
