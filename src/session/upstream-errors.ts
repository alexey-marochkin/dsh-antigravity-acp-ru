/**
 * `agy acp` 回合错误码与伪正文上游错误通告分类器（纯函数，无 IO）。
 *
 * `agy acp` 的 `sendStepUpdatesForGen` 会以 `\n⚠ %s\n` 正文 + `stopReason: "end_turn"`
 * 透出上游错误通告；本模块将其结构化映射为 DSH `LlmFailure`，避免误判为成功回复或令 `/goal` 空转。
 */
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import { AGY_TURN_ERROR, AGY_TURN_UNEXPECTED, readErrorCode } from '../core/errors.js'
import { redactSensitiveText } from '../runtime/redact.js'
import { asRecord } from '../shared/guards.js'

export { AGY_TURN_ERROR, AGY_TURN_UNEXPECTED }

export function isModelNotFoundErrorText(text: string): boolean {
  return /unknown model key\s+\S+\s*:\s*model not found|Unknown model ID\b/i.test(text)
}

function clipNoticeDetail(raw: string): string {
  const trimmed = redactSensitiveText(raw.trim())
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed
}

// #32/#33：必须明确说耗尽的是额度或积分。不能把「Resource has been exhausted」
// 和后面的举例「(e.g. check quota)」跨短语拼成额度耗尽，带状态前缀和裸通告使用同一规则。
function isQuotaExhaustion(detail: string): boolean {
  const normalized = detail.replace(/[ \t]+/g, ' ')
  // Краткосрочный лимит частоты тоже может называться «quota» в сообщении сервера.
  if (/\brate[ _-]limit|\bper[ _-](?:minute|second)|\b(?:rpm|tpm|rps|tps)\b/i.test(normalized)) return false
  return (
    /\b(?:quota(?: limit)?|usage limit|ai credits?(?: balance)?) (?:has been |have been |is |are )?(?:reached|exhausted|exceeded|empty|depleted|too low)\b/i.test(
      normalized,
    ) ||
    /(?<!(?:\bnot|\bnever|n['’]t) (?:yet )?)\b(?:reached|exhausted|exceeded|out of) (?:your |the )?(?:model |individual |prepaid )?(?:quota|usage limit|ai credits?)\b/i.test(
      normalized,
    )
  )
}

/** Проверяет отказ ACP или уже классифицированный LlmFailure. Один HTTP 429, как и
 * RESOURCE_EXHAUSTED с предложением проверить квоту, не доказывает её исчерпание. */
export function isQuotaExhaustedError(error: unknown): boolean {
  const value = asRecord(error)
  if (!value) return false
  const failure = asRecord(value.failure) ?? value
  const code = readErrorCode(value)
  if (failure.status !== undefined && failure.status !== 429) return false
  if (code === AGY_TURN_ERROR.QUOTA) return true
  if (code !== AGY_TURN_ERROR.REFUSED && code !== undefined) return false
  const rpc = asRecord(failure.jsonRpc)
  const message = typeof rpc?.message === 'string' ? rpc.message : failure.message
  if (typeof message !== 'string' || !isQuotaExhaustion(message)) return false
  return (
    failure.status === 429 ||
    rpc?.code === 429 ||
    failure.code === 429 ||
    /(?:^|:\s*|\b(?:HTTP|status|code)[\s:=]+)429\b/i.test(message)
  )
}

/** Распознаёт целое уведомление без полезного текста и без вызовов инструментов на этом шаге. */
export function isQuotaExhaustedNotice(text: string, toolCallSeen = false): boolean {
  return classifyUpstreamErrorNotice(text, toolCallSeen)?.code === AGY_TURN_ERROR.QUOTA
}

const RESOURCE_HINT = 'Это не обязательно означает исчерпание квоты. Проверьте остаток и доступность сервиса.'

/**
 * 识别 `agy acp` 的 `sendStepUpdatesForGen` 以 `\n⚠ %s\n` 正文 + `stopReason: "end_turn"`
 * 透出的上游错误通告，返回结构化 `LlmFailure`：
 * - 额度/积分耗尽类通告统一归类到 DSH 标准 `QUOTA` 码（不触发默认重试，且立刻经 `agent/error` disarm `/goal`）；
 * - 验证、封禁/账单、模型不可用、执行器报错、高流量过载及标准 `STATUS (code NNN):` 通告归类到 `AGY_UPSTREAM_ERROR_NOTICE`。
 */
export function classifyUpstreamErrorNotice(text: string, toolCallSeen: boolean): LlmFailure | undefined {
  if (toolCallSeen) return undefined
  if (/^\s*⚠\s*Verification Required\s*$/i.test(text)) {
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message:
        'Google требует подтверждения аккаунта (Verification Required). Обновите квоту в настройках и пройдите проверку по ссылке в браузере.',
    }
  }
  const fiveHourMatch = /^\s*⚠\s*(5-hour\s+(?:third-party\s+)?usage\s+limit\s+reached[^\n]*?)\s*$/i.exec(text)
  if (fiveHourMatch !== null) {
    const detail = clipNoticeDetail(fiveHourMatch[1] ?? '')
    return {
      code: AGY_TURN_ERROR.QUOTA,
      message: `Для модели исчерпан лимит за 5 часов: ${detail}. Дождитесь сброса квоты или выберите другую модель.`,
    }
  }
  const warning = /^⚠[ \t]*([^\r\n]+)$/.exec(text.trim())?.[1]
  const statusMatch = warning?.match(/^([A-Z][A-Z0-9_]*)\s+\(code\s+(\d{3})\)\s*:\s*(.*)$/)
  if (statusMatch) {
    const [, status, code, rawDetail = ''] = statusMatch
    const isQuota =
      code === '429' &&
      (status === 'QUOTA_EXHAUSTED' || (status === 'RESOURCE_EXHAUSTED' && isQuotaExhaustion(rawDetail)))
    const detail = clipNoticeDetail(rawDetail)
    return {
      code: isQuota ? AGY_TURN_ERROR.QUOTA : AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      ...(code === '429' ? { status: 429 } : {}),
      message:
        `Antigravity завершил запрос без ответа: ${status} (HTTP ${code}): ${detail} ` +
        (code === '429' && !isQuota ? RESOURCE_HINT : 'Проверьте сообщение сервиса.'),
    }
  }
  if (/^\s*⚠?\s*The requested model was not found,\s*or your project does not have access to it\.?\s*$/i.test(text)) {
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message:
        'Модель недоступна для аккаунта или проекта. Обновите каталог или выберите другую модель. (The requested model was not found, or your project does not have access to it.)',
    }
  }
  if (warning && /^(?:your |this |the )?account (?:has been |is )?(?:suspended|disabled)\b/i.test(warning)) {
    const detail = clipNoticeDetail(warning)
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message: `Сервис сообщил о приостановке аккаунта: ${detail}. Проверьте его статус.`,
    }
  }
  const executorMatch = /^\s*⚠\s+agent executor error\s*:\s*([^\n]+?)\s*$/i.exec(text)
  if (executorMatch !== null) {
    const rawDetail = executorMatch[1] ?? ''
    const detail = clipNoticeDetail(rawDetail)
    if (isModelNotFoundErrorText(rawDetail)) {
      return {
        code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
        message: `Процесс ACP не нашёл модель в каталоге: ${detail}. Обновите каталог и проверьте выбранную модель.`,
      }
    }
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message: `Вместо ответа Antigravity вернул ошибку выполнения: ${detail}`,
    }
  }
  if (warning && isQuotaExhaustion(warning)) {
    const detail = clipNoticeDetail(warning)
    return {
      code: AGY_TURN_ERROR.QUOTA,
      message: `Квота аккаунта или модели исчерпана: ${detail}. Дождитесь сброса квоты или смените модель.`,
    }
  }
  if (warning && /^Resource has been exhausted\b/i.test(warning)) {
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message: `Antigravity сообщил о нехватке ресурсов: ${clipNoticeDetail(warning)}. ${RESOURCE_HINT}`,
    }
  }
  // 单行 `⚠ ...` 高流量/服务过载通告
  const overloadMatch =
    /^\s*⚠\s+([^\n]*(?:experiencing\s+high\s+traffic|temporarily\s+unavailable|servers?\s+(?:are\s+)?overloaded)[^\n]*?)\s*$/i.exec(
      text,
    )
  if (overloadMatch !== null) {
    const detail = clipNoticeDetail(overloadMatch[1] ?? '')
    return {
      code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE,
      message: `Сервис перегружен: ${detail}. Повторите попытку позже.`,
    }
  }
  return undefined
}

export function describeUpstreamErrorNotice(text: string, toolCallSeen: boolean): string | undefined {
  return classifyUpstreamErrorNotice(text, toolCallSeen)?.message
}

/** 单行 `⚠ …` 通告缓冲上限：超出即判定为正常回复并立即透传流式文本。 */
const MAX_SINGLE_LINE_WARNING_BUFFER_CHARS = 1024

/**
 * 判断本步迄今累积的文本是否仍可能是一条单行 `⚠ …` 上游错误通告。
 *
 * 用于在 `end_turn` 结算前轻量暂缓可疑的 `⚠` 单行碎片：
 * - 首非空字符不是 `⚠` 的普通正文立即返回 `false`（零流式延迟）；
 * - 出现第二行非空正文或超长时立即返回 `false` 并透传；
 * - 确认是错误通告后丢弃暂缓文本，避免错误被写入正式对话历史。
 */
export function couldBeSingleLineWarningNotice(text: string): boolean {
  if (text.length > MAX_SINGLE_LINE_WARNING_BUFFER_CHARS) return false
  const trimmedStart = text.trimStart()
  if (trimmedStart.length === 0) return true
  if (!trimmedStart.startsWith('⚠')) return false
  const afterMark = trimmedStart.slice(1).replace(/^[ \t]*\r?\n?[ \t]*/, '')
  const nlIdx = afterMark.search(/[\r\n]/)
  if (nlIdx === -1) return true
  return afterMark.slice(nlIdx + 1).trim().length === 0
}
