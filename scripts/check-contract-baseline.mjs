#!/usr/bin/env node
/**
 * 真实契约门禁基线检查脚本（纯 Node，零外部依赖）。
 *
 * 强制执行三道机械校验：
 * 1. 校验 `tests/contracts/fixtures/agy-contract-snapshot.json` 的 SHA-256 完整性签名（防手工篡改快照）；
 * 2. 若本机存在 `/root/re/agy/current/manifest.json`（且未设 `AGY_ALLOW_STALE_CONTRACT=1`），
 *    校验仓库快照的 `agyVersion` 与 `binarySha256` 与本机最新反编译基线一致；
 * 3. 若启用了基线锁定（`--lock-base <git-ref>` 或 `AGY_CONTRACT_LOCK_BASE=<git-ref>`），
 *    校验相对 `<git-ref>` 不得改动受保护的契约快照、同步脚本与契约门禁测试（除非显式 `--allow-contract-update`）。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SNAPSHOT_REL = 'tests/contracts/fixtures/agy-contract-snapshot.json'
const SNAPSHOT_PATH = join(REPO_ROOT, SNAPSHOT_REL)
const RE_MANIFEST_PATH = process.env.AGY_RE_DIR
  ? join(process.env.AGY_RE_DIR, 'manifest.json')
  : '/root/re/agy/current/manifest.json'

/** 重构期间严禁随手改动以迁就猜测实现的契约基线文件。 */
const PROTECTED_PREFIXES = ['tests/contracts/']
const PROTECTED_EXACT_PATHS = new Set([
  'tests/contract-gate.test.ts',
  'tests/contract-live.test.ts',
  'tests/manifest-compat.test.ts',
  'scripts/check-contract-baseline.mjs',
  'scripts/sync-agy-contract-fixtures.mjs',
])

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

function sha256Of(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

function isProtectedPath(relPath) {
  const normalized = relPath.replace(/\\/g, '/')
  if (PROTECTED_EXACT_PATHS.has(normalized)) return true
  return PROTECTED_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

function parseCliArgs(argv) {
  let lockBase = process.env.AGY_CONTRACT_LOCK_BASE?.trim() || ''
  let allowContractUpdate = process.env.AGY_ALLOW_CONTRACT_UPDATE === '1'
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--lock-base') {
      lockBase = argv[i + 1]?.trim() || ''
      i += 1
    } else if (arg?.startsWith('--lock-base=')) {
      lockBase = arg.slice('--lock-base='.length).trim()
    } else if (arg === '--allow-contract-update') {
      allowContractUpdate = true
    }
  }
  return { lockBase, allowContractUpdate }
}

function runGit(args) {
  const res = spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败 (exit=${String(res.status)}): ${(res.stderr ?? '').trim()}`)
  }
  return (res.stdout ?? '').trim()
}

function checkSnapshotIntegrity() {
  if (!existsSync(SNAPSHOT_PATH)) {
    throw new Error(`缺少真实契约快照 ${SNAPSHOT_REL}，请运行 npm run contract:sync 生成。`)
  }
  const envelope = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'))
  if (!envelope || typeof envelope.contentSha256 !== 'string' || !envelope.snapshot) {
    throw new Error(`契约快照格式损坏: ${SNAPSHOT_REL}`)
  }
  const actualSha = sha256Of(envelope.snapshot)
  if (actualSha !== envelope.contentSha256) {
    throw new Error(
      `契约快照完整性校验失败（疑似手工修改 ${SNAPSHOT_REL}）：expected=${envelope.contentSha256} actual=${actualSha}。\n禁止手工修改契约快照；如上游升级请运行 npm run contract:sync。`,
    )
  }
  return envelope.snapshot
}

function checkLocalReFreshness(snapshot) {
  if (process.env.CI === 'true' || process.env.AGY_ALLOW_STALE_CONTRACT === '1') return
  if (!existsSync(RE_MANIFEST_PATH)) return
  const manifest = JSON.parse(readFileSync(RE_MANIFEST_PATH, 'utf8'))
  if (manifest.version && snapshot.agyVersion !== manifest.version) {
    throw new Error(
      `本机反编译目录版本 (${manifest.version}) 与仓库契约快照 (${snapshot.agyVersion}) 不一致。\n请先运行 npm run contract:sync 更新真实契约快照，再继续开发或重构。`,
    )
  }
  if (manifest.sha256 && snapshot.binarySha256 !== manifest.sha256) {
    throw new Error(
      `本机反编译二进制 SHA-256 (${manifest.sha256}) 与仓库契约快照 (${snapshot.binarySha256}) 不一致。\n请先运行 npm run contract:sync 同步最新真实契约。`,
    )
  }
}

function checkBaselineLock(lockBase, allowContractUpdate) {
  if (!lockBase || allowContractUpdate) return
  const changed = new Set()
  const trackedDiff = runGit(['diff', '--name-only', lockBase])
  for (const line of trackedDiff.split(/\r?\n/)) {
    if (line.trim()) changed.add(line.trim())
  }
  const untracked = runGit(['ls-files', '--others', '--exclude-standard'])
  for (const line of untracked.split(/\r?\n/)) {
    if (line.trim()) changed.add(line.trim())
  }

  const violations = [...changed].filter((rel) => isProtectedPath(rel)).sort()
  if (violations.length > 0) {
    throw new Error(
      [
        `重构基线锁已拦截：相对 "${lockBase}" 修改了受保护的契约基线文件：`,
        ...violations.map((file) => `  - ${file}`),
        '重构期间禁止通过修改契约快照或契约门禁测试来迁就实现；如确实是上游升级，请单独提交并显式传入 --allow-contract-update。',
      ].join('\n'),
    )
  }
}

function main() {
  const { lockBase, allowContractUpdate } = parseCliArgs(process.argv.slice(2))
  const snapshot = checkSnapshotIntegrity()
  checkLocalReFreshness(snapshot)
  checkBaselineLock(lockBase, allowContractUpdate)
  const lockInfo = lockBase
    ? allowContractUpdate
      ? `lock=${lockBase} (override)`
      : `lock=${lockBase} (enforced)`
    : 'lock=off'
  console.log(`Contract baseline OK: agy ${snapshot.agyVersion} (${snapshot.binarySha256.slice(0, 12)}), ${lockInfo}`)
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
