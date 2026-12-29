/**
 * Schema 兼容性清洗（RE2 / 数组 items / $ref / allOf / oneOf / const / 装饰键）、
 * 二分水位契约保护与账号拒绝分类的单元测试。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import {
  agyTokens,
  BRIDGE_ROUTER_TOOL_NAME,
  buildRouterToolSchema,
  cutUtf8Text,
  MCP_TOOL_MAX_SHORT_NAME_LEN,
  MIN_TEXT_BYTES,
  planExposedTools,
  requiresRouterForNameSafety,
} from '../src/bridge/tool-args.js'
import { sanitizeRe2Pattern, sanitizeToolParameters, sanitizeToolSchema } from '../src/bridge/tool-schema.js'
import {
  classifyAgyAccountRefusal,
  cleanAgyConversationIds,
  extractVerificationUrl,
  fetchAgyUsage,
  maintainAgyConversations,
  parseAgyConversationsList,
} from '../src/runtime/agy-cli.js'
import { extractAntigravityTierName } from '../src/session/adapter.js'
import { extractAutoReviewMeta, matchOffloadedMediaRead, stripFileScheme } from '../src/session/permission.js'
import { buildToolResultContent, OFFLOADED_MEDIA_HINT_TEXT } from '../src/session/transcript.js'
import {
  AGY_TURN_ERROR,
  classifyUpstreamErrorNotice,
  describeUpstreamErrorNotice,
  isModelNotFoundErrorText,
  PromptTurn,
} from '../src/session/turn-runner.js'
import { linkTestDirectory, linkTestFile } from './helpers/link-test-file.js'

describe('tool-schema compatibility sanitizer', () => {
  it('rewrites JS Unicode escapes and named groups to RE2, and drops non-RE2 lookarounds/backrefs', () => {
    expect(sanitizeRe2Pattern('^[\\u4e00-\\u9fa5_a-z]+$')).toBe('^[\\x{4E00}-\\x{9FA5}_a-z]+$')
    expect(sanitizeRe2Pattern('^\\u{1F600}+$')).toBe('^\\x{1F600}+$')
    expect(sanitizeRe2Pattern('^\\uD83D\\uDE00$')).toBe('^\\x{1F600}$')
    expect(sanitizeRe2Pattern('^(?<year>\\d{4})-(?<month>\\d{2})$')).toBe('^(?P<year>\\d{4})-(?P<month>\\d{2})$')

    // Go RE2 不支持 lookahead / lookbehind / 反向引用 / \A / \z
    expect(sanitizeRe2Pattern('^(?=.*[A-Z])(?=.*\\d).{8,}$')).toBeUndefined()
    expect(sanitizeRe2Pattern('(?<=foo)bar')).toBeUndefined()
    expect(sanitizeRe2Pattern('^([a-z]+)-\\1$')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\Afoo\\z')).toBeUndefined()
  })

  it('strips decorative keywords without deleting parameters literally named title or examples', () => {
    const cleaned = sanitizeToolParameters({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'CreateNoteInput',
      type: 'object',
      examples: [{ title: 'hi' }],
      properties: {
        title: {
          type: 'string',
          title: 'Note Title Field',
          description: 'The title of the note.',
          examples: ['Meeting notes'],
        },
        examples: {
          type: 'array',
          description: 'Untyped array parameter literally named examples.',
        },
      },
      required: ['title'],
    } as ToolSchema['parameters']) as Record<string, unknown>

    expect(cleaned.$schema).toBeUndefined()
    expect(cleaned.title).toBeUndefined()
    expect(cleaned.examples).toBeUndefined()

    const props = cleaned.properties as Record<string, Record<string, unknown>>
    expect(Object.keys(props)).toEqual(['title', 'examples'])
    expect(props.title?.type).toBe('string')
    expect(props.title?.title).toBeUndefined()
    expect(props.title?.examples).toBeUndefined()
    // 缺 items 的数组应自动补齐兼容 items
    expect(props.examples?.type).toBe('array')
    expect(props.examples?.items).toEqual({
      anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'object' }, { type: 'null' }],
    })
  })

  it('expands local $ref, allOf, const, nullable anyOf, oneOf variants, prefixItems, and RE2 patterns', () => {
    const raw: ToolSchema = {
      name: 'complex_mcp_tool',
      description: 'Tool with complex JSON Schema 2020-12 constructs.',
      parameters: {
        type: 'object',
        $defs: {
          BaseItem: {
            type: 'object',
            properties: {
              id: { type: 'string', pattern: '^[\\u0041-\\u005A]+$' },
              secret: { type: 'string', pattern: '^(?=.*\\d)[a-z\\d]{6,}$' },
            },
            required: ['id'],
          },
          RecursiveNode: {
            type: 'object',
            properties: {
              next: { $ref: '#/$defs/RecursiveNode' },
            },
          },
        },
        properties: {
          item: {
            allOf: [
              { $ref: '#/$defs/BaseItem' },
              {
                type: 'object',
                properties: {
                  kind: { const: 'task' },
                },
                required: ['kind'],
              },
            ],
          },
          nullableTag: {
            anyOf: [{ type: 'string' }, { type: 'null' }],
          },
          action: {
            oneOf: [
              {
                type: 'object',
                properties: { op: { const: 'open' }, url: { type: 'string' } },
                required: ['op', 'url'],
              },
              { type: 'object', properties: { op: { const: 'close' } }, required: ['op'] },
            ],
          },
          coords: {
            type: 'array',
            prefixItems: [{ type: 'number' }, { type: 'number' }],
          },
          tree: { $ref: '#/$defs/RecursiveNode' },
        },
        required: ['item'],
      },
    }

    const sanitized = sanitizeToolSchema(raw)
    const params = sanitized.parameters as Record<string, unknown>
    expect(params.$defs).toBeUndefined()

    const props = params.properties as Record<string, Record<string, unknown>>
    const itemProps = props.item?.properties as Record<string, Record<string, unknown>>
    expect(itemProps.id?.pattern).toBe('^[\\x{41}-\\x{5A}]+$')
    // Lookahead pattern 被移除并降级到 description
    expect(itemProps.secret?.pattern).toBeUndefined()
    expect(String(itemProps.secret?.description)).toContain('pattern: ^(?=.*\\d)[a-z\\d]{6,}$')
    // const -> enum
    expect(itemProps.kind?.const).toBeUndefined()
    expect(itemProps.kind?.enum).toEqual(['task'])
    expect(props.item?.required).toEqual(['id', 'kind'])

    // nullable anyOf -> type: ['string', 'null']
    expect(props.nullableTag?.type).toEqual(['string', 'null'])
    expect(props.nullableTag?.anyOf).toBeUndefined()

    // oneOf -> anyOf + Variants: 契约提示
    expect(props.action?.oneOf).toBeUndefined()
    expect(Array.isArray(props.action?.anyOf)).toBe(true)
    expect(String(props.action?.description)).toContain('Variants:')

    // prefixItems -> items
    expect(props.coords?.prefixItems).toBeUndefined()
    expect(props.coords?.items).toEqual({ type: 'number' })

    // 递归 $ref 安全截断不死循环
    expect(props.tree?.type).toBe('object')
  })

  it('enforces strict Go RE2 rules for empty classes, escape whitelist, hex, repeat <= 1000, shorthand ranges, and unicode properties', () => {
    // 1. 空/取反空字符类在 Go RE2 非法，但首字符 `]` 闭合的 `[]a]` / `[^]a]` 合法
    expect(sanitizeRe2Pattern('[]')).toBeUndefined()
    expect(sanitizeRe2Pattern('[^]')).toBeUndefined()
    expect(sanitizeRe2Pattern('^[]$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^[^]+$')).toBeUndefined()
    expect(sanitizeRe2Pattern('[]a]')).toBe('[]a]')
    expect(sanitizeRe2Pattern('[^]a]')).toBe('[^]a]')

    // 2. \letter 严格白名单：拒绝字符类内 [\b] 与 Annex B 非法转义 \h/\e/\R/\K/\X 等
    expect(sanitizeRe2Pattern('^\\b\\w+\\B$')).toBe('^\\b\\w+\\B$')
    expect(sanitizeRe2Pattern('^[\\f\\n\\r\\t\\v\\d\\D\\s\\S\\w\\W]+$')).toBe('^[\\f\\n\\r\\t\\v\\d\\D\\s\\S\\w\\W]+$')
    expect(sanitizeRe2Pattern('[\\b]')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\h+')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\e')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\R')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\K')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\X')).toBeUndefined()
    expect(sanitizeRe2Pattern('[\\h]')).toBeUndefined()
    expect(sanitizeRe2Pattern('[\\Q]')).toBeUndefined()
    expect(sanitizeRe2Pattern('[\\E]')).toBeUndefined()

    // 3. \x 必须为 \xHH 或 \x{H+} 且 <= 0x10FFFF
    expect(sanitizeRe2Pattern('^\\x41\\x{42}\\x{10FFFF}$')).toBe('^\\x41\\x{42}\\x{10FFFF}$')
    expect(sanitizeRe2Pattern('\\x1')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\xGG')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\x{}')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\x{110000}')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\x{GGGG}')).toBeUndefined()

    // 4. 量词上限 <= 1000
    expect(sanitizeRe2Pattern('^a{1000}$')).toBe('^a{1000}$')
    expect(sanitizeRe2Pattern('^a{1,1000}$')).toBe('^a{1,1000}$')
    expect(sanitizeRe2Pattern('^a{1000,}$')).toBe('^a{1000,}$')
    expect(sanitizeRe2Pattern('^a{1001}$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^a{1,2000}$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^a{1001,}$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^a{0,1001}?$')).toBeUndefined()

    // 5. 字符类范围两端不能是字符类简写；末尾/开头字面 `-` 与转义 `\-` 保留
    expect(sanitizeRe2Pattern('[\\w-a]')).toBeUndefined()
    expect(sanitizeRe2Pattern('[a-\\d]')).toBeUndefined()
    expect(sanitizeRe2Pattern('[\\d-\\w]')).toBeUndefined()
    expect(sanitizeRe2Pattern('[\\p{L}-a]')).toBeUndefined()
    expect(sanitizeRe2Pattern('[a-\\p{L}]')).toBeUndefined()
    expect(sanitizeRe2Pattern('^[\\w-]+$')).toBe('^[\\w-]+$')
    expect(sanitizeRe2Pattern('^[-a-z0-9_]+$')).toBe('^[-a-z0-9_]+$')
    expect(sanitizeRe2Pattern('^[a-z-0]+$')).toBe('^[a-z-0]+$')
    expect(sanitizeRe2Pattern('^[\\w\\-a]+$')).toBe('^[\\w\\-a]+$')

    // 6. \p{...} / \P{...} 白名单放行 General Category 与常见 Script，拒绝 RE2 不支持的衍生属性
    expect(sanitizeRe2Pattern('^\\p{L}\\p{Lu}\\p{Nd}\\P{Cc}$')).toBe('^\\p{L}\\p{Lu}\\p{Nd}\\P{Cc}$')
    expect(
      sanitizeRe2Pattern('^\\p{Han}\\p{Latin}\\p{Hiragana}\\p{Katakana}\\p{Hangul}\\p{Common}\\p{Inherited}$'),
    ).toBe('^\\p{Han}\\p{Latin}\\p{Hiragana}\\p{Katakana}\\p{Hangul}\\p{Common}\\p{Inherited}$')
    expect(sanitizeRe2Pattern('\\p{Alphabetic}')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\p{White_Space}')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\p{ID_Start}')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\p{Emoji}')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\p{ASCII}')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\p{Assigned}')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\p{Script=Han}')).toBeUndefined()
    expect(sanitizeRe2Pattern('\\p{Bogus}')).toBeUndefined()

    // 7. u-flag 校验修复：合法 Unicode 码点区间与代理对区间被正确转写，倒序区间被拒绝
    expect(sanitizeRe2Pattern('^[\\u{1F600}-\\u{1F64F}]+$')).toBe('^[\\x{1F600}-\\x{1F64F}]+$')
    expect(sanitizeRe2Pattern('^[\\uD83D\\uDE00-\\uD83D\\uDE4F]+$')).toBe('^[\\x{1F600}-\\x{1F64F}]+$')
    expect(sanitizeRe2Pattern('^[\\u{1F64F}-\\u{1F600}]+$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^[\\u{1F600}-~]+$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^\\u{110000}$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^[\\P{Nd}\\p{L}]+$')).toBe('^[\\P{Nd}\\p{L}]+$')
  })

  it('preserves all valid keywords in allOf without overwriting outer fields and recursively merges colliding properties', () => {
    const cleaned = sanitizeToolParameters({
      type: 'object',
      properties: {
        mergedObj: {
          format: 'outer-format',
          default: { tag: 'outer' },
          allOf: [
            {
              type: 'object',
              format: 'inner-format',
              default: { tag: 'inner' },
              properties: {
                id: { type: 'string', description: 'Entity identifier' },
                score: { type: 'number', exclusiveMinimum: 0, multipleOf: 0.5 },
                tags: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
              },
              patternProperties: { '^x-': { type: 'string' } },
              dependentSchemas: { id: { required: ['score'] } },
              required: ['id'],
            },
            {
              properties: {
                id: { minLength: 4, maxLength: 32, format: 'uuid' },
                score: { exclusiveMinimum: 1, exclusiveMaximum: 100 },
                tags: { maxItems: 5 },
              },
              required: ['tags'],
            },
          ],
        },
      },
    } as ToolSchema['parameters']) as Record<string, unknown>

    const props = cleaned.properties as Record<string, Record<string, unknown>>
    const mergedObj = props.mergedObj!
    // 外层已有字段不被内层 allOf 分支覆盖
    expect(mergedObj.format).toBe('outer-format')
    expect(mergedObj.default).toEqual({ tag: 'outer' })
    expect(mergedObj.patternProperties).toEqual({ '^x-': { type: 'string' } })
    expect(mergedObj.dependentSchemas).toEqual({ id: { required: ['score'] } })
    expect(mergedObj.required).toEqual(['id', 'tags'])

    const subProps = mergedObj.properties as Record<string, Record<string, unknown>>
    // 同名属性递归合并：保留前分支 type/description 并叠加后分支约束
    expect(subProps.id).toEqual({
      type: 'string',
      description: 'Entity identifier',
      minLength: 4,
      maxLength: 32,
      format: 'uuid',
    })
    expect(subProps.score).toEqual({
      type: 'number',
      exclusiveMinimum: 1,
      exclusiveMaximum: 100,
      multipleOf: 0.5,
    })
    expect(subProps.tags).toEqual({
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 5,
      uniqueItems: true,
    })
  })

  it('handles root self-$ref, RFC 6901 URI-encoded pointers, dangling/boolean $ref cleanup, and nullable enums', () => {
    const cleaned = sanitizeToolParameters({
      type: 'object',
      $defs: {
        'User Profile': { type: 'string', format: 'email' },
        'a/b~c': { type: 'integer', minimum: 1 },
        AlwaysTrue: true,
        AlwaysFalse: false,
      },
      properties: {
        self: { $ref: '#' },
        profile: { $ref: '#/$defs/User%20Profile' },
        escaped: { $ref: '#/$defs/a~1b~0c' },
        encodedEscaped: { $ref: '#/$defs/a%7E1b%7E0c' },
        missing: { $ref: '#/$defs/DoesNotExist', description: 'Keep sibling description' },
        malformedPtr: { $ref: '#/$defs/%E0%A4%A' },
        externalRef: { $ref: 'https://example.com/schema.json', type: 'string' },
        boolTrue: { $ref: '#/$defs/AlwaysTrue' },
        boolFalse: { $ref: '#/$defs/AlwaysFalse' },
        nullableEnum: {
          anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }],
        },
        nullableEnumAlreadyHasNull: {
          oneOf: [{ type: 'string', enum: ['x', null] }, { type: 'null' }],
        },
        nullableConst: {
          anyOf: [{ const: 'fixed' }, { type: 'null' }],
        },
      },
    } as ToolSchema['parameters']) as Record<string, unknown>

    expect(cleaned.$defs).toBeUndefined()
    // 整个产物中不得残留任何悬空 $ref
    expect(JSON.stringify(cleaned)).not.toContain('"$ref"')

    const props = cleaned.properties as Record<string, Record<string, unknown>>
    expect(props.self).toEqual({})
    expect(props.profile).toEqual({ type: 'string', format: 'email' })
    expect(props.escaped).toEqual({ type: 'integer', minimum: 1 })
    expect(props.encodedEscaped).toEqual({ type: 'integer', minimum: 1 })
    expect(props.missing).toEqual({ description: 'Keep sibling description' })
    expect(props.malformedPtr).toEqual({})
    expect(props.externalRef).toEqual({ type: 'string' })
    expect(props.boolTrue?.$ref).toBeUndefined()
    expect(props.boolFalse?.$ref).toBeUndefined()

    // 可空枚举折叠必须包含 null 且不重复追加
    expect(props.nullableEnum).toEqual({ type: ['string', 'null'], enum: ['a', 'b', null] })
    expect(props.nullableEnumAlreadyHasNull).toEqual({ type: ['string', 'null'], enum: ['x', null] })
    expect(props.nullableConst).toEqual({ type: ['string', 'null'], enum: ['fixed', null] })
  })
})

describe('water-filling budget planner & contract protection', () => {
  it('computes agyTokens as ceil(utf8Bytes / 3) and drops sub-MIN_TEXT fragments', () => {
    expect(agyTokens('abc')).toBe(1)
    expect(agyTokens('abcd')).toBe(2)
    expect(agyTokens('中')).toBe(1) // 3 UTF-8 bytes = 1 token
    expect(agyTokens('中文')).toBe(2) // 6 UTF-8 bytes = 2 tokens

    // 末尾 Examples 块先剥离，不产生冗余省略号
    expect(cutUtf8Text('Run a shell command. Examples: bash("ls"), bash("pwd")', 30)).toBe('Run a shell command.')
    // 截断后低于 MIN_TEXT_BYTES 直接丢弃碎片
    expect(cutUtf8Text('A very long description that cannot fit in 16 bytes', MIN_TEXT_BYTES - 8)).toBeUndefined()
    // 原文本身短于上限时完整保留
    expect(cutUtf8Text('Task id.', 12)).toBe('Task id.')
  })

  it('compacts descriptions via fixed step caps to fit tight budgets and routes overflow to dsh_call_tool', () => {
    const tools: ToolSchema[] = [
      {
        name: 'bash',
        description: 'Run a shell command.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to execute.' },
          },
          required: ['command'],
        },
      },
      ...Array.from({ length: 30 }, (_, i) => ({
        name: `helper_${i}`,
        description: `Helper tool ${i} description. `.repeat(10),
        parameters: {
          type: 'object',
          properties: {
            input: { type: 'string', description: `Detailed input parameter explanation ${i}. `.repeat(12) },
          },
          required: ['input'],
        },
      })),
    ]

    const plan = planExposedTools(tools, { maxBytes: 18_000, hardBudgetBytes: 22_000, allowOverflowRouter: false })
    expect(plan.compacted).toBe(true)
    expect(plan.estimatedAgyBytes).toBeLessThanOrEqual(18_000)
    expect(plan.estimatedAgyTokens).toBeLessThanOrEqual(Math.floor(18_000 / 3))
    expect(plan.exposed.find((t) => t.name === 'bash')).toBeDefined()
  })
})

describe('agy verification URL unescaping & refusal classification', () => {
  const validUrl =
    'https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini&flowName=GlifWebSignIn'

  it('unescapes \\u0026 and &amp; before whitelist validation and rejects non-whitelisted URLs', () => {
    const jsonEscaped = `VALIDATION_REQUIRED: please verify your account: https://accounts.google.com/v3/signin/continue?hl=en\\u0026continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini\\u0026flow=1`
    const extracted = extractVerificationUrl(jsonEscaped)
    expect(extracted).toContain(
      'continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini',
    )
    expect(extracted).toContain('hl=en&continue=')

    const htmlEscaped = `Please verify your account in your browser to continue: https://accounts.google.com/v3/signin/continue?hl=en&amp;continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini`
    expect(extractVerificationUrl(htmlEscaped)).toContain('hl=en&continue=')

    // 单遍反转义：不得对 \u0026amp; 做二次反转义（应保留为 &amp; 而不是 &）
    const singlePass = `VALIDATION_REQUIRED: https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fdevelopers.google.com%2Fgemini-code-assist%2Fauth%2Fauth_success_gemini\\u0026amp;flow=1`
    expect(extractVerificationUrl(singlePass)).toContain('&amp;flow=1')

    const evilUrl = `VALIDATION_REQUIRED: https://accounts.google.com/v3/signin/continue?continue=https%3A%2F%2Fevil.example.com%2Fphish`
    expect(extractVerificationUrl(evilUrl)).toBeUndefined()
  })

  it('classifies verification-required (with/without link), license 403 #3501, and disabled accounts', async () => {
    expect(
      classifyAgyAccountRefusal(`Please verify your account in your browser to continue:\n${validUrl}`),
    ).toMatchObject({
      kind: 'verification-required',
      code: 'verification-required',
      verificationUrl: validUrl,
    })

    expect(
      classifyAgyAccountRefusal('Verification required. Please complete verification in your browser to continue.'),
    ).toMatchObject({
      kind: 'verification-required',
      code: 'verification-required',
    })

    expect(classifyAgyAccountRefusal('⚠ Verification Required')).toMatchObject({
      kind: 'verification-required',
      code: 'verification-required',
    })

    expect(
      classifyAgyAccountRefusal(
        'Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product (#3501).',
      ),
    ).toMatchObject({
      kind: 'license-refused',
      code: 'request-failed',
    })

    expect(
      classifyAgyAccountRefusal('Your account has been disabled for a violation of Terms of Service.'),
    ).toMatchObject({
      kind: 'account-disabled',
      code: 'request-failed',
    })

    const usageRes = await fetchAgyUsage(
      async () => ({
        exitCode: 1,
        stdout: '',
        stderr:
          'Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product (#3501).',
      }),
      '/usr/bin/agy',
    )
    expect(usageRes.status).toBe('error')
    expect(usageRes.error?.message).toContain('403 #3501')
  })

  it('detects bare Verification Required and agent executor error banners in turn-runner when no tool call happened in the current step', () => {
    expect(describeUpstreamErrorNotice('⚠ Verification Required', false)).toContain('Verification Required')
    expect(describeUpstreamErrorNotice('⚠ Verification Required', true)).toBeUndefined()

    const modelErr =
      '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found\n'
    expect(describeUpstreamErrorNotice(modelErr, false)).toContain('MODEL_PLACEHOLDER_M532')
    expect(describeUpstreamErrorNotice(modelErr, false)).toContain('не нашёл модель в каталоге')
    expect(describeUpstreamErrorNotice(modelErr, true)).toBeUndefined()
    expect(isModelNotFoundErrorText(modelErr)).toBe(true)
    expect(
      isModelNotFoundErrorText('ACP 请求被拒绝 (session/set_config_option): Unknown model ID: gemini-4-neon'),
    ).toBe(true)

    expect(describeUpstreamErrorNotice('⚠ agent executor error: context deadline exceeded', false)).toContain(
      'context deadline exceeded',
    )
    // 含多行正常回复时不得误杀
    expect(describeUpstreamErrorNotice('⚠ agent executor error: foo\n这是正文解释', false)).toBeUndefined()
  })

  it('Issue #13: gates native read_file strictly to current-session offloaded media after image delivery, blocking traversal/symlink/cross-session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-offload-i13-'))
    try {
      const sid = 'sess-img-strict'
      const brainRoot = join(root, '.gemini', 'antigravity-cli', 'brain')
      const steps = join(brainRoot, sid, '.system_generated', 'steps')
      const stepsDir = join(steps, '2')
      mkdirSync(stepsDir, { recursive: true })
      const mediaFile = join(stepsDir, 'media_0.png')
      writeFileSync(mediaFile, Buffer.from([137, 80, 78, 71]))

      // 构造指向 brain 外部的软链，必须被 realpathSync 拦截
      const outside = join(root, 'outside')
      mkdirSync(outside)
      const outsideSecret = join(outside, 'media_1.png')
      writeFileSync(outsideSecret, Buffer.from([137, 80, 78, 71]))
      const escapedLink = linkTestFile(outsideSecret, join(steps, '3'))

      const mkReq = (
        pathValue: string,
        extra?: Partial<{ name: string; kind: string; locations: Array<{ path: string }> }>,
      ) => ({
        sessionId: sid,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
        ],
        toolCall: {
          toolCallId: `tc-${Math.random().toString(36).slice(2)}`,
          name: extra?.name ?? 'read_file',
          kind: (extra?.kind ?? 'read') as 'read',
          rawInput: { Path: pathValue },
          ...(extra?.locations ? { locations: extra.locations } : {}),
        },
      })

      // 1. 未回传过图片时必须拒绝
      expect(
        matchOffloadedMediaRead(mkReq(mediaFile), {
          sessionId: sid,
          hasDeliveredImage: false,
          allowedBrainRoots: [brainRoot],
        }),
      ).toBeUndefined()

      // 2. 本回合已回传图片：允许读取当前账号当前会话的 media_0.png
      expect(
        matchOffloadedMediaRead(mkReq(pathToFileURL(mediaFile).href), {
          sessionId: sid,
          hasDeliveredImage: true,
          allowedBrainRoots: [brainRoot],
        }),
      ).toBe(mediaFile)

      // 3. Windows file:///C:/... URI 合法路径匹配
      const winBrain = 'C:\\Users\\demo\\.gemini\\antigravity-cli\\brain'
      expect(
        matchOffloadedMediaRead(
          mkReq(`file:///C:/Users/demo/.gemini/antigravity-cli/brain/${sid}/.system_generated/steps/4/media_0.png`),
          { sessionId: sid, hasDeliveredImage: true, allowedBrainRoots: [winBrain] },
        )?.replace(/\\/g, '/'),
      ).toBe(`C:/Users/demo/.gemini/antigravity-cli/brain/${sid}/.system_generated/steps/4/media_0.png`)

      // 4. 跨会话 / 跨账号 / 路径穿越 / 软链逃逸 / 非只读工具 / 多路径夹带一律拒绝
      expect(
        matchOffloadedMediaRead(
          mkReq(join(brainRoot, 'other-sess', '.system_generated', 'steps', '2', 'media_0.png')),
          { sessionId: sid, hasDeliveredImage: true, allowedBrainRoots: [brainRoot] },
        ),
      ).toBeUndefined()
      expect(
        matchOffloadedMediaRead(mkReq(mediaFile), {
          sessionId: sid,
          hasDeliveredImage: true,
          allowedBrainRoots: [join(root, 'other-account', 'brain')],
        }),
      ).toBeUndefined()
      expect(
        matchOffloadedMediaRead(mkReq(join(stepsDir, '..', '..', '..', '..', 'secret.png')), {
          sessionId: sid,
          hasDeliveredImage: true,
          allowedBrainRoots: [brainRoot],
        }),
      ).toBeUndefined()
      expect(
        matchOffloadedMediaRead(mkReq(escapedLink), {
          sessionId: sid,
          hasDeliveredImage: true,
          allowedBrainRoots: [brainRoot],
        }),
      ).toBeUndefined()
      expect(
        matchOffloadedMediaRead(mkReq(mediaFile, { name: 'write_file', kind: 'edit' }), {
          sessionId: sid,
          hasDeliveredImage: true,
          allowedBrainRoots: [brainRoot],
        }),
      ).toBeUndefined()
      expect(
        matchOffloadedMediaRead(mkReq(mediaFile, { locations: [{ path: outsideSecret }] }), {
          sessionId: sid,
          hasDeliveredImage: true,
          allowedBrainRoots: [brainRoot],
        }),
      ).toBeUndefined()

      // 4b. allowedBrainRoots 为空数组、省略或仅含空白时必须 fail-closed 严格拒绝
      expect(
        matchOffloadedMediaRead(mkReq(mediaFile), { sessionId: sid, hasDeliveredImage: true, allowedBrainRoots: [] }),
      ).toBeUndefined()
      expect(matchOffloadedMediaRead(mkReq(mediaFile), { sessionId: sid, hasDeliveredImage: true })).toBeUndefined()
      expect(
        matchOffloadedMediaRead(mkReq(mediaFile), {
          sessionId: sid,
          hasDeliveredImage: true,
          allowedBrainRoots: ['', '   '],
        }),
      ).toBeUndefined()

      // 5. PromptTurn 端到端门控：回图前拒绝，回图后放行 offload media、仍拒绝普通工作区文件
      const pending = new Set<string>(['call-img'])
      const offloadedAllowed: string[] = []
      const turn = new PromptTurn(sid, {
        link: { prompt: () => new Promise(() => undefined), cancel: async () => undefined } as never,
        bridge: {
          hasPending: (id: string) => pending.has(id),
          deliverResults: async () => {
            pending.clear()
          },
          exposedToolSchemas: () => [],
          exposedToolNames: () => [],
        } as never,
        bridgeOwner: 'owner-img',
        promptTimeoutMs: 60_000,
        parkSettleMs: 5,
        allowedBrainRoots: [brainRoot],
        onOffloadedMediaPermission: (p) => offloadedAllowed.push(p),
        onTerminate: () => undefined,
      })

      expect(turn.handleRequestPermission(mkReq(mediaFile))).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })

      await turn.deliverToolResults([
        {
          callId: 'call-img',
          text: 'image returned',
          content: [{ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
          isError: false,
        },
      ])

      expect(turn.handleRequestPermission(mkReq(mediaFile))).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      })
      expect(offloadedAllowed).toEqual([mediaFile])
      expect(turn.handleRequestPermission(mkReq(outsideSecret))).toEqual({
        outcome: { outcome: 'selected', optionId: 'deny' },
      })
      turn.dispose()

      // 6. buildToolResultContent 含图时自动附带 OFFLOADED_MEDIA_HINT_TEXT 引导
      const pngBytes = new Uint8Array([137, 80, 78, 71])
      const ref = {
        attachmentId: 'att-1',
        mediaType: 'image/png' as const,
        bytes: pngBytes.byteLength,
        width: 1,
        height: 1,
      }
      const withImg = await buildToolResultContent([{ type: 'image', attachment: ref } as never], {
        supported: true,
        readImage: async () => ({ ref, data: pngBytes }) as never,
      })
      expect(withImg).toEqual([
        { type: 'image', data: Buffer.from(pngBytes).toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: OFFLOADED_MEDIA_HINT_TEXT },
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fetchAgyUsage invokes `agy usage --json` directly without legacy fallback and classifies stdout sign-in errors', async () => {
    const calls: string[][] = []
    const okPayload = JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ name: 'Weekly Limit', remaining_fraction: 0.5 }],
            },
          ],
        },
      },
    })

    // 1. 直接走 `agy usage --json`
    const ok = await fetchAgyUsage(async ({ argv }) => {
      calls.push([...argv])
      return { exitCode: 0, stdout: okPayload, stderr: '' }
    }, '/usr/local/bin/agy')
    expect(ok.status).toBe('ok')
    expect(calls).toEqual([['/usr/local/bin/agy', 'usage', '--json']])

    // 2. 不再静默回退旧版 `--print /usage`：命令失败时直接透出错误
    const errCalls: string[][] = []
    const failed = await fetchAgyUsage(async ({ argv }) => {
      errCalls.push([...argv])
      return { exitCode: 2, stdout: '', stderr: 'unknown command "usage" for "agy"' }
    }, '/usr/local/bin/agy')
    expect(failed.status).toBe('error')
    expect(failed.error?.code).toBe('request-failed')
    expect(errCalls).toEqual([['/usr/local/bin/agy', 'usage', '--json']])

    // 3. `agy usage --json` 未登录在 stdout 打印 `Please sign in to view account usage.` 时准确判为 token-missing
    const unauthCalls: string[][] = []
    const unauth = await fetchAgyUsage(async ({ argv }) => {
      unauthCalls.push([...argv])
      return {
        exitCode: 1,
        stdout: 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n',
        stderr: '',
      }
    }, '/usr/local/bin/agy')
    expect(unauth.status).toBe('error')
    expect(unauth.error?.code).toBe('token-missing')
    expect(unauthCalls).toHaveLength(1)
  })

  it('force-routes MCP tools exceeding 64-char full name limit or invalid chars (including dots) to dsh_call_tool even under tiny budgets', () => {
    const longName = 'mcp__jadx__get_main_application_classes_names' // 45 chars > 41
    const illegalName = 'bad tool/name'
    const dottedName = 'namespace.tool'
    expect(longName.length).toBeGreaterThan(MCP_TOOL_MAX_SHORT_NAME_LEN)
    expect(requiresRouterForNameSafety(longName)).toBe(true)
    expect(requiresRouterForNameSafety(illegalName)).toBe(true)
    expect(requiresRouterForNameSafety(dottedName)).toBe(true)
    expect(requiresRouterForNameSafety('bash')).toBe(false)

    const tools: ToolSchema[] = [
      { name: 'bash', description: 'run bash', parameters: { type: 'object', properties: {} } },
      { name: longName, description: 'jadx long tool', parameters: { type: 'object', properties: {} } },
      { name: illegalName, description: 'weird tool', parameters: { type: 'object', properties: {} } },
      { name: dottedName, description: 'dotted tool', parameters: { type: 'object', properties: {} } },
    ]
    const plan = planExposedTools(tools)
    expect(plan.routedNames).toEqual([longName, illegalName, dottedName])
    expect(plan.exposed.map((t) => t.name)).toEqual(['bash', BRIDGE_ROUTER_TOOL_NAME])
  })

  it('reserves actual router tool size and enforces hardTokens even when forcedRoutedIndices is non-empty', () => {
    // 10 个超长名强制收口工具，使 buildRouterToolSchema(routedNames) 体积远大于旧硬编码 520 B
    const forcedLongTools: ToolSchema[] = Array.from({ length: 10 }, (_, i) => ({
      name: `mcp__jadx__get_main_application_classes_names_${i}`,
      description: 'Long forced-routed MCP tool',
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
    }))
    const routerAloneBytes = Buffer.byteLength(
      JSON.stringify(buildRouterToolSchema(forcedLongTools.map((t) => t.name))),
      'utf8',
    )
    expect(routerAloneBytes).toBeGreaterThan(1000)

    // 搭配 30 个常规短名工具，构造总预算卡在边界使旧逻辑因低估 routerReserveBytes 与跳过 hardTokens 检查而超标
    const normalTools: ToolSchema[] = Array.from({ length: 30 }, (_, i) => ({
      name: `tool_${i}`,
      description: `Helper tool ${i}`,
      parameters: {
        type: 'object',
        properties: { arg: { type: 'string' } },
        required: ['arg'],
      },
    }))
    const allTools = [...forcedLongTools, ...normalTools]

    // 场景 A：严格紧凑预算，含 10 个超长名强制收口工具
    const hardBudgetA = 12_000
    const hardTokensA = Math.floor(hardBudgetA / 3)
    const planA = planExposedTools(allTools, { maxBytes: 11_000, hardBudgetBytes: hardBudgetA })
    expect(planA.estimatedAgyBytes).toBeLessThanOrEqual(hardBudgetA)
    expect(planA.estimatedAgyTokens).toBeLessThanOrEqual(hardTokensA)
    expect(planA.routedNames.length).toBeGreaterThan(forcedLongTools.length)

    // 场景 B：专门触发 estimatedAgyBytes <= hardBudget 但 estimatedAgyTokens > hardTokens（因逐工具 ceil(/3) 累加）
    const forcedOne: ToolSchema = {
      name: 'mcp__jadx__get_main_application_classes_names_extra',
      description: 'Long tool',
      parameters: { type: 'object', properties: {} },
    }
    // 构造单工具 (bytes + overhead) % 3 === 1，使逐工具 Math.ceil(/3) 累加超过 floor(totalBytes / 3)
    const manyShort: ToolSchema[] = Array.from({ length: 24 }, (_, i) => {
      const base: ToolSchema = {
        name: `t_${String(i).padStart(2, '0')}`,
        description: '',
        parameters: { type: 'object', properties: { a: { type: 'string' } } },
      }
      const rem = (Buffer.byteLength(JSON.stringify(base), 'utf8') + 340) % 3
      const pad = rem === 1 ? '' : rem === 0 ? 'x' : 'xx'
      return { ...base, name: `${base.name}${pad}` }
    })
    const combinedB = [forcedOne, ...manyShort]
    // 先测算仅路由 forcedOne 时 remaining + routerTool 的精确字节与 token
    const routerOnlyB = buildRouterToolSchema([forcedOne.name])
    const baselineExposed = [...manyShort, routerOnlyB]
    const baselineBytes = Buffer.byteLength(JSON.stringify(baselineExposed), 'utf8') + baselineExposed.length * 340
    const baselineTokens = baselineExposed.reduce(
      (sum, t) => sum + Math.ceil((Buffer.byteLength(JSON.stringify(t), 'utf8') + 340) / 3),
      0,
    )
    // 选择 hardBudget = baselineBytes（字节刚好不超），此时 floor(hardBudget / 3) < baselineTokens（token 超标）
    expect(baselineTokens).toBeGreaterThan(Math.floor(baselineBytes / 3))
    const planB = planExposedTools(combinedB, {
      maxBytes: baselineBytes - 300,
      hardBudgetBytes: baselineBytes,
    })
    expect(planB.estimatedAgyBytes).toBeLessThanOrEqual(baselineBytes)
    expect(planB.estimatedAgyTokens).toBeLessThanOrEqual(Math.floor(baselineBytes / 3))
    expect(planB.routedNames.length).toBeGreaterThan(1)
  })

  it('safely returns undefined from stripFileScheme and denies malformed percent-encoding or foreign file:// hosts without throwing', () => {
    expect(stripFileScheme('file:///%E0%A4%A')).toBeUndefined()
    expect(stripFileScheme('file://evil.com/tmp/brain/sess-1/.system_generated/steps/0/media_0.png')).toBeUndefined()
    expect(stripFileScheme('file://otherhost/etc/passwd')).toBeUndefined()
    expect(stripFileScheme('file:///tmp/a%00b.png')).toBeUndefined()
    expect(stripFileScheme('file://localhost/tmp/media_0.png')).toBe('/tmp/media_0.png')
    expect(stripFileScheme('file:///tmp/media_0.png')).toBe('/tmp/media_0.png')

    const sid = 'sess-malformed-uri'
    const brainRoot = '/tmp/fake-brain'
    const mkReq = (pathValue: string) => ({
      sessionId: sid,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
      ],
      toolCall: {
        toolCallId: 'tc-bad-uri',
        name: 'read_file',
        kind: 'read' as const,
        rawInput: { Path: pathValue },
      },
    })

    expect(() =>
      matchOffloadedMediaRead(mkReq('file:///%E0%A4%A'), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      }),
    ).not.toThrow()
    expect(
      matchOffloadedMediaRead(mkReq('file:///%E0%A4%A'), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBeUndefined()
    expect(
      matchOffloadedMediaRead(mkReq(`file://evil.com/tmp/fake-brain/${sid}/.system_generated/steps/0/media_0.png`), {
        sessionId: sid,
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBeUndefined()

    // 1.5.29 路径加固：拒绝双斜杠 Windows 盘符 URI、Windows 设备前缀、NTFS ADS 与尾部点/空格
    const winBrain = 'C:\\Users\\demo\\.gemini\\antigravity-cli\\brain'
    expect(
      stripFileScheme(
        `file://C:/Users/demo/.gemini/antigravity-cli/brain/${sid}/.system_generated/steps/0/media_0.png`,
      ),
    ).toBeUndefined()
    for (const badPath of [
      `file://C:/Users/demo/.gemini/antigravity-cli/brain/${sid}/.system_generated/steps/0/media_0.png`,
      `\\\\?\\C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\${sid}\\.system_generated\\steps\\0\\media_0.png`,
      `\\\\.\\C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\${sid}\\.system_generated\\steps\\0\\media_0.png`,
      `C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\${sid}\\.system_generated\\steps\\0\\media_0.png:secret`,
      `C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\${sid}\\.system_generated\\steps\\0\\media_0.png::$DATA`,
      `C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\${sid}\\.system_generated\\steps\\0\\media_0.png.`,
      `C:\\Users\\demo\\.gemini\\antigravity-cli\\brain\\${sid}\\.system_generated\\steps\\0 \\media_0.png`,
    ]) {
      expect(
        matchOffloadedMediaRead(mkReq(badPath), {
          sessionId: sid,
          hasDeliveredImage: true,
          allowedBrainRoots: [winBrain],
        }),
      ).toBeUndefined()
    }

    // 1.5.29 symlink fail-closed：拒绝悬空软链、软链循环（ELOOP）以及软链祖先目录逃逸
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-perm-symlink-'))
    try {
      const realBrain = join(tmpRoot, 'brain')
      const outsideDir = join(tmpRoot, 'outside')
      const steps = join(realBrain, sid, '.system_generated', 'steps')
      mkdirSync(steps, { recursive: true })
      mkdirSync(outsideDir, { recursive: true })
      const context = { sessionId: sid, hasDeliveredImage: true, allowedBrainRoots: [realBrain] }
      const missing = join(steps, '4', 'media_1.png')
      expect(matchOffloadedMediaRead(mkReq(missing), context)).toBe(missing)

      // Висячий предок и ссылка на файл под ним: в обоих случаях путь нельзя считать просто отсутствующим.
      const danglingStep = join(steps, '1')
      linkTestDirectory(join(outsideDir, 'missing'), danglingStep)
      const dangling = join(danglingStep, 'media_1.png')
      const danglingLink = linkTestFile(dangling, join(steps, '0'))

      // 符号链接循环（ELOOP）
      const loopA = linkTestFile(join(steps, '3', 'media_2.png'), join(steps, '2'))
      linkTestFile(loopA, join(steps, '3'))

      // 软链祖先目录逃逸（steps/9 -> outsideDir，即使 media_0.png 尚未存在也必须按祖先 realpath 识别逃逸）
      const escapedStepDir = join(steps, '9')
      linkTestDirectory(outsideDir, escapedStepDir)
      for (const path of [dangling, danglingLink, loopA, join(escapedStepDir, 'media_0.png')]) {
        expect(matchOffloadedMediaRead(mkReq(path), context), path).toBeUndefined()
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('parses agy conversations list, validates clean IDs, and runs compact/clean-old', async () => {
    expect(parseAgyConversationsList('No saved conversations found.\n')).toEqual({ count: 0, totalSize: '0 B' })
    expect(
      parseAgyConversationsList(
        'Saved conversations: 7 (total 134 MB)\nTitle: No saved conversations found\nTitle: Backups: 5 GB',
      ),
    ).toEqual({ count: 7, totalSize: '134 MB' })
    expect(() => parseAgyConversationsList('Title: Saved conversations: 7 (total 134 MB)')).toThrow()
    expect(parseAgyConversationsList('Saved conversations: 1107 (total 1.06 GB)\nBackups: 12.5 MB\n')).toEqual({
      count: 1107,
      totalSize: '1.06 GB',
      backupsSize: '12.5 MB',
    })

    // 拒绝非法/选项注入 ID，仅执行白名单 ID
    const cleanCalls: string[][] = []
    expect(
      await cleanAgyConversationIds(
        async ({ argv }) => {
          cleanCalls.push([...argv])
          return { exitCode: 0, stdout: '', stderr: '' }
        },
        '/usr/local/bin/agy',
        ['--all', 'bad id', 'da8701b1-d2ab-44e4-b26b-847f6d31a411'],
      ),
    ).toBe(true)
    expect(cleanCalls).toEqual([
      ['/usr/local/bin/agy', 'conversations', 'clean', '--yes', 'da8701b1-d2ab-44e4-b26b-847f6d31a411'],
    ])

    // После сжатия только перечитываем статистику. Резервные копии остаются на месте.
    const maintCalls: string[][] = []
    const maint = await maintainAgyConversations(
      async ({ argv }) => {
        maintCalls.push([...argv])
        if (argv[2] === 'list') return { exitCode: 0, stdout: 'Saved conversations: 10 (total 20.0 MB)\n', stderr: '' }
        return { exitCode: 0, stdout: 'Compacted 3 conversation(s)\n', stderr: '' }
      },
      '/usr/local/bin/agy',
      'compact',
    )
    expect(maint.summary).toEqual({ count: 10, totalSize: '20.0 MB' })
    expect(maintCalls).toEqual([
      ['/usr/local/bin/agy', 'conversations', 'compact', '--yes'],
      ['/usr/local/bin/agy', 'conversations', 'list', '--limit', '1'],
    ])
  })

  it('extracts autoReview & tier metadata and recognizes model and account notices without inferring HTTP status', () => {
    expect(
      extractAutoReviewMeta({
        antigravity: {
          autoReview: { decision: 'approved', mode: 'auto', trigger: { type: 'workspace_read' } },
        },
      }),
    ).toEqual({ decision: 'approved', mode: 'auto', trigger: { type: 'workspace_read' } })
    expect(
      extractAntigravityTierName({
        antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } },
      }),
    ).toBe('Google AI Pro')
    expect(extractAntigravityTierName({ antigravity: { tier: { name: '   ' } } })).toBeUndefined()
    expect(extractAntigravityTierName(undefined)).toBeUndefined()

    expect(
      describeUpstreamErrorNotice(
        'The requested model was not found, or your project does not have access to it.',
        false,
      ),
    ).toContain('Модель недоступна')
    const suspended = describeUpstreamErrorNotice(
      '⚠ Your account has been suspended due to billing action. Appeal at https://example.com',
      false,
    )
    expect(suspended).toContain('suspended')
    expect(suspended).not.toContain('403')
    for (const text of [
      '部署说明：\n⚠ Please check billing settings before deployment.\n完成后重启。',
      '⚠ Check billing settings.',
      '⚠ File an appeal.',
      '说明\n⚠ Your account has been suspended.',
    ]) {
      expect(describeUpstreamErrorNotice(text, false)).toBeUndefined()
    }
  })

  it.each([
    'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).',
    'Resource has been exhausted (e.g. check quota).',
    'Resource has been exhausted.',
    'RESOURCE_EXHAUSTED (code 429): Check your quota or AI credits.',
    'RESOURCE_EXHAUSTED (code 429): Try again later. Resets in 5m.',
  ])('Issues #32/#33: reports an upstream failure without claiming quota exhaustion: %s', (notice) => {
    const banner = `\n⚠ ${notice}\n`
    const failure = classifyUpstreamErrorNotice(banner, false)
    expect(failure?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
    expect(failure?.message).toContain(notice.replace('RESOURCE_EXHAUSTED (code 429): ', ''))
    expect(failure?.message).toContain('не обязательно')
    if (notice.startsWith('RESOURCE_EXHAUSTED')) {
      expect(failure?.status).toBe(429)
      expect(failure?.message).toContain('HTTP 429')
    } else {
      expect(failure?.status).toBeUndefined()
    }
    expect(classifyUpstreamErrorNotice(banner, true)).toBeUndefined()
    expect(classifyUpstreamErrorNotice(`${banner}这是对报错的解释`, false)).toBeUndefined()
  })

  it('Issue #21: classifies all agy quota exhaustion banners as canonical QUOTA error code and intercepts high-traffic overload notices', () => {
    for (const banner of [
      '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 37m.\n',
      '⚠ 5-hour usage limit reached',
      '⚠ 5-hour third-party usage limit reached. Resets in 2h10m.',
      '⚠ Quota limit reached. Please try again later.',
      '⚠ Usage limit reached',
      '⚠ You have exhausted your quota on this model.',
      '⚠ Out of AI credits',
      '⚠ Your AI credits balance is too low to continue.',
      '⚠ Your organization is out of prepaid AI credits. Contact your administrator to add more credits.',
      '⚠ Organization prepaid AI credits are empty',
      '⚠ RESOURCE_EXHAUSTED (code 429): quota exceeded',
      '⚠ RESOURCE_EXHAUSTED (code 429): You have exhausted your quota on this model.',
      '⚠ RESOURCE_EXHAUSTED (code 429): 5-hour third-party usage limit reached. Resets in 2h.',
      '⚠ RESOURCE_EXHAUSTED (code 429): Your AI credits balance is too low to continue.',
      '⚠ RESOURCE_EXHAUSTED (code 429): Your organization is out of prepaid AI credits.',
      '⚠ Your image generation quota has been exceeded. Please try again later.',
    ]) {
      const classified = classifyUpstreamErrorNotice(banner, false)
      expect(classified?.code).toBe(AGY_TURN_ERROR.QUOTA)
      expect(classified?.message.length).toBeGreaterThan(10)
      // 本步有工具调用或正文带多行解释时不误判
      expect(classifyUpstreamErrorNotice(banner, true)).toBeUndefined()
      expect(classifyUpstreamErrorNotice(`${banner.trim()}\n这是模型正常正文回复`, false)).toBeUndefined()
    }

    const overload = classifyUpstreamErrorNotice(
      '\n⚠ Our servers are experiencing high traffic right now, please try again in a minute.\n',
      false,
    )
    expect(overload?.code).toBe(AGY_TURN_ERROR.UPSTREAM_ERROR_NOTICE)
    expect(overload?.message).toContain('high traffic')

    // 普通中文提示或正常回复绝不误伤
    expect(classifyUpstreamErrorNotice('⚠ 注意：请先备份数据库再执行迁移。', false)).toBeUndefined()
  })
})
