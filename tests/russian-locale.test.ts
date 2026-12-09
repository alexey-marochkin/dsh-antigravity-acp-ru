import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createStaticTranslator, registerClientLocales } from '../src/client/i18n.js'

// Сравниваем имена подстановок, а не их порядок: в переводе он может меняться.
function placeholders(value: string): string[] {
  return (value.match(/\{\w+\}/g) ?? []).sort()
}

function collectSourceFiles(dir: string): string[] {
  const result: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) result.push(...collectSourceFiles(full))
    else if (/\.(ts|tsx)$/.test(entry.name)) result.push(full)
  }
  return result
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

  it('не содержит китайских иероглифов в рабочих строках src/ вне словаря и legacy-матчеров', () => {
    const srcRoot = fileURLToPath(new URL('../src', import.meta.url))
    // Файлы, где китайский текст разрешён намеренно (словарь zh и таблица перевода старого хоста).
    const allowedFiles = new Set(['client/i18n.ts', 'client/host-message.ts'])
    // Точечные legacy-матчеры для обратной совместимости со старыми записями и старым хостом.
    const allowedPatterns: Record<string, RegExp[]> = {
      'accounts/manager.ts': [/\/\^\(\?:账号\|Аккаунт\|Account\)/],
      'client/settings/AccountsTab.tsx': [
        /\/\^\(\?:账号\|Аккаунт\)/,
        /const legacySuccess = \[/,
        /auth\.message\?\.includes\('ACP 登录态写入失败'\)/,
      ],
    }

    const violations: string[] = []
    for (const file of collectSourceFiles(srcRoot)) {
      const rel = relative(srcRoot, file).replace(/\\/g, '/')
      if (allowedFiles.has(rel)) continue
      const lines = readFileSync(file, 'utf8').split(/\r?\n/)
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? ''
        const trimmed = line.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
        const codePart = line.replace(/\/\/.*$/, '')
        if (!/\p{Script=Han}/u.test(codePart)) continue
        const patterns = allowedPatterns[rel] ?? []
        if (patterns.some((re) => re.test(codePart))) continue
        violations.push(`${rel}:${i + 1}: ${codePart.trim()}`)
      }
    }
    expect(violations).toEqual([])
  })
})
