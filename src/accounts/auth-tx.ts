/**
 * 账号登录 / RT 导入事务原语：
 * - 单一判别联合 `ActiveAuthOp`（统一 `starting` / `interactive` / `importing` 并发互斥与取消）；
 * - 统一的 `LoginTarget` 校验与暂存目录准备（`staging` 非空）；
 * - 统一的暂存目录原子替换、回滚与失败日志告警。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  ACP_SETTINGS_SUBPATH,
  ACP_TOKEN_SUBPATH,
  AUTH_GUARD_FILENAME,
  type CallbackListener,
} from '../auth/oauth-client.js'
import type { AgyInteractiveLoginSession } from './agy-auth-driver.js'
import {
  CLI_TOKEN_SUBPATH,
  clearIsolationUnverified,
  ensureAccountSubdirs,
  hasUpdatedIsolatedStoreFile,
  isIsolationUnverified,
  resolveEffectiveAccountDir,
  type StoreFileStat,
  snapshotIsolatedStoreFiles,
} from './isolation.js'
import { accountDirFor, isContainedDir, isValidAccountId } from './store.js'
import type { AccountRecord } from './types.js'

export interface AccountsLogger {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

export interface LoginTarget {
  readonly kind: 'add' | 'relogin'
  readonly id: string
  readonly alias?: string
  readonly staging: string
  readonly home: string
  readonly cliHome?: string
  readonly email?: string
}

export type ActiveAuthOp =
  | {
      readonly kind: 'starting'
      readonly target: LoginTarget
      readonly abort: AbortController
      cancelled: boolean
      done?: Promise<void>
    }
  | {
      readonly kind: 'interactive'
      readonly target: LoginTarget
      readonly abort: AbortController
      readonly session: AgyInteractiveLoginSession
      cancelled: boolean
      done?: Promise<void>
    }
  | {
      readonly kind: 'browser'
      readonly target: LoginTarget
      readonly abort: AbortController
      readonly listener: CallbackListener
      readonly submitManual: (raw: string) => void
      cancelled: boolean
      done?: Promise<void>
    }
  | {
      readonly kind: 'importing'
      readonly target: LoginTarget
      readonly abort: AbortController
      cancelled: boolean
      done?: Promise<void>
    }

export interface PrepareTargetOptions {
  readonly mode: 'add' | 'relogin'
  readonly id?: string
  readonly alias?: string
  readonly stagingKind: 'login' | 'rt' | 'gw'
  readonly baseDir: string
  readonly accounts: readonly AccountRecord[]
  readonly now: () => number
  readonly randomId: () => string
}

export function prepareLoginTarget(opts: PrepareTargetOptions): LoginTarget {
  if (opts.mode === 'relogin') {
    const id = opts.id?.trim() ?? ''
    const record = opts.accounts.find((row) => row.id === id)
    if (!record || !isContainedDir(opts.baseDir, record.dir)) throw new Error('账号不存在或已删除')
    const staging = join(
      opts.baseDir,
      `.staging-${opts.stagingKind}-${record.id}-${opts.now()}-${randomBytes(8).toString('hex')}`,
    )
    return {
      kind: 'relogin',
      id: record.id,
      alias: record.alias,
      staging,
      home: record.dir,
      cliHome: resolveEffectiveAccountDir(record.dir),
      email: record.email,
    }
  }
  const id = opts.randomId()
  if (!isValidAccountId(id)) throw new Error('生成的账号标识不合法')
  const home = accountDirFor(opts.baseDir, id)
  if (opts.accounts.some((row) => row.id === id) || existsSync(home) || !isContainedDir(opts.baseDir, home)) {
    throw new Error('Каталог этого аккаунта уже существует или недоступен.')
  }
  const staging = join(opts.baseDir, `.staging-${opts.stagingKind}-${id}-${randomBytes(8).toString('hex')}`)
  const alias = opts.alias?.trim().slice(0, 80) || undefined
  return { kind: 'add', id, ...(alias ? { alias } : {}), staging, home }
}

/** 取消当前认证事务（触发 `AbortController` 与交互会话终止），返回关联的完成期约（若有）。 */
export function abortAuthOp(op: ActiveAuthOp): Promise<void> | undefined {
  op.cancelled = true
  op.abort.abort()
  if (op.kind === 'interactive') {
    op.session.cancel()
  } else if (op.kind === 'browser') {
    op.listener.cancel()
  }
  return op.done
}

/**
 * 等待取消中的事务子进程在短窗口内退出后再删除暂存目录，避免子进程仍在写盘时产生 `EBUSY` 竞态；
 * 若底层驱动未响应 signal，则在超时后平滑返回，由事务自身 `finally` 收尾。
 */
export async function settleAuthOpBounded(done: Promise<void> | undefined, waitMs: number): Promise<boolean> {
  if (!done) return true
  let settled = false
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, waitMs)
    timer.unref?.()
    done.then(
      () => {
        settled = true
        clearTimeout(timer)
        resolve()
      },
      () => {
        settled = true
        clearTimeout(timer)
        resolve()
      },
    )
  })
  return settled
}

export async function removePathQuietly(path: string | undefined, log?: AccountsLogger): Promise<void> {
  if (!path) return
  try {
    await rm(path, { recursive: true, force: true })
  } catch (error) {
    log?.warn?.(`antigravity-acp: 清理账号目录失败 (${path})`, error)
  }
}

/** Каталог целиком публикуется только при добавлении. Существующую карточку не перезаписываем. */
export async function publishNewAccount(target: LoginTarget): Promise<void> {
  if (target.kind !== 'add' || existsSync(target.home)) throw new Error('Каталог этого аккаунта уже существует.')
  await rename(target.staging, target.home)
}

/** Подтверждённый кодом или через RT вход не должен открывать старые чаты другому владельцу. */
export function assertReloginOwner(target: LoginTarget, record: AccountRecord, email: string | undefined): void {
  if (!target.email || target.email.toLowerCase() !== email?.toLowerCase()) {
    throw new Error(
      'CLI не подтвердил адрес владельца карточки. Войдите с прежним адресом или добавьте отдельный аккаунт.',
    )
  }
  if (
    record.dir !== target.home ||
    record.email !== target.email ||
    resolveEffectiveAccountDir(record.dir) !== target.cliHome
  ) {
    throw new Error('Карточка изменилась во время входа. Начните вход заново.')
  }
}

/** Атомарно заменяем только новый проверенный файл входа. История, настройки и второй профиль остаются на месте. */
export function publishRelogin(
  baseDir: string,
  target: LoginTarget,
  verifiedStore?: ReadonlyMap<string, StoreFileStat>,
  options?: { publishBrowserQuota?: boolean },
): void {
  const home = target.cliHome
  if (
    !home ||
    !isContainedDir(baseDir, home) ||
    !isContainedDir(baseDir, target.home) ||
    !isContainedDir(baseDir, target.staging) ||
    resolveEffectiveAccountDir(target.staging) !== target.staging
  ) {
    throw new Error('Недопустимый каталог или файл входа CLI.')
  }
  if (verifiedStore !== undefined) {
    const current = snapshotIsolatedStoreFiles(target.staging)
    if (!current.size || hasUpdatedIsolatedStoreFile(verifiedStore, current)) {
      throw new Error('После проверки файл входа CLI изменился. Начните вход заново.')
    }
    ensureAccountSubdirs(home)
    renameSync(join(target.staging, ...CLI_TOKEN_SUBPATH), join(home, ...CLI_TOKEN_SUBPATH))
    if (isIsolationUnverified(home)) clearIsolationUnverified(home)
    if (home !== target.home && isIsolationUnverified(target.home)) clearIsolationUnverified(target.home)
  }
  if (options?.publishBrowserQuota === true) {
    const stagedToken = join(target.staging, ...ACP_TOKEN_SUBPATH)
    const stagedSettings = join(target.staging, ...ACP_SETTINGS_SUBPATH)
    const stagedGuard = join(target.staging, AUTH_GUARD_FILENAME)
    if (!existsSync(stagedToken) || !existsSync(stagedGuard)) {
      throw new Error('Не подготовлен браузерный документ квот ACP.')
    }
    const destToken = join(target.home, ...ACP_TOKEN_SUBPATH)
    mkdirSync(dirname(destToken), { recursive: true, mode: 0o700 })
    renameSync(stagedToken, destToken)
    if (existsSync(stagedSettings)) {
      renameSync(stagedSettings, join(target.home, ...ACP_SETTINGS_SUBPATH))
    }
    renameSync(stagedGuard, join(target.home, AUTH_GUARD_FILENAME))
  }
}

export function cleanupStagingDirs(baseDir: string, log?: AccountsLogger): void {
  try {
    if (!existsSync(baseDir)) return
    for (const name of readdirSync(baseDir)) {
      // Старый upstream мог оставить здесь единственную копию профиля после сбоя замены каталога.
      if (name.startsWith('.staging-') && !name.startsWith('.staging-backup-')) {
        rmSync(join(baseDir, name), { recursive: true, force: true })
      }
    }
  } catch (error) {
    log?.warn?.('antigravity-acp: 启动时清理遗留暂存目录失败', error)
  }
}
