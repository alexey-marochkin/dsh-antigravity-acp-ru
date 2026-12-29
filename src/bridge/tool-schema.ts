/**
 * MCP 工具 JSON Schema 兼容性清洗（纯函数，无 IO）：
 * 1. 剥离纯装饰关键字（`$schema` / `title` / `examples`，绝不误删同名参数）；
 * 2. 轻量展开本地 `$ref`、`allOf`、`const`，将可空联合降维为 `type: [T, "null"]`，
 *    并为复杂 `oneOf` / `anyOf` 变体生成 `Variants:` / `Accepts anyOf:` 契约提示；
 * 3. 转写/降级 Go RE2 不兼容的 `pattern` / `patternProperties`（委托给 `re2-sanitizer.ts`）；
 * 4. 为缺少 `items` 的 `type: "array"` 与 `prefixItems` 补齐兼容 `items`（避免 Gemini / CloudCode 400）。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { isRecord } from '../core/guards.js'
import { sanitizeRe2Pattern } from './re2-sanitizer.js'

export { sanitizeRe2Pattern } from './re2-sanitizer.js'

const DECORATIVE_KEYWORDS = new Set(['$schema', 'title', 'examples'])
const POINTER_MAP_KEYWORDS = new Set(['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'])
const NUMBER_BOUNDS = [
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
] as const

const MAX_DEPTH = 32
const MAX_INLINED_NODES = 2048
const MAX_VARIANT_SUMMARY_CHARS = 180
const MAX_VARIANT_HINT_CHARS = 900

type JsonRecord = Record<string, unknown>

function appendHint(node: JsonRecord, hint: string): void {
  if (!hint) return
  if (typeof node.description === 'string' && node.description.trim().length > 0) {
    if (!node.description.includes(hint)) {
      node.description = `${node.description.trimEnd()} (${hint})`
    }
  } else {
    node.description = hint
  }
}

function clipText(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

/* ── 1. 本地 $ref / allOf / oneOf / anyOf / const 展开 ────────────── */

interface ExpandContext {
  readonly root: JsonRecord
  inlinedNodes: number
}

function resolveLocalPointer(root: JsonRecord, ref: string): unknown {
  if (ref === '#') return root
  if (!ref.startsWith('#/')) return undefined
  const rawSegments = ref.slice(2).split('/')
  const segments: string[] = []
  for (const part of rawSegments) {
    let decoded: string
    try {
      decoded = decodeURIComponent(part)
    } catch {
      return undefined
    }
    segments.push(decoded.replace(/~1/g, '/').replace(/~0/g, '~'))
  }
  let current: unknown = root
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (Array.isArray(current) && /^(?:0|[1-9]\d*)$/.test(seg)) {
      const idx = Number(seg)
      if (idx >= current.length) return undefined
      current = current[idx]
      continue
    }
    if (!isRecord(current)) return undefined
    if (!Object.hasOwn(current, seg)) return undefined
    current = current[seg]
    if (POINTER_MAP_KEYWORDS.has(seg) && i === segments.length - 1) return undefined
  }
  return current
}

function isNullSchema(node: unknown): boolean {
  if (!isRecord(node)) return false
  if (node.type === 'null') return true
  if (node.const === null) return true
  if (Array.isArray(node.enum) && node.enum.length === 1 && node.enum[0] === null) return true
  return false
}

function summarizeVariant(node: unknown): string {
  if (!isRecord(node)) return 'any'
  if (node.const !== undefined) return JSON.stringify(node.const)
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const vals = node.enum
      .slice(0, 4)
      .map((v) => JSON.stringify(v))
      .join('|')
    return node.enum.length > 4 ? `${vals}|…` : vals
  }
  if (node.type === 'object' || isRecord(node.properties)) {
    const props = isRecord(node.properties) ? Object.entries(node.properties) : []
    if (props.length === 0) return 'object'
    const req = new Set(
      Array.isArray(node.required) ? node.required.filter((r): r is string => typeof r === 'string') : [],
    )
    const fields = props.slice(0, 6).map(([k, v]) => {
      const rec = isRecord(v) ? v : undefined
      const tag =
        rec?.const !== undefined
          ? JSON.stringify(rec.const)
          : Array.isArray(rec?.enum) && rec.enum.length === 1
            ? JSON.stringify(rec.enum[0])
            : typeof rec?.type === 'string'
              ? rec.type
              : 'any'
      return `${k}${req.has(k) ? '' : '?'}: ${tag}`
    })
    return `{ ${fields.join(', ')}${props.length > 6 ? ', …' : ''} }`
  }
  if (node.type === 'array') {
    return `${summarizeVariant(node.items)}[]`
  }
  if (typeof node.type === 'string') return node.type
  if (Array.isArray(node.type)) return node.type.filter((t): t is string => typeof t === 'string').join('|') || 'any'
  return 'any'
}

const ALLOF_HANDLED_KEYS = new Set<string>([
  'description',
  'type',
  'properties',
  'required',
  'patternProperties',
  'dependentSchemas',
  'items',
  'additionalProperties',
  'allOf',
  ...NUMBER_BOUNDS,
])

function mergeAllOfBranches(branches: readonly JsonRecord[], depth = 0): JsonRecord {
  const merged: JsonRecord = {}
  const descriptions: string[] = []
  const mergedProps: JsonRecord = {}
  const mergedPatternProps: JsonRecord = {}
  const mergedDepSchemas: JsonRecord = {}
  const mergedRequired = new Set<string>()
  let hasProps = false
  let hasPatternProps = false
  let hasDepSchemas = false

  for (const branch of branches) {
    if (typeof branch.description === 'string' && branch.description.trim()) {
      const text = branch.description.trim()
      if (!descriptions.includes(text)) descriptions.push(text)
    }
    if (branch.type !== undefined && merged.type === undefined) {
      merged.type = branch.type
    }
    if (isRecord(branch.properties)) {
      hasProps = true
      for (const [k, v] of Object.entries(branch.properties)) {
        const prev = mergedProps[k]
        if (isRecord(prev) && isRecord(v) && depth < MAX_DEPTH) {
          mergedProps[k] = mergeAllOfBranches([prev, v], depth + 1)
        } else if (prev === undefined) {
          mergedProps[k] = v
        }
      }
    }
    if (isRecord(branch.patternProperties)) {
      hasPatternProps = true
      for (const [k, v] of Object.entries(branch.patternProperties)) {
        const prev = mergedPatternProps[k]
        if (isRecord(prev) && isRecord(v) && depth < MAX_DEPTH) {
          mergedPatternProps[k] = mergeAllOfBranches([prev, v], depth + 1)
        } else if (prev === undefined) {
          mergedPatternProps[k] = v
        }
      }
    }
    if (isRecord(branch.dependentSchemas)) {
      hasDepSchemas = true
      for (const [k, v] of Object.entries(branch.dependentSchemas)) {
        const prev = mergedDepSchemas[k]
        if (isRecord(prev) && isRecord(v) && depth < MAX_DEPTH) {
          mergedDepSchemas[k] = mergeAllOfBranches([prev, v], depth + 1)
        } else if (prev === undefined) {
          mergedDepSchemas[k] = v
        }
      }
    }
    if (Array.isArray(branch.required)) {
      for (const r of branch.required) {
        if (typeof r === 'string') mergedRequired.add(r)
      }
    }
    if (branch.items !== undefined) {
      if (merged.items === undefined) {
        merged.items = branch.items
      } else if (isRecord(merged.items) && isRecord(branch.items) && depth < MAX_DEPTH) {
        merged.items = mergeAllOfBranches([merged.items, branch.items], depth + 1)
      }
    }
    if (branch.additionalProperties !== undefined) {
      if (merged.additionalProperties === undefined) {
        merged.additionalProperties = branch.additionalProperties
      } else if (isRecord(merged.additionalProperties) && isRecord(branch.additionalProperties) && depth < MAX_DEPTH) {
        merged.additionalProperties = mergeAllOfBranches(
          [merged.additionalProperties, branch.additionalProperties],
          depth + 1,
        )
      }
    }
    for (const bound of NUMBER_BOUNDS) {
      const val = branch[bound]
      if (typeof val !== 'number') continue
      const prev = merged[bound]
      if (typeof prev !== 'number') {
        merged[bound] = val
      } else if (bound.startsWith('min') || bound === 'exclusiveMinimum') {
        merged[bound] = Math.max(prev, val)
      } else {
        merged[bound] = Math.min(prev, val)
      }
    }
    // 保留其余所有合法关键字（format、default、multipleOf、uniqueItems、anyOf、oneOf、prefixItems、enum、pattern 等）
    for (const [key, val] of Object.entries(branch)) {
      if (val === undefined || ALLOF_HANDLED_KEYS.has(key) || DECORATIVE_KEYWORDS.has(key)) continue
      if (key === '$defs' || key === 'definitions' || key === '$ref') continue
      if (!Object.hasOwn(merged, key)) {
        merged[key] = val
      }
    }
  }

  if (hasProps) {
    merged.type = merged.type ?? 'object'
    merged.properties = mergedProps
  }
  if (hasPatternProps) {
    merged.patternProperties = mergedPatternProps
  }
  if (hasDepSchemas) {
    merged.dependentSchemas = mergedDepSchemas
  }
  if (mergedRequired.size > 0) {
    merged.required = [...mergedRequired]
  }
  if (descriptions.length > 0) {
    merged.description = descriptions.join(' ')
  }
  return merged
}

function expandNode(raw: unknown, ctx: ExpandContext, depth: number, visiting: ReadonlySet<string>): unknown {
  if (raw === true) return { description: 'Accepts any JSON value.' }
  if (raw === false) return { description: 'No value is allowed.' }
  if (!isRecord(raw)) return raw
  if (depth >= MAX_DEPTH) {
    return { ...(typeof raw.type === 'string' ? { type: raw.type } : {}), description: 'Schema depth limit reached.' }
  }

  // 解析本地 $ref（含根自引用 "#"；无法解析时绝不在输出中残留悬空 $ref）
  if (typeof raw.$ref === 'string') {
    const ref = raw.$ref
    if (ref === '#' || ref.startsWith('#/')) {
      if (visiting.has(ref) || ctx.inlinedNodes >= MAX_INLINED_NODES) {
        const fallback: JsonRecord = {}
        if (typeof raw.description === 'string' && raw.description.trim()) {
          fallback.description = raw.description.trim()
        } else if (ref !== '#') {
          fallback.description = 'Recursive schema; follow the tool argument contract.'
        }
        return fallback
      }
      const target = resolveLocalPointer(ctx.root, ref)
      if (typeof target === 'boolean') {
        const boolExpanded = expandNode(target, ctx, depth + 1, visiting) as JsonRecord
        const sibling: JsonRecord = {}
        for (const [k, v] of Object.entries(raw)) {
          if (k === '$ref') continue
          sibling[k] = v
        }
        if (Object.keys(sibling).length === 0) return boolExpanded
        const expandedSibling = expandNode(sibling, ctx, depth + 1, visiting)
        return isRecord(expandedSibling) ? { ...boolExpanded, ...expandedSibling } : boolExpanded
      }
      if (isRecord(target)) {
        ctx.inlinedNodes += 1
        const nextVisiting = new Set(visiting)
        nextVisiting.add(ref)
        const sibling: JsonRecord = {}
        for (const [k, v] of Object.entries(raw)) {
          if (k === '$ref') continue
          sibling[k] = v
        }
        const combined = Object.keys(sibling).length > 0 ? { ...target, ...sibling } : target
        return expandNode(combined, ctx, depth + 1, nextVisiting)
      }
    }
  }

  const out: JsonRecord = {}
  for (const [key, value] of Object.entries(raw)) {
    if (DECORATIVE_KEYWORDS.has(key)) continue
    if (key === '$defs' || key === 'definitions' || key === '$ref') continue
    if (key === 'properties' && isRecord(value)) {
      const props: JsonRecord = {}
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = expandNode(propSchema, ctx, depth + 1, visiting)
      }
      out.properties = props
      continue
    }
    if (key === 'patternProperties' && isRecord(value)) {
      const cleanedMap: JsonRecord = {}
      const droppedHints: string[] = []
      for (const [pat, sub] of Object.entries(value)) {
        const expandedSub = expandNode(sub, ctx, depth + 1, visiting)
        const re2 = sanitizeRe2Pattern(pat)
        if (re2 !== undefined) {
          cleanedMap[re2] = expandedSub
        } else {
          droppedHints.push(`/${pat}/: ${summarizeVariant(expandedSub)}`)
        }
      }
      if (Object.keys(cleanedMap).length > 0) {
        out.patternProperties = cleanedMap
      }
      if (droppedHints.length > 0) {
        appendHint(out, `patternProperties: ${clipText(droppedHints.join('; '), 240)}`)
      }
      continue
    }
    if (key === 'dependentSchemas' && isRecord(value)) {
      const map: JsonRecord = {}
      for (const [depKey, sub] of Object.entries(value)) {
        map[depKey] = expandNode(sub, ctx, depth + 1, visiting)
      }
      out.dependentSchemas = map
      continue
    }
    if (key === 'items') {
      if (Array.isArray(value)) {
        out.items = value.map((item) => expandNode(item, ctx, depth + 1, visiting))
      } else if (typeof value === 'boolean') {
        out.items = value
      } else {
        out.items = expandNode(value, ctx, depth + 1, visiting)
      }
      continue
    }
    if (key === 'additionalProperties' || key === 'unevaluatedProperties' || key === 'unevaluatedItems') {
      out[key] = typeof value === 'boolean' ? value : expandNode(value, ctx, depth + 1, visiting)
      continue
    }
    if (key === 'allOf' || key === 'anyOf' || key === 'oneOf' || key === 'prefixItems') {
      if (Array.isArray(value)) {
        out[key] = value.map((item) => expandNode(item, ctx, depth + 1, visiting))
      }
      continue
    }
    if (key === 'pattern' && typeof value === 'string') {
      const re2 = sanitizeRe2Pattern(value)
      if (re2 !== undefined) {
        out.pattern = re2
      } else {
        appendHint(out, `pattern: ${clipText(value, 160)}`)
      }
      continue
    }
    out[key] = value
  }

  // const -> enum（CloudCode 支持 enum 但会忽略 const）
  if (Object.hasOwn(out, 'const')) {
    const constVal = out.const
    delete out.const
    if (constVal === null) {
      out.type = 'null'
      appendHint(out, 'Must be null.')
    } else if (typeof constVal === 'string') {
      out.type = out.type ?? 'string'
      out.enum = [constVal]
    } else if (typeof constVal === 'number' || typeof constVal === 'boolean') {
      out.type = out.type ?? typeof constVal
      out.enum = [constVal]
    } else {
      appendHint(out, `Must be ${clipText(JSON.stringify(constVal), 120)}`)
    }
  }

  // allOf 展平合并
  if (Array.isArray(out.allOf)) {
    const branches = out.allOf.filter(isRecord)
    delete out.allOf
    if (branches.length > 0) {
      const baseWithoutAllOf: JsonRecord = { ...out }
      const merged = mergeAllOfBranches([baseWithoutAllOf, ...branches])
      for (const k of Object.keys(out)) delete out[k]
      Object.assign(out, merged)
    }
  }

  // anyOf / oneOf 归一化
  for (const comboKey of ['oneOf', 'anyOf'] as const) {
    const branches = out[comboKey]
    if (!Array.isArray(branches) || branches.length === 0) continue
    const recordBranches = branches.filter(isRecord)
    const nullCount = recordBranches.filter(isNullSchema).length
    const nonNull = recordBranches.filter((b) => !isNullSchema(b))

    // 可空单分支：[T, null] -> type: [T, "null"]
    if (nullCount > 0 && nonNull.length === 1) {
      const sole = nonNull[0]!
      const ownDesc = typeof out.description === 'string' ? out.description : undefined
      delete out[comboKey]
      const merged: JsonRecord = { ...sole, ...out }
      if (typeof sole.type === 'string') {
        merged.type = sole.type === 'null' ? 'null' : [sole.type, 'null']
      } else if (Array.isArray(sole.type)) {
        const list = sole.type.filter((t): t is string => typeof t === 'string')
        merged.type = list.includes('null') ? list : [...list, 'null']
      }
      if (Array.isArray(merged.enum) && !merged.enum.includes(null)) {
        merged.enum = [...merged.enum, null]
      }
      if (ownDesc) merged.description = ownDesc
      for (const k of Object.keys(out)) delete out[k]
      Object.assign(out, merged)
      continue
    }

    // 多变体联合：生成契约摘要提示，并将 oneOf 转为 CloudCode 更易接受的 anyOf
    if (recordBranches.length > 1) {
      const summaries = recordBranches.slice(0, 6).map((b) => clipText(summarizeVariant(b), MAX_VARIANT_SUMMARY_CHARS))
      const suffix = recordBranches.length > 6 ? ` (+${recordBranches.length - 6} more)` : ''
      const label = comboKey === 'oneOf' ? 'Variants' : 'Accepts anyOf'
      appendHint(out, clipText(`${label}: ${summaries.join(' | ')}${suffix}`, MAX_VARIANT_HINT_CHARS))
      if (comboKey === 'oneOf') {
        delete out.oneOf
        if (!out.anyOf) out.anyOf = recordBranches
      }
    }
  }

  return out
}

/* ── 2. 数组 items 补齐 ────────────────────────────────────────────── */

const PERMISSIVE_LEAF_TYPES = ['string', 'number', 'boolean', 'object', 'null'] as const

function permissiveItemsSchema(): JsonRecord {
  return {
    anyOf: PERMISSIVE_LEAF_TYPES.map((type) => ({ type })),
  }
}

function nodeDeclaresArray(node: JsonRecord): boolean {
  if (node.type === 'array') return true
  if (Array.isArray(node.type)) return node.type.includes('array')
  return false
}

function isTypelessItems(items: unknown): boolean {
  if (items === undefined || items === null || items === true) return true
  if (items === false || Array.isArray(items) || !isRecord(items)) return false
  if (typeof items.$ref === 'string' && items.$ref.length > 0) return false
  if (typeof items.type === 'string' && items.type.length > 0) return false
  if (Array.isArray(items.type) && items.type.length > 0) return false
  return !items.anyOf && !items.oneOf && !items.allOf
}

function dedupeSchemas(parts: readonly JsonRecord[]): JsonRecord[] {
  const unique: JsonRecord[] = []
  const seen = new Set<string>()
  for (const part of parts) {
    const sig = JSON.stringify(part)
    if (!seen.has(sig)) {
      seen.add(sig)
      unique.push(part)
    }
  }
  return unique
}

function ensureArrayItemsWalk(node: unknown): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) ensureArrayItemsWalk(item)
    return
  }
  const rec = node as JsonRecord
  for (const key of ['additionalProperties', 'unevaluatedProperties', 'unevaluatedItems', 'items'] as const) {
    ensureArrayItemsWalk(rec[key])
  }
  for (const key of ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const) {
    if (Array.isArray(rec[key])) {
      for (const item of rec[key]) ensureArrayItemsWalk(item)
    }
  }
  for (const key of ['properties', 'patternProperties', 'dependentSchemas'] as const) {
    if (isRecord(rec[key])) {
      for (const child of Object.values(rec[key])) ensureArrayItemsWalk(child)
    }
  }

  if (!nodeDeclaresArray(rec)) return

  // JSON Schema 2020-12 元组 prefixItems -> 折叠为 items 联合，避免 CloudCode 报 items missing
  if (Array.isArray(rec.prefixItems) && isTypelessItems(rec.items)) {
    const tupleParts = rec.prefixItems.filter(isRecord)
    delete rec.prefixItems
    if (tupleParts.length > 0) {
      const unique = dedupeSchemas(tupleParts)
      rec.items = unique.length === 1 ? unique[0] : { anyOf: unique }
      appendHint(rec, 'tuple items converted to list')
      return
    }
  }

  // 旧式 tuple items: [...] -> 折叠为 items 联合
  if (Array.isArray(rec.items)) {
    const tupleParts = rec.items.filter(isRecord)
    if (tupleParts.length > 0) {
      const unique = dedupeSchemas(tupleParts)
      rec.items = unique.length === 1 ? unique[0] : { anyOf: unique }
      appendHint(rec, 'tuple items converted to list')
    } else {
      rec.items = permissiveItemsSchema()
    }
    return
  }

  if (!isTypelessItems(rec.items)) return

  const existing = isRecord(rec.items) ? { ...rec.items } : {}
  if (isRecord(existing.properties) || existing.additionalProperties !== undefined) {
    rec.items = { ...existing, type: 'object' }
    return
  }
  if (Array.isArray(existing.enum) && existing.enum.length > 0) {
    const types = [...new Set(existing.enum.map((v) => (v === null ? 'null' : typeof v)))]
    if (types.length === 1 && (types[0] === 'string' || types[0] === 'number' || types[0] === 'boolean')) {
      rec.items = { ...existing, type: types[0] }
      return
    }
  }
  rec.items = { ...existing, ...permissiveItemsSchema() }
}

export function sanitizeToolParameters(parameters: ToolSchema['parameters']): ToolSchema['parameters'] {
  if (!isRecord(parameters)) return parameters
  const ctx: ExpandContext = { root: parameters, inlinedNodes: 0 }
  const expanded = expandNode(parameters, ctx, 0, new Set(['#']))
  if (!isRecord(expanded)) return parameters
  ensureArrayItemsWalk(expanded)
  return expanded as ToolSchema['parameters']
}

export function sanitizeToolSchema(tool: ToolSchema): ToolSchema {
  return {
    ...(tool.deferLoading ? { deferLoading: true as const } : {}),
    name: tool.name,
    description: tool.description,
    parameters: sanitizeToolParameters(tool.parameters),
  }
}
