/**
 * Node 侧基础守卫、字节统计与恒定时间令牌比对。
 */
import { timingSafeEqual } from 'node:crypto'

export { accountKeyOf, asNonNegativeInt, asRecord, errorMessage, isRecord } from '../shared/guards.js'

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * 恒定时间比对令牌；严格拒绝非字符串输入（含数组 header），避免长度/多头旁路。
 */
export function timingSafeTokenEqual(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string') return false
  const left = Buffer.from(expected, 'utf8')
  const right = Buffer.from(actual, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}
