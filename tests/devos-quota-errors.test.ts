import { describe, expect, it } from 'vitest'
import { AGY_LINK_ERROR, AGY_TURN_ERROR } from '../src/core/errors.js'
import { isQuotaExhaustedError, isQuotaExhaustedNotice } from '../src/session/upstream-errors.js'

describe('Отказ по квоте и временное ограничение частоты', () => {
  it.each([
    '⚠ Individual quota reached. Resets in 1h.',
    '⚠ 5-hour third-party usage limit reached.',
    '⚠ RESOURCE_EXHAUSTED (code 429): Quota exceeded',
    '⚠ RESOURCE_EXHAUSTED (code 429): Your organization is out of prepaid AI credits.',
  ])('принимает только отдельное уведомление без инструментов: %s', (text) => {
    expect(isQuotaExhaustedNotice(`\n${text}\n`)).toBe(true)
    expect(isQuotaExhaustedNotice(text, true)).toBe(false)
    expect(isQuotaExhaustedNotice(`${text}\nОбычный ответ`)).toBe(false)
    expect(isQuotaExhaustedNotice(`Цитата: ${text}`)).toBe(false)
  })

  it.each([
    'Too Many Requests',
    'Rate limit exceeded',
    'Quota exceeded for requests per minute.',
    'Rate limit exceeded: check if quota exceeded.',
    'Try again later. Resets in 5m.',
    'Resource has been exhausted (e.g. check quota).',
    'Check your quota or AI credits.',
    'You have not exhausted your quota.',
    "You haven't exhausted your quota.",
  ])('не считает неоднозначный HTTP 429 исчерпанием квоты: %s', (message) => {
    const text = `RESOURCE_EXHAUSTED (code 429): ${message}`
    expect(isQuotaExhaustedNotice(`⚠ ${text}`)).toBe(false)
    expect(isQuotaExhaustedError({ code: AGY_LINK_ERROR.AGENT_REFUSED, message: text })).toBe(false)
    expect(isQuotaExhaustedError({ code: AGY_LINK_ERROR.AGENT_REFUSED, jsonRpc: { code: 429, message } })).toBe(false)
    expect(isQuotaExhaustedError({ code: AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE, status: 429, message })).toBe(false)
  })

  it('проверяет тип отказа, код и смысл сообщения JSON-RPC либо LlmFailure', () => {
    const failure = { code: AGY_TURN_ERROR.QUOTA, message: 'Individual quota reached.' }
    expect(isQuotaExhaustedError(failure)).toBe(true)
    expect(isQuotaExhaustedError({ failure })).toBe(true)
    const message = 'ACP: RESOURCE_EXHAUSTED (code 429): Quota exceeded'
    expect(isQuotaExhaustedError({ code: AGY_LINK_ERROR.AGENT_REFUSED, message })).toBe(true)
    expect(
      isQuotaExhaustedError({ code: AGY_LINK_ERROR.AGENT_REFUSED, jsonRpc: { code: 429, message: 'Quota exceeded' } }),
    ).toBe(true)
    expect(isQuotaExhaustedError({ code: AGY_LINK_ERROR.LINK_CLOSED, message })).toBe(false)
    expect(isQuotaExhaustedError({ code: AGY_TURN_ERROR.ABORTED, message })).toBe(false)
    expect(isQuotaExhaustedError({ code: AGY_LINK_ERROR.AGENT_REFUSED, message: 'HTTP 429' })).toBe(false)
    expect(isQuotaExhaustedError({ code: AGY_LINK_ERROR.AGENT_REFUSED, message: 'Quota exceeded for item 429' })).toBe(
      false,
    )
    expect(isQuotaExhaustedError({ code: AGY_LINK_ERROR.AGENT_REFUSED, message: 'HTTP 503: Quota exceeded' })).toBe(
      false,
    )
    expect(isQuotaExhaustedError(undefined)).toBe(false)
  })
})
