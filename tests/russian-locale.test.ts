import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import ruLocale from '../locale/ru.json' with { type: 'json' }
import {
  CLIENT_LOCALE_EN,
  CLIENT_LOCALE_NS,
  CLIENT_LOCALE_RU,
  CLIENT_LOCALE_ZH,
  type ClientLocaleServiceLike,
  createStaticTranslator,
  registerClientLocales,
  resolveClientTranslator,
  resolveLocalizedError,
  resolveLocalizedMessage,
  resolveProviderUiMessages,
} from '../src/client/i18n.js'
import { QUOTA_PILL_PLACEMENTS, QUOTA_PILL_STYLES } from '../src/shared/rpc-contract.js'

// Имитируем отсутствие словаря на хосте до регистрации клиентского модуля.
function localeFor(active: string): ClientLocaleServiceLike {
  return {
    getSnapshot: () => ({ active, revision: 1, locales: [] }),
    bind: () => (key: string) => key,
    subscribe: () => () => undefined,
    register: () => () => undefined,
  }
}

describe('Русский интерфейс Antigravity ACP', () => {
  it('использует русский без сервиса локализации и при частичной инициализации хоста', () => {
    expect(createStaticTranslator()('settings.tab.account')).toBe('Аккаунты')
    expect(resolveProviderUiMessages().settings).toBe('Настройки')
    expect(resolveClientTranslator({} as ClientLocaleServiceLike)('settings.tab.models')).toBe('Модели')
  })

  it('содержит описание и локальную страницу подробностей для менеджера плагинов', () => {
    expect(ruLocale.meta.title).toBe('Antigravity ACP')
    expect(ruLocale.meta.description).toContain('Настройки')
    expect(ruLocale.meta.detail).toBe('docs/DETAIL.ru.md')
    expect(existsSync(new URL(`../${ruLocale.meta.detail}`, import.meta.url))).toBe(true)
  })

  it('регистрирует и освобождает три словаря под именем пакета DevOS', () => {
    const dispose = vi.fn()
    const register = vi.fn(() => dispose)
    const release = registerClientLocales({ ...localeFor('ru'), register })
    expect(CLIENT_LOCALE_NS).toBe('@devos-dsh/dsh-antigravity-acp-ru')
    expect(register).toHaveBeenCalledWith(CLIENT_LOCALE_NS, 'ru', CLIENT_LOCALE_RU)
    expect(register).toHaveBeenCalledWith(CLIENT_LOCALE_NS, 'en', CLIENT_LOCALE_EN)
    expect(register).toHaveBeenCalledWith(CLIENT_LOCALE_NS, 'zh', CLIENT_LOCALE_ZH)
    release()
    expect(dispose).toHaveBeenCalledTimes(3)
  })

  it('переводит строки интерфейса, сохраняя технические сокращения, URL, JSON, знаки и название продукта', () => {
    const technical = [
      'settings.pageTitle',
      'advanced.modelQuotaMode.acp',
      'advanced.modelQuotaMode.cli',
      'accounts.gatewayUrlPlaceholder',
      'accounts.gatewayJsonPlaceholder',
      'quota.separator',
      'error.withDetail',
    ]
    expect(CLIENT_LOCALE_RU['advanced.modelQuotaMode.acp']).toBe('ACP')
    expect(CLIENT_LOCALE_RU['advanced.modelQuotaMode.cli']).toBe('CLI')
    for (const [key, value] of Object.entries(CLIENT_LOCALE_RU)) {
      expect(value, key).not.toMatch(/\p{Script=Han}/u)
      if (technical.includes(key)) expect(value, key).toBe(CLIENT_LOCALE_EN[key])
      else expect(value, key).toMatch(/[а-яё]/iu)
    }
  })

  it('содержит все явные ключи t() и сообщения RPC из исходников', () => {
    const missing = new Set<string>()
    const files = readdirSync(new URL('../src/', import.meta.url), { recursive: true, withFileTypes: true })
    for (const file of files) {
      if (!file.isFile() || !/\.tsx?$/.test(file.name)) continue
      const source = readFileSync(join(file.parentPath, file.name), 'utf8')
      for (const match of source.matchAll(/\bt\(\s*['"]([\w.-]+)['"]|['"](rpc\.\w+\.\w+)['"]/g)) {
        const key = match[1] ?? match[2]!
        if (!Object.hasOwn(CLIENT_LOCALE_RU, key)) missing.add(`${file.name}: ${key}`)
      }
    }
    expect([...missing]).toEqual([])
  })

  it.each(['ru', 'ru-RU', 'RU-ru'])('подставляет подписи DSH и dsh-provider-ui для %s', (tag) => {
    const locale = localeFor(tag)
    const t = resolveClientTranslator(locale)
    expect(t('models.refresh')).toBe('Обновить каталог')
    expect(t('modelMenu.accountsTitle')).toBe('Сменить аккаунт')
    expect(t('accounts.actions', { name: 'Work' })).toBe('Действия с аккаунтом «Work»')
    expect(t('accounts.hostGatewayDetected', { host: 'gateway.example' })).toContain('gateway.example')
    const ui = resolveProviderUiMessages(locale)
    expect(ui.settings).toBe('Настройки')
    expect(ui.enabledOnly).toBe('Только включённые')
    expect(ui.retry).toBe('Повторить')
    for (const [key, value] of Object.entries(ui)) expect(value, key).toMatch(/[а-яё]/iu)
  })

  it('выбирает язык в момент вызова, не подменяет en и zh русским', () => {
    let active = 'ru-RU'
    const t = resolveClientTranslator({
      ...localeFor(active),
      getSnapshot: () => ({ active, revision: 1, locales: [] }),
    })
    expect(t('settings.tab.models')).toBe('Модели')
    active = 'en-US'
    expect(t('settings.tab.models')).toBe('Models')
    active = 'zh-CN'
    expect(t('settings.tab.models')).toBe('模型')
  })

  it('не применяет параметры шаблона повторно к данным пользователя', () => {
    const bind = () => (key: string) => CLIENT_LOCALE_RU[key] ?? key
    const t = resolveClientTranslator({ ...localeFor('ru'), bind })
    expect(t('accounts.actions', { name: 'Профиль {name}' })).toBe('Действия с аккаунтом «Профиль {name}»')
    expect(t('quota.resetHourMin', { h: 12, m: 34 })).toMatch(/12.+34/)
  })

  it('поддерживает все варианты плашки и параметры автоматического переключения', () => {
    const t = createStaticTranslator('ru')
    for (const [setting, choices] of [
      ['quotaPillPlacement', QUOTA_PILL_PLACEMENTS],
      ['quotaPillStyle', QUOTA_PILL_STYLES],
    ] as const) {
      expect(t(`advanced.${setting}.label`)).toMatch(/плашки квоты/)
      for (const choice of choices) {
        expect(t(`advanced.${setting}.${choice}`)).toMatch(/[а-яё]/iu)
        expect(t(`advanced.${setting}.desc.${choice}`)).toMatch(/[а-яё]/iu)
      }
    }
    expect(t('advanced.autoSwitchAccountOnQuota.label')).toMatch(/исчерпании квоты/)
    expect(t('advanced.autoSwitchAccountOnQuota.desc')).toContain('429')
    expect(t('accounts.numbered', { number: 2 })).toBe('Аккаунт 2')
  })

  it('переводит ключи RPC, сохраняя параметры и неизвестную диагностику хоста', () => {
    const t = createStaticTranslator('ru')
    expect(resolveLocalizedMessage(t, { messageKey: 'rpc.accounts.removed', messageParams: { name: 'Work' } })).toBe(
      'Аккаунт «Work» удалён.',
    )
    expect(resolveLocalizedMessage(t, { messageKey: 'rpc.quota.gatewayUnsupported' })).toContain('шлюз')
    expect(resolveLocalizedMessage(t, { messageKey: 'rpc.models.noAccount' })).toContain('Аккаунты')
    expect(resolveLocalizedMessage(t, { messageKey: 'rpc.future', message: 'raw status' })).toBe('raw status')
    expect(resolveLocalizedMessage(t, undefined, 'Ошибка')).toBe('Ошибка')
  })

  it('сопоставляет все сообщения об ошибках хоста, в том числе с параметром внутри строки', () => {
    const ru = createStaticTranslator('ru')
    const zh = createStaticTranslator('zh')
    const params = { value: '42' }
    for (const key of Object.keys(CLIENT_LOCALE_ZH)) {
      if (!key.startsWith('error.') || key === 'error.withDetail') continue
      expect(resolveLocalizedError(ru, zh(key, params)), key).toBe(ru(key, params))
    }
  })

  it('узнаёт ошибки без messageKey и сохраняет код завершения и детали CLI', () => {
    const t = createStaticTranslator('ru')
    expect(resolveLocalizedError(t, new Error('网关配置不是合法的 JSON 格式'))).toBe(
      'Проверьте синтаксис JSON в настройках шлюза.',
    )
    expect(resolveLocalizedError(t, 'JSON 中未找到 refresh_token 字段')).toBe('В JSON нет поля refresh_token.')
    expect(
      resolveLocalizedMessage(t, { message: '当前账号未登录或登录已失效，请重新登录 Antigravity 账号' }),
    ).toContain('Войдите в Antigravity заново')
    expect(resolveLocalizedError(t, 'agy usage 退出码 2：HTTP 503: service unavailable')).toBe(
      'Команда agy usage завершилась с кодом 2: HTTP 503: service unavailable',
    )
    expect(resolveLocalizedError(t, '官方 agy 登录失败（退出码 7）')).toBe('Не удалось войти через agy (код 7)')
    expect(resolveLocalizedError(t, '下载失败：HTTP 502')).toBe('Не удалось скачать файл: HTTP 502')
    expect(resolveLocalizedError(createStaticTranslator('en'), '账号不存在或已删除')).toBe(
      'The account does not exist or has been deleted.',
    )
    expect(resolveLocalizedError(t, 'Vendor: 未知原始信息')).toBe('Vendor: 未知原始信息')
  })
})
