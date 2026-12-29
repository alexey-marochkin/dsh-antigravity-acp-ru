/**
 * ECMA-262 正则到 Go RE2 兼容正则的保守转写器（纯函数，无 IO）。
 *
 * `agy` 服务端使用 Go RE2 编译 MCP 工具的 JSON Schema `pattern` / `patternProperties`，
 * 任意一条不合法的 RE2 正则都会导致整轮 building toolbox 失败；无法安全表达时返回 `undefined`，
 * 由调用方降级为自然语言 description 提示。
 */

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function joinSurrogates(high: number, low: number): number {
  return 0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00)
}

function emitRe2Hex(cp: number): string {
  if (cp < 0 || cp > 0x10ffff) return ''
  return `\\x{${cp.toString(16).toUpperCase()}}`
}

function parseJsUnicodeEscape(source: string, index: number): { cp: number; end: number } | undefined {
  if (source[index] !== '\\' || source[index + 1] !== 'u') return undefined
  if (source[index + 2] === '{') {
    const close = source.indexOf('}', index + 3)
    if (close === -1 || close === index + 3) return undefined
    const hex = source.slice(index + 3, close)
    if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) return undefined
    const cp = Number.parseInt(hex, 16)
    if (!Number.isFinite(cp) || cp > 0x10ffff) return undefined
    return { cp, end: close }
  }
  const hex = source.slice(index + 2, index + 6)
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined
  return { cp: Number.parseInt(hex, 16), end: index + 5 }
}

const RE2_OUTSIDE_CLASS_LETTER_ESCAPES = new Set(['f', 'n', 'r', 't', 'v', 'd', 'D', 's', 'S', 'w', 'W', 'b', 'B'])

const RE2_INSIDE_CLASS_LETTER_ESCAPES = new Set(['f', 'n', 'r', 't', 'v', 'd', 'D', 's', 'S', 'w', 'W'])

const RE2_CLASS_SHORTHAND_ESCAPES = new Set(['d', 'D', 's', 'S', 'w', 'W'])

const RE2_LETTER_CONTROL_CODES: Readonly<Record<string, number>> = {
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
}

const RE2_UNICODE_PROPERTIES = new Set([
  // Unicode General Categories
  'L',
  'Lu',
  'Ll',
  'Lt',
  'Lm',
  'Lo',
  'M',
  'Mn',
  'Mc',
  'Me',
  'N',
  'Nd',
  'Nl',
  'No',
  'P',
  'Pc',
  'Pd',
  'Ps',
  'Pe',
  'Pi',
  'Pf',
  'Po',
  'S',
  'Sm',
  'Sc',
  'Sk',
  'So',
  'Z',
  'Zs',
  'Zl',
  'Zp',
  'C',
  'Cc',
  'Cf',
  'Cs',
  'Co',
  'Cn',
  // Common Unicode Scripts supported by Go RE2 (unicode.Scripts)
  'Latin',
  'Han',
  'Hiragana',
  'Katakana',
  'Hangul',
  'Cyrillic',
  'Greek',
  'Arabic',
  'Hebrew',
  'Devanagari',
  'Thai',
  'Common',
  'Inherited',
  'Armenian',
  'Bengali',
  'Bopomofo',
  'Braille',
  'Canadian_Aboriginal',
  'Cherokee',
  'Coptic',
  'Ethiopic',
  'Georgian',
  'Gujarati',
  'Gurmukhi',
  'Kannada',
  'Khmer',
  'Lao',
  'Malayalam',
  'Mongolian',
  'Myanmar',
  'Ogham',
  'Oriya',
  'Runic',
  'Sinhala',
  'Syriac',
  'Tamil',
  'Telugu',
  'Thaana',
  'Tibetan',
  'Yi',
])

const RE2_POSIX_CLASSES = new Set([
  'alnum',
  'alpha',
  'ascii',
  'blank',
  'cntrl',
  'digit',
  'graph',
  'lower',
  'print',
  'punct',
  'space',
  'upper',
  'word',
  'xdigit',
])

const RE2_MAX_REPEAT = 1000

/**
 * 校验源正则在 JS 引擎下具备基本合法结构：
 * - 优先使用 `'u'` 标志校验，确保 `\u{1F600}` / `[\u{1F600}-\u{1F64F}]` / `\p{L}` 按 Unicode 语义解析；
 * - 若 `'u'` 校验失败，且源码不包含 Unicode 专属的 `\u{...}`，再回退无 `'u'` 校验以兼容 Go RE2 原生 `\p{Han}`、`\x{42}` 与传统正则。
 */
function isSyntacticallyValidRegex(source: string): boolean {
  try {
    new RegExp(source, 'u')
    return true
  } catch {
    if (source.includes('\\u{')) return false
    try {
      new RegExp(source)
      return true
    } catch {
      return false
    }
  }
}

/**
 * 将 ECMA-262 正则改写为 Go RE2 兼容正则；无法安全表达时返回 `undefined`。
 */
export function sanitizeRe2Pattern(source: string): string | undefined {
  if (typeof source !== 'string') return undefined
  if (!isSyntacticallyValidRegex(source)) return undefined

  let out = ''
  const charClass: {
    active: boolean
    first: boolean
    lastToken: 'none' | 'char' | 'shorthand' | 'range'
    lastCp: number | undefined
    pendingDash: boolean
    dashLeftShorthand: boolean
    dashStartCp: number | undefined
  } = {
    active: false,
    first: false,
    lastToken: 'none',
    lastCp: undefined,
    pendingDash: false,
    dashLeftShorthand: false,
    dashStartCp: undefined,
  }
  let parenDepth = 0

  const pushCharClassToken = (kind: 'char' | 'shorthand', cp?: number): boolean => {
    charClass.first = false
    if (charClass.pendingDash) {
      if (charClass.dashLeftShorthand || kind === 'shorthand') return false
      if (charClass.dashStartCp !== undefined && cp !== undefined && charClass.dashStartCp > cp) {
        return false
      }
      charClass.pendingDash = false
      charClass.dashLeftShorthand = false
      charClass.dashStartCp = undefined
      charClass.lastToken = 'range'
      charClass.lastCp = undefined
      return true
    }
    charClass.lastToken = kind
    charClass.lastCp = kind === 'char' ? cp : undefined
    return true
  }

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!

    // 处理原始 UTF-16 代理对
    const code = source.charCodeAt(i)
    if (isHighSurrogate(code) && i + 1 < source.length) {
      const nextEsc = parseJsUnicodeEscape(source, i + 1)
      if (nextEsc && isLowSurrogate(nextEsc.cp)) {
        const joined = joinSurrogates(code, nextEsc.cp)
        if (charClass.active && !pushCharClassToken('char', joined)) return undefined
        out += emitRe2Hex(joined)
        i = nextEsc.end
        continue
      }
      const nextCode = source.charCodeAt(i + 1)
      if (isLowSurrogate(nextCode)) {
        const joined = joinSurrogates(code, nextCode)
        if (charClass.active && !pushCharClassToken('char', joined)) return undefined
        out += emitRe2Hex(joined)
        i += 1
        continue
      }
      return undefined
    }
    if (isLowSurrogate(code)) return undefined

    if (ch === '\\') {
      if (i + 1 >= source.length) return undefined
      const next = source[i + 1]!

      // JS \uXXXX / \u{XXXXX} -> RE2 \x{XXXX}
      if (next === 'u') {
        const parsed = parseJsUnicodeEscape(source, i)
        if (!parsed) return undefined
        if (isHighSurrogate(parsed.cp)) {
          const after = parsed.end + 1
          const nextEsc = parseJsUnicodeEscape(source, after)
          if (nextEsc && isLowSurrogate(nextEsc.cp)) {
            const joined = joinSurrogates(parsed.cp, nextEsc.cp)
            if (charClass.active && !pushCharClassToken('char', joined)) return undefined
            out += emitRe2Hex(joined)
            i = nextEsc.end
            continue
          }
          if (after < source.length && isLowSurrogate(source.charCodeAt(after))) {
            const joined = joinSurrogates(parsed.cp, source.charCodeAt(after))
            if (charClass.active && !pushCharClassToken('char', joined)) return undefined
            out += emitRe2Hex(joined)
            i = after
            continue
          }
          return undefined
        }
        if (isLowSurrogate(parsed.cp)) return undefined
        if (charClass.active && !pushCharClassToken('char', parsed.cp)) return undefined
        out += emitRe2Hex(parsed.cp)
        i = parsed.end
        continue
      }

      // 反向引用 \1-\9、命名反向引用 \k<...> 在 RE2 中均非法
      if (/^[1-9]$/.test(next)) return undefined

      // \0 后若跟数字（八进制），RE2 语义有差异
      if (next === '0') {
        if (i + 2 < source.length && /[0-7]/.test(source[i + 2]!)) return undefined
        if (charClass.active && !pushCharClassToken('char', 0)) return undefined
        out += '\\x00'
        i += 1
        continue
      }

      // 十六进制转义 \xHH 或 \x{H+}（值 <= 0x10FFFF）
      if (next === 'x') {
        if (source[i + 2] === '{') {
          const close = source.indexOf('}', i + 3)
          if (close === -1 || close === i + 3) return undefined
          const hex = source.slice(i + 3, close)
          if (!/^[0-9a-fA-F]+$/.test(hex)) return undefined
          const trimmedHex = hex.replace(/^0+/, '') || '0'
          if (trimmedHex.length > 6) return undefined
          const cp = Number.parseInt(trimmedHex, 16)
          if (!Number.isFinite(cp) || cp > 0x10ffff) return undefined
          if (charClass.active && !pushCharClassToken('char', cp)) return undefined
          out += source.slice(i, close + 1)
          i = close
          continue
        }
        const hex = source.slice(i + 2, i + 4)
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined
        const cp = Number.parseInt(hex, 16)
        if (charClass.active && !pushCharClassToken('char', cp)) return undefined
        out += source.slice(i, i + 4)
        i += 3
        continue
      }

      // Unicode 属性转义 \p{...} / \P{...}：仅放行 Go RE2 支持的 General Category 与常见 Script
      if (next === 'p' || next === 'P') {
        if (source[i + 2] !== '{') return undefined
        const close = source.indexOf('}', i + 3)
        if (close === -1) return undefined
        const prop = source.slice(i + 3, close)
        if (!RE2_UNICODE_PROPERTIES.has(prop)) return undefined
        if (charClass.active && !pushCharClassToken('shorthand')) return undefined
        out += source.slice(i, close + 1)
        i = close
        continue
      }

      // 其余 \letter 走 Go RE2 ∩ ECMA-262 严格白名单（拒绝 [\b]、\h/\e/\R/\K/\X 以及语义迥异的 \a/\A/\z/\Q/\E）
      if (/^[A-Za-z]$/.test(next)) {
        const allowed = charClass.active
          ? RE2_INSIDE_CLASS_LETTER_ESCAPES.has(next)
          : RE2_OUTSIDE_CLASS_LETTER_ESCAPES.has(next)
        if (!allowed) return undefined
        if (charClass.active) {
          const kind = RE2_CLASS_SHORTHAND_ESCAPES.has(next) ? 'shorthand' : 'char'
          const cp = kind === 'char' ? RE2_LETTER_CONTROL_CODES[next] : undefined
          if (!pushCharClassToken(kind, cp)) return undefined
        }
        out += ch + next
        i += 1
        continue
      }

      // 非字母数字转义：Go RE2 仅接受 ASCII 可打印非字母数字字符
      const nextCode = next.charCodeAt(0)
      if (nextCode < 0x20 || nextCode > 0x7e) return undefined
      if (charClass.active && !pushCharClassToken('char', nextCode)) return undefined
      out += ch + next
      i += 1
      continue
    }

    if (charClass.active) {
      if (ch === ']') {
        if (charClass.first) {
          // POSIX/RE2 中字符类开头首个 `]` 视作字面量，不闭合字符类；因此 `[]` / `[^]` 最终保持未闭合而被拒绝
          if (!pushCharClassToken('char', code)) return undefined
          out += ch
          continue
        }
        charClass.active = false
        charClass.pendingDash = false
        charClass.dashLeftShorthand = false
        charClass.dashStartCp = undefined
        charClass.lastToken = 'none'
        charClass.lastCp = undefined
        out += ch
        continue
      }
      if (ch === '[' && source[i + 1] === ':') {
        const close = source.indexOf(':]', i + 2)
        if (close !== -1) {
          const rawName = source.slice(i + 2, close)
          const name = rawName.startsWith('^') ? rawName.slice(1) : rawName
          if (!RE2_POSIX_CLASSES.has(name)) return undefined
          if (!pushCharClassToken('shorthand')) return undefined
          out += source.slice(i, close + 2)
          i = close + 1
          continue
        }
      }
      if (
        ch === '-' &&
        !charClass.pendingDash &&
        (charClass.lastToken === 'char' || charClass.lastToken === 'shorthand')
      ) {
        charClass.pendingDash = true
        charClass.dashLeftShorthand = charClass.lastToken === 'shorthand'
        charClass.dashStartCp = charClass.lastCp
        charClass.first = false
        out += ch
        continue
      }
      if (!pushCharClassToken('char', code)) return undefined
      out += ch
      continue
    }

    if (ch === '[') {
      charClass.active = true
      charClass.first = true
      charClass.lastToken = 'none'
      charClass.lastCp = undefined
      charClass.pendingDash = false
      charClass.dashLeftShorthand = false
      charClass.dashStartCp = undefined
      if (source[i + 1] === '^') {
        out += '[^'
        i += 1
        continue
      }
      out += ch
      continue
    }

    if (ch === '(') {
      parenDepth += 1
      if (source[i + 1] === '?') {
        const third = source[i + 2]
        // Lookahead / Lookbehind -> RE2 不支持
        if (third === '=' || third === '!') return undefined
        if (third === '<') {
          const fourth = source[i + 3]
          if (fourth === '=' || fourth === '!') return undefined
          // JS 命名捕获组 (?<name>...) -> RE2 (?P<name>...)
          const endName = source.indexOf('>', i + 3)
          if (endName === -1) return undefined
          const groupName = source.slice(i + 3, endName)
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(groupName)) return undefined
          out += `(?P<${groupName}>`
          i = endName
          continue
        }
      }
      out += ch
      continue
    }

    if (ch === ')') {
      parenDepth -= 1
      if (parenDepth < 0) return undefined
      out += ch
      continue
    }

    // Go RE2 量词重复上限为 1000（超出时 regexp.Compile 直接报错）
    if (ch === '{') {
      const quant = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(i))
      if (quant) {
        const min = Number(quant[1])
        if (!Number.isSafeInteger(min) || min > RE2_MAX_REPEAT) return undefined
        if (quant[2] !== undefined && quant[2].length > 0) {
          const max = Number(quant[2])
          if (!Number.isSafeInteger(max) || max > RE2_MAX_REPEAT || max < min) return undefined
        }
        out += quant[0]
        i += quant[0].length - 1
        continue
      }
    }

    out += ch
  }

  if (charClass.active || parenDepth !== 0) return undefined
  return out
}
