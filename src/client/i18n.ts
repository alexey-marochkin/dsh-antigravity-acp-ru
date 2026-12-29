import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { UiMessages } from 'dsh-provider-ui'
import React from 'react'
import enLocale from '../../locale/en.json' with { type: 'json' }
import ruLocale from '../../locale/ru.json' with { type: 'json' }
import zhLocale from '../../locale/zh.json' with { type: 'json' }
import { errorMessage } from '../shared/guards.js'
import { type LocalizedMessageFields, PACKAGE_NAME } from '../shared/rpc-contract.js'

export const CLIENT_LOCALE_NS = PACKAGE_NAME

export type ClientLocaleServiceLike = Pick<LocaleRuntime, 'bind' | 'subscribe' | 'getSnapshot' | 'register'>

export const CLIENT_LOCALE_RU: Record<string, string> = ruLocale.ui
export const CLIENT_LOCALE_ZH: Record<string, string> = zhLocale.ui
export const CLIENT_LOCALE_EN: Record<string, string> = enLocale.ui

const dictionaries = { ru: CLIENT_LOCALE_RU, zh: CLIENT_LOCALE_ZH, en: CLIENT_LOCALE_EN }
export type ClientLang = keyof typeof dictionaries
export type TranslateFn = (key: string, params?: Record<string, string | number>) => string

// В отсутствие параметра оставляем его имя в тексте шаблона, как в сервисе DSH.
function formatTemplate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    params[name] === undefined ? `{${name}}` : String(params[name]),
  )
}

// Без сервиса локализации используем русский словарь этой редакции плагина.
export function createStaticTranslator(lang: ClientLang = 'ru'): TranslateFn {
  const dict = dictionaries[lang]
  return (key, params) => formatTemplate(dict[key] ?? CLIENT_LOCALE_EN[key] ?? key, params)
}

// В части ответов Host ещё нет messageKey. Индексируем исходные сообщения upstream и проверки DevOS.
const hostMessageKeys = new Map<string, string>()
const hostTemplates: Array<{ key: string; prefix: string; suffix: string }> = []
for (const [key, text] of Object.entries(CLIENT_LOCALE_ZH)) {
  if (key.startsWith('error.') && text.includes('{value}')) {
    const [prefix, suffix] = text.split('{value}')
    hostTemplates.push({ key, prefix: prefix!, suffix: suffix! })
  } else if (/^(error|rpc|remote)\./.test(key) && !/\{\w+\}/.test(text)) {
    hostMessageKeys.set(text, key)
    if (key.startsWith('error.')) hostMessageKeys.set(CLIENT_LOCALE_RU[key]!, key)
  }
}

// Код завершения, имя файла или платформы извлекаем только между известными частями шаблона.
function translateHostText(t: TranslateFn, text: string): string | undefined {
  const key = hostMessageKeys.get(text)
  if (key) return t(key)
  for (const { key, prefix, suffix } of hostTemplates) {
    if (text.startsWith(prefix) && text.endsWith(suffix)) {
      return t(key, { value: text.slice(prefix.length, text.length - suffix.length) })
    }
  }
  return undefined
}

// У CLI после заголовка может идти диагностика провайдера. Неизвестные строки оставляем как есть.
export function resolveLocalizedError(t: TranslateFn, error: unknown): string {
  const message = errorMessage(error)
  const key = hostMessageKeys.get(message)
  if (key) return t(key)
  const separator = message.indexOf('：')
  if (separator > 0) {
    const summary = translateHostText(t, message.slice(0, separator))
    if (summary) {
      const detail = message.slice(separator + 1)
      return t('error.withDetail', { summary, detail: translateHostText(t, detail) ?? detail })
    }
  }
  return translateHostText(t, message) ?? message
}

// Структурированное сообщение RPC имеет приоритет над исходным текстом хоста.
export function resolveLocalizedMessage(
  t: TranslateFn,
  payload: (LocalizedMessageFields & { message?: string }) | undefined,
  fallback?: string,
): string | undefined {
  if (payload?.messageKey) {
    const translated = t(payload.messageKey, payload.messageParams)
    if (translated && translated !== payload.messageKey) return translated
  }
  return payload?.message === undefined ? fallback : resolveLocalizedError(t, payload.message)
}

// Возвращаем общий обработчик выгрузки для всех успешно зарегистрированных словарей.
export function registerClientLocales(locale: ClientLocaleServiceLike | undefined): () => void {
  if (!locale?.register) return () => undefined
  const disposers: Array<() => void> = []
  for (const [lang, dict] of Object.entries(dictionaries)) {
    try {
      disposers.push(locale.register(CLIENT_LOCALE_NS, lang, dict))
    } catch {
      // При горячей перезагрузке прежний экземпляр ещё может владеть словарём.
    }
  }
  return () => {
    for (const dispose of disposers) dispose()
  }
}

// Передаём в dsh-provider-ui также подписи встроенных кнопок, фильтров и состояний.
export function buildProviderUiMessages(t: TranslateFn): UiMessages {
  return {
    showSecret: t('accounts.showToken'),
    hideSecret: t('accounts.hideToken'),
    copy: t('ui.copy'),
    copied: t('accounts.copied'),
    copyFailed: t('accounts.copyFailed'),
    confirm: t('ui.confirm'),
    close: t('quota.close'),
    dismiss: t('ui.dismiss'),
    save: t('ui.save'),
    discard: t('settings.discard'),
    saving: t('settings.saving'),
    unsavedChanges: t('ui.unsavedChanges'),
    refresh: t('quota.refresh'),
    refreshing: t('accounts.refreshing'),
    retry: t('ui.retry'),
    settings: t('ui.settings'),
    searchModels: t('models.searchPlaceholder'),
    noModels: t('models.empty'),
    noMatches: t('ui.noMatches'),
    clear: t('ui.clear'),
    enableAll: t('models.selectAll'),
    disableAll: t('models.selectNone'),
    enabled: t('ui.enabled'),
    enabledOnly: t('ui.enabledOnly'),
    matched: t('ui.matched'),
    stale: t('ui.stale'),
    unavailable: t('ui.unavailable'),
    disabled: t('quota.disabled'),
  }
}

// Компонентам DSH передаём полный языковой тег, включая регион.
export function resolveClientLocaleTag(locale?: ClientLocaleServiceLike): string | undefined {
  return locale?.getSnapshot?.()?.active?.trim() || undefined
}

// В React используем тег из снимка рендера. Долгоживущий клиент RPC читает язык при каждом вызове.
export function resolveClientTranslator(locale?: ClientLocaleServiceLike, snapshotTag?: string): TranslateFn {
  if (!locale?.getSnapshot) return createStaticTranslator()
  const bound = locale.bind?.(CLIENT_LOCALE_NS)
  return (key, params) => {
    const tag = (snapshotTag || resolveClientLocaleTag(locale) || 'ru').toLowerCase()
    const primary = tag.split(/[-_]/, 1)[0]
    const lang = primary === 'ru' || primary === 'zh' ? primary : 'en'
    // DSH для регионального тега может сразу вернуть en, не проверив базовый словарь ru.
    const translated = lang === 'ru' && tag !== 'ru' ? undefined : bound?.(key)
    const template =
      translated && translated !== key ? translated : (dictionaries[lang][key] ?? CLIENT_LOCALE_EN[key] ?? key)
    return formatTemplate(template, params)
  }
}

// Используем тот же переводчик при регистрации слотов и внутри компонентов.
export function resolveProviderUiMessages(locale?: ClientLocaleServiceLike): UiMessages {
  return buildProviderUiMessages(resolveClientTranslator(locale))
}

// Подписка на полный языковой тег для форматирования значений в компонентах.
export function useClientLocaleTag(locale?: ClientLocaleServiceLike): string | undefined {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => locale?.subscribe?.(onStoreChange) ?? (() => undefined),
    [locale],
  )
  const getSnapshot = React.useCallback(() => resolveClientLocaleTag(locale), [locale])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

// Обновляем мемоизированные подписи и при смене языка, и при новой ревизии словарей.
export function useClientTranslator(locale?: ClientLocaleServiceLike): TranslateFn {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => locale?.subscribe?.(onStoreChange) ?? (() => undefined),
    [locale],
  )
  const getSnapshot = React.useCallback(() => {
    const snap = locale?.getSnapshot?.()
    return `${snap?.active?.trim() || 'ru'}:${snap?.revision ?? 0}`
  }, [locale])

  const snapshotKey = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return React.useMemo(() => resolveClientTranslator(locale, snapshotKey.split(':', 1)[0]), [locale, snapshotKey])
}
