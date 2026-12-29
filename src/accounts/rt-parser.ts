/**
 * Refresh Token 用户输入解析（纯函数，无 IO 依赖）。
 */
import { isRecord } from '../core/guards.js'

function readRefreshTokenField(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const nested = isRecord(value.token) ? value.token : undefined
  for (const candidate of [value.refresh_token, value.refreshToken, nested?.refresh_token, nested?.refreshToken]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return undefined
}

/**
 * 从用户输入提取 refresh_token：支持裸 token 字符串、`refresh_token=...` 键值行，
 * 以及包含 `refresh_token` / `refreshToken`（含嵌套 `token.{...}`）的 JSON 文本。
 */
export function extractRefreshTokenInput(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('请输入有效的 refresh_token')
  if (trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new Error('JSON 格式不合法，无法解析 refresh_token')
    }
    const token = readRefreshTokenField(parsed)
    if (!token) throw new Error('JSON 中未找到 refresh_token 字段')
    return token
  }
  const kvMatch = /^refresh_token\s*[:=]\s*["']?([^\s"']+)["']?$/i.exec(trimmed)
  const candidate = kvMatch?.[1] ?? trimmed
  if (/\s/.test(candidate) || candidate.length < 8) {
    throw new Error('refresh_token 格式不合法（请粘贴纯 token 或完整 JSON）')
  }
  return candidate
}
