import { describe, expect, it } from 'vitest'
import { createStaticTranslator, registerClientLocales } from '../src/client/i18n.js'

// Сравниваем имена подстановок, а не их порядок: в переводе он может меняться.
function placeholders(value: string): string[] {
  return (value.match(/\{\w+\}/g) ?? []).sort()
}

describe('Русская локализация интерфейса', () => {
  it('регистрирует полный словарь, сохраняет подстановки и снимает регистрацию', () => {
    const dictionaries = new Map<string, Record<string, string>>()
    const dispose = registerClientLocales({
      register: (_namespace, locale, dict) => {
        dictionaries.set(locale, dict)
        return () => { dictionaries.delete(locale) }
      },
    })
    const en = dictionaries.get('en')!
    const ru = dictionaries.get('ru')!
    expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort())
    for (const [key, value] of Object.entries(ru)) {
      expect(value.trim().length, key).toBeGreaterThan(0)
      expect(value, key).not.toMatch(/\p{Script=Han}/u)
      expect(placeholders(value), key).toEqual(placeholders(en[key]!))
    }
    const t = createStaticTranslator('ru')
    expect(t('models.search')).toMatch(/поиск|найти/i)
    expect(t('quota.resetHourMin', { h: 12, m: 34 })).toMatch(/12.+34/)
    dispose()
    expect(dictionaries.size).toBe(0)
  })
})
