import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { writeAtomicJsonSync } from '../storage/atomic-json.js'
import type { TokenSet } from './oauth-client.js'

export const AUTH_GUARD_REL = '.dsh-auth-state.json'
export type AuthFailureKind = 'transient' | 'invalid_grant' | 'storage'
const reasons = {
  transient: 'Не удалось обновить данные входа. Повторите попытку позже.',
  invalid_grant: 'Сервер отклонил данные входа. Войдите заново в настройках Antigravity ACP.',
  storage: 'Данные входа профиля недоступны. Проверьте файлы профиля и права доступа.',
}

export class AuthFailure extends Error {
  constructor(readonly kind: AuthFailureKind) { super(reasons[kind]) }
}

interface Guard { generation: string; blocked: boolean }
const pending = new Map<string, { generation: string; promise: Promise<TokenSet> }>()
const cooldown = new Map<string, { generation: string; until: number; delay: number }>()
const rejected = new Map<string, string>()

// Записывает только поколение входа и флаг отказа, никогда не токены или текст ответа.
function save(home: string, guard: Guard): void {
  try { writeAtomicJsonSync(join(home, AUTH_GUARD_REL), guard) } catch { throw new AuthFailure('storage') }
}

// Готовит новое поколение в staging-каталоге до транзакционной публикации ручного входа.
export function initializeAuthGuard(home: string): void {
  save(home, { generation: randomUUID(), blocked: false })
}

// До первого ручного входа существующий профиль без маркера относится к поколению legacy.
export function assertRefreshAllowed(home: string, now?: number): string {
  if (!isAbsolute(home)) throw new AuthFailure('storage')
  let state: Guard
  try {
    state = JSON.parse(readFileSync(join(home, AUTH_GUARD_REL), 'utf8')) as Guard
    if (!state || typeof state.generation !== 'string' || typeof state.blocked !== 'boolean') throw new Error()
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new AuthFailure('storage')
    state = { generation: 'legacy', blocked: false }
  }
  if (state.blocked || rejected.get(home) === state.generation) throw new AuthFailure('invalid_grant')
  const pause = cooldown.get(home)
  if (now !== undefined && pause?.generation === state.generation && now < pause.until) throw new AuthFailure('transient')
  return state.generation
}

// Прерывает устаревшее обновление после ручного входа, не затрагивая новое поколение.
export function checkGeneration(home: string, generation: string): void {
  if (assertRefreshAllowed(home) !== generation) throw new AuthFailure('transient')
}

// Один сетевой запрос на поколение профиля; временные сбои дают паузу от 5 секунд до 5 минут.
export function guardedRefresh(home: string, generation: string, now: () => number, refresh: () => Promise<TokenSet>): Promise<TokenSet> {
  checkGeneration(home, generation)
  const active = pending.get(home)
  if (active?.generation === generation) return active.promise
  const pause = cooldown.get(home)
  if (pause?.generation === generation && now() < pause.until) throw new AuthFailure('transient')
  const promise = Promise.resolve().then(refresh).then(tokens => {
    checkGeneration(home, generation)
    cooldown.delete(home)
    return tokens
  }, error => {
    checkGeneration(home, generation)
    const failure = error instanceof AuthFailure ? error : new AuthFailure('transient')
    if (failure.kind === 'invalid_grant') {
      rejected.set(home, generation)
      save(home, { generation, blocked: true })
    } else if (failure.kind === 'transient') {
      const delay = Math.min(pause?.generation === generation ? 2 * pause.delay : 5000, 300_000)
      cooldown.set(home, { generation, delay, until: now() + delay })
    }
    throw failure
  }).finally(() => { if (pending.get(home)?.promise === promise) pending.delete(home) })
  pending.set(home, { generation, promise })
  return promise
}
