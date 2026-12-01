/**
 * Проверки локализатора встроенных сообщений Host/сервера (src/client/host-message.ts):
 * - перевод только при ru/ru-RU, оригинал сохраняется для zh/en/без локали;
 * - динамические детали (коды выхода, stderr, имена методов) сохраняются в шаблоне;
 * - частые «fetch failed» переведены, неизвестные строки и унаследованные ключи не трогаются;
 * - алиас переводится только у системного аккаунта (сам локализатор не знает о типе аккаунта,
 *   поэтому перевод алиаса системного аккаунта проверяется как точная строка).
 */
import { describe, expect, it } from 'vitest'
import { createHostMessageLocalizer, localizeHostMessage } from '../src/client/host-message.js'

describe('host-message localizer', () => {
  it('переводит точные встроенные фразы при русской локали', () => {
    expect(localizeHostMessage('响应不是合法 JSON', 'ru')).toBe('Ответ не является корректным JSON')
    expect(localizeHostMessage('账号不存在或已删除', 'ru')).toBe('Аккаунт не существует или был удалён')
    expect(localizeHostMessage('未知错误', 'ru')).toBe('Неизвестная ошибка')
    expect(localizeHostMessage('额度', 'ru')).toBe('Квота')
  })

  it('сохраняет динамические детали в шаблонах', () => {
    expect(localizeHostMessage('agy /usage 退出码 1：some stderr tail', 'ru'))
      .toBe('agy /usage завершился с кодом 1: some stderr tail')
    expect(localizeHostMessage('已删除账号「Work」', 'ru')).toBe('Аккаунт «Work» удалён')
  })

  it('переводит частую сетевую ошибку fetch failed, сохраняя оригинал', () => {
    expect(localizeHostMessage('fetch failed', 'ru')).toBe('сбой сетевого запроса (fetch failed)')
    expect(localizeHostMessage('请求 loadCodeAssist 失败：fetch failed', 'ru'))
      .toBe('Ошибка запроса loadCodeAssist: сбой сетевого запроса (fetch failed)')
    expect(localizeHostMessage('请求 换发 access token 失败：fetch failed', 'ru'))
      .toBe('Не удалось обновить токен доступа: сбой сетевого запроса (fetch failed)')
    expect(localizeHostMessage('换发 access token 失败：fetch failed', 'ru'))
      .toBe('Не удалось обновить access token: сбой сетевого запроса (fetch failed)')
  })

  it('не трогает неизвестные строки и унаследованные ключи объекта', () => {
    expect(localizeHostMessage('совершенно произвольная строка', 'ru')).toBe('совершенно произвольная строка')
    expect(localizeHostMessage('constructor', 'ru')).toBe('constructor')
    expect(localizeHostMessage('hasOwnProperty', 'ru')).toBe('hasOwnProperty')
    expect(localizeHostMessage('账号 3', 'ru')).toBe('账号 3')
  })

  it('возвращает оригинал для не-русских локалей', () => {
    expect(localizeHostMessage('响应不是合法 JSON', 'zh')).toBe('响应不是合法 JSON')
    expect(localizeHostMessage('响应不是合法 JSON', 'en')).toBe('响应不是合法 JSON')
    expect(localizeHostMessage('响应不是合法 JSON', undefined)).toBe('响应不是合法 JSON')
  })

  it('переводит алиас системного аккаунта как точную встроенную строку', () => {
    expect(localizeHostMessage('主账号（系统登录）', 'ru')).toBe('Основной аккаунт (системный вход)')
  })

  it('createHostMessageLocalizer учитывает вариант ru-RU и пустые значения', () => {
    const t = createHostMessageLocalizer('ru-RU')
    expect(t('响应不是合法 JSON')).toBe('Ответ не является корректным JSON')
    expect(t(null)).toBe('')
    expect(t(undefined)).toBe('')
  })
})
