/**
 * Google 账号拒绝分类与二次验证链接白名单提取（零 IO 纯函数）。
 */
import type { QuotaSnapshot } from '../shared/rpc-contract.js'

const VERIFICATION_CONTINUE = 'https://developers.google.com/gemini-code-assist/auth/auth_success_gemini'
const VERIFICATION_URL_RE = /https:\/\/accounts\.google\.com\/v3\/signin\/continue\?[^\s"'<>]+/g
const MAX_VERIFICATION_TEXT = 8_192

const VERIFICATION_TEXT_RE =
  /verify your account|VALIDATION_REQUIRED|verification required\.?\s*please complete verification/i
const BARE_VERIFICATION_LINE_RE = /^\s*⚠\s*Verification Required\s*$/i
const LICENSE_REFUSED_RE = /#3501\b|do not have a valid license of this product/i
const ACCOUNT_DISABLED_RE =
  /account has been disabled|disabled for (?:a )?violation|violation of (?:our )?Terms of Service|disabled this account/i

export interface AgyAccountRefusal {
  readonly kind: 'verification-required' | 'license-refused' | 'account-disabled'
  readonly code: 'verification-required' | 'request-failed'
  readonly message: string
  readonly verificationUrl?: string
}

/**
 * 从 `agy usage` 等错误报告中提取 Google 账号二次验证链接（VALIDATION_REQUIRED）。
 * 先反转义 JSON/HTML 中的 `\u0026` / `&amp;`，再执行严格白名单校验：
 * 仅接受 `https://accounts.google.com/v3/signin/continue?...` 且 `continue`
 * 参数精确指向 `developers.google.com/gemini-code-assist/auth/auth_success_gemini` 的链接，
 * 绝不透传其它来源 URL。
 */
export function extractVerificationUrl(text: string): string | undefined {
  if (typeof text !== 'string' || text.length === 0 || text.length > MAX_VERIFICATION_TEXT) return undefined
  const unescaped = text.replace(/\\u0026|&amp;/gi, '&')
  if (!VERIFICATION_TEXT_RE.test(unescaped)) return undefined
  const matches = unescaped.match(VERIFICATION_URL_RE)
  if (!matches) return undefined
  for (const raw of matches) {
    const cleaned = raw.replace(/[).,;\\]+$/, '')
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'accounts.google.com') continue
      if (parsed.pathname !== '/v3/signin/continue') continue
      if (parsed.searchParams.get('continue') !== VERIFICATION_CONTINUE) continue
      return parsed.toString()
    } catch {}
  }
  return undefined
}

/**
 * 识别官方 `agy` 明确返回的三类 Google 账号拒绝：
 * - `verification-required`（403 VALIDATION_REQUIRED，含带/不带验证链接及裸行 `⚠ Verification Required`）
 * - `license-refused`（403 #3501 无产品授权）
 * - `account-disabled`（账号访问已被 Google 停用）
 */
export function classifyAgyAccountRefusal(text: string): AgyAccountRefusal | undefined {
  if (typeof text !== 'string' || text.trim().length === 0) return undefined
  const verificationUrl = extractVerificationUrl(text)
  if (verificationUrl || VERIFICATION_TEXT_RE.test(text) || BARE_VERIFICATION_LINE_RE.test(text)) {
    return {
      kind: 'verification-required',
      code: 'verification-required',
      message: verificationUrl
        ? 'Google 要求完成账号验证后才能继续使用，请点击下方验证链接完成验证'
        : 'Google 要求完成账号验证后才能继续使用，请在浏览器中完成账号验证后重试',
      ...(verificationUrl ? { verificationUrl } : {}),
    }
  }
  if (LICENSE_REFUSED_RE.test(text)) {
    return {
      kind: 'license-refused',
      code: 'request-failed',
      message: 'Google 拒绝了该账号的 Antigravity 产品授权（403 #3501），请确认账号资格或切换其它 Google 账号',
    }
  }
  if (ACCOUNT_DISABLED_RE.test(text)) {
    return {
      kind: 'account-disabled',
      code: 'request-failed',
      message: 'Google 已停用该账号的 Antigravity 访问权限，请向 Google 提交申诉或切换其它账号',
    }
  }
  return undefined
}

/** 将结构化账号拒绝结果转换为额度错误快照。 */
export function refusalToQuotaError(
  refusal: AgyAccountRefusal,
  updatedAt: string = new Date().toISOString(),
): QuotaSnapshot {
  return {
    status: 'error',
    updatedAt,
    groups: [],
    error: {
      code: refusal.code,
      message: refusal.message,
      ...(refusal.verificationUrl ? { verificationUrl: refusal.verificationUrl } : {}),
    },
  }
}
