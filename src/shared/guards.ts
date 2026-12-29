/**
 * 零 Node 依赖的基础运行时类型守卫与通用微工具（Host 与 Web Client 共用）。
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

/** 仅接受非负安全整数（或纯十进制整数字符串），拒绝小数与负数。 */
export function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return undefined
    const parsed = Number(trimmed)
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
  }
  return undefined
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function accountKeyOf(account?: { readonly id?: string; readonly revision?: number }): string {
  return `${account?.id ?? ''}:${account?.revision ?? 0}`
}
