/**
 * 工具参数签名渲染、参数预检与缺失提示生成（纯函数，无 IO）。
 *
 * 暴露预算规划与溢出路由合成已拆分至 `./tool-router-plan.ts`，此处统一重导出以保持调用方兼容。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { isRecord } from '../core/guards.js'
import { type ExposedToolsPlan, planExposedTools } from './tool-router-plan.js'

export {
  agyTokens,
  BRIDGE_ROUTER_TOOL_NAME,
  buildRouterToolSchema,
  cutUtf8Text,
  type ExposedToolsPlan,
  MCP_BRIDGE_MAX_PREFIX_LEN,
  MCP_TOOL_ALWAYS_LOAD_META,
  MCP_TOOL_MAX_FULL_NAME_LEN,
  MCP_TOOL_MAX_SHORT_NAME_LEN,
  MCP_TOOL_OVERHEAD_BYTES,
  MCP_TOOLS_HARD_BUDGET_BYTES,
  MCP_TOOLS_MIN_BUDGET_BYTES,
  MCP_TOOLS_SAFE_BUDGET_BYTES,
  MIN_TEXT_BYTES,
  planExposedTools,
  requiresRouterForNameSafety,
  type ToolBudgetOptions,
} from './tool-router-plan.js'

export interface ToolArgumentIssues {
  missing: string[]
  unknown: string[]
}

const MAX_ENUM_VALUES = 6
const MAX_UNION_PARTS = 4
const MAX_PATTERN_CHARS = 48
const MAX_FULL_SCHEMA_CHARS = 12_000

function requiredKeys(parameters: unknown): string[] {
  const required = isRecord(parameters) ? parameters.required : undefined
  return Array.isArray(required) ? required.filter((key): key is string => typeof key === 'string') : []
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function formatNumericRange(node: Record<string, unknown>): string | undefined {
  const min = finiteNumber(node.minimum)
  const exMin = finiteNumber(node.exclusiveMinimum)
  const max = finiteNumber(node.maximum)
  const exMax = finiteNumber(node.exclusiveMaximum)
  const parts: string[] = []
  const hasMin = min !== undefined || exMin !== undefined
  const hasMax = max !== undefined || exMax !== undefined
  if (hasMin && hasMax) {
    const lo = exMin !== undefined ? `>${exMin}` : `${min}`
    const hi = exMax !== undefined ? `<${exMax}` : `${max}`
    parts.push(`${lo}..${hi}`)
  } else if (exMin !== undefined) {
    parts.push(`>${exMin}`)
  } else if (min !== undefined) {
    parts.push(`>=${min}`)
  } else if (exMax !== undefined) {
    parts.push(`<${exMax}`)
  } else if (max !== undefined) {
    parts.push(`<=${max}`)
  }
  const multiple = finiteNumber(node.multipleOf)
  if (multiple !== undefined && multiple > 0) parts.push(`step ${multiple}`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

function formatCountRange(min: number | undefined, max: number | undefined, prefix = ''): string | undefined {
  if (min !== undefined && max !== undefined) return `${prefix}${min}..${max}`
  if (min !== undefined) return `${prefix}>=${min}`
  if (max !== undefined) return `${prefix}<=${max}`
  return undefined
}

function formatStringConstraints(node: Record<string, unknown>): string | undefined {
  const parts: string[] = []
  if (typeof node.format === 'string' && node.format.trim().length > 0) {
    parts.push(node.format.trim())
  }
  const len = formatCountRange(finiteNumber(node.minLength), finiteNumber(node.maxLength), 'len ')
  if (len) parts.push(len)
  if (typeof node.pattern === 'string' && node.pattern.length > 0) {
    const compact = node.pattern.replace(/[\r\n]+/g, ' ')
    const shown = compact.length > MAX_PATTERN_CHARS ? `${compact.slice(0, MAX_PATTERN_CHARS)}…` : compact
    parts.push(`/${shown}/`)
  }
  return parts.length > 0 ? parts.join(', ') : undefined
}

function renderType(schema: unknown, depth = 0): string {
  if (!isRecord(schema)) return 'any'
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const values = schema.enum.slice(0, MAX_ENUM_VALUES).map((value) => JSON.stringify(value))
    return schema.enum.length > MAX_ENUM_VALUES ? `${values.join('|')}|…` : values.join('|')
  }
  if (schema.const !== undefined) return JSON.stringify(schema.const)
  for (const key of ['anyOf', 'oneOf'] as const) {
    const parts = schema[key]
    if (Array.isArray(parts) && parts.length > 0 && depth < 2) {
      return parts
        .slice(0, MAX_UNION_PARTS)
        .map((part) => renderType(part, depth + 1))
        .join('|')
    }
  }
  const type = schema.type
  if (Array.isArray(type)) return type.filter((item): item is string => typeof item === 'string').join('|') || 'any'
  if (type === 'array') {
    const base = depth < 2 ? `${renderType(schema.items, depth + 1)}[]` : 'array'
    const range = formatCountRange(finiteNumber(schema.minItems), finiteNumber(schema.maxItems))
    return range ? `${base}(${range})` : base
  }
  if (type === 'integer' || type === 'number') {
    const range = formatNumericRange(schema)
    return range ? `${type}(${range})` : type
  }
  if (type === 'string') {
    const constraints = formatStringConstraints(schema)
    return constraints ? `string(${constraints})` : 'string'
  }
  if (typeof type === 'string') return type
  return 'any'
}

export function renderToolSignature(tool: ToolSchema): string {
  const parameters = isRecord(tool.parameters) ? tool.parameters : undefined
  const properties = isRecord(parameters?.properties) ? parameters.properties : {}
  const required = new Set(requiredKeys(parameters))
  const names = Object.keys(properties)
  const ordered = [
    ...requiredKeys(parameters).filter((name, index, all) => all.indexOf(name) === index),
    ...names.filter((name) => !required.has(name)),
  ]
  const parts = ordered.map((name) => `${name}${required.has(name) ? '' : '?'}: ${renderType(properties[name])}`)
  return `${tool.name}(${parts.join(', ')})`
}

export function renderToolSignatures(
  tools: readonly ToolSchema[],
  plan: ExposedToolsPlan = planExposedTools(tools),
): string | undefined {
  if (tools.length === 0) return undefined
  const routedSet = new Set(plan.routedNames)
  const header = [
    '随会话工具的参数签名（参数名必须与此逐字一致）：',
    '- 工具在 agent 侧的名字是 `mcp_dsh-tools_<会话后缀>_<短名>`（以 agent 声明的工具列表为准）；下面按短名列出，参数形状相同。',
    '- 若 agent 的工具声明还包含额外参数（例如 toolSummary），按声明一并提供；那类参数属于 agent 自己的元数据，不会转交给 DSH。',
    '- 不带 ? 的参数是必填项，不得省略；带 ? 的是可选项。',
    '- 不要沿用 agy 原生工具的参数名（如 path / AbsolutePath / CommandLine），也不要自造别名。',
    '- 调用前先对照签名补齐全部必填参数；说明类必填参数（如 description）也必须提供。',
  ]
  if (routedSet.size > 0) {
    header.push(
      `- 标有 \`[via ${plan.routerName}]\` 的工具已收口至统一路由工具 \`mcp_dsh-tools_<会话后缀>_${plan.routerName}\`，调用时传入 \`{ "name": "<短名>", "arguments": { ... } }\`；未标注的工具照常直接调用。`,
      `- 若需查看任意工具（含被压缩或已收口工具）未压缩的完整说明与参数约束，调用 \`mcp_dsh-tools_<会话后缀>_${plan.routerName}\` 传入 \`{ "name": "<短名>", "describe": true }\`（桥侧本地即时返回，不执行工具）。`,
    )
  }
  return [
    ...header,
    ...tools.map(
      (tool) => `- ${renderToolSignature(tool)}${routedSet.has(tool.name) ? ` [via ${plan.routerName}]` : ''}`,
    ),
  ].join('\n')
}

export function inspectToolArguments(tool: Pick<ToolSchema, 'parameters'>, args: unknown): ToolArgumentIssues {
  const input = isRecord(args) ? args : {}
  const properties =
    isRecord(tool.parameters) && isRecord(tool.parameters.properties) ? tool.parameters.properties : undefined
  const missing = requiredKeys(tool.parameters).filter((key) => !Object.hasOwn(input, key) || input[key] === undefined)
  const unknown = properties ? Object.keys(input).filter((key) => !Object.hasOwn(properties, key)) : []
  return { missing: [...new Set(missing)], unknown }
}

export function safeKeyNames(keys: readonly string[], limit = 8): string[] {
  return keys.filter((key) => /^[A-Za-z_][\w.-]{0,39}$/.test(key)).slice(0, limit)
}

/** 渲染单个 DSH 工具未压缩的完整说明与参数 schema，供桥侧本地查表即时返回。 */
export function formatFullToolSchema(tool: ToolSchema): string {
  const lines = [`### ${tool.name}`, `Signature: ${renderToolSignature(tool)}`]
  const desc = tool.description.trim()
  if (desc) lines.push(`Description: ${desc}`)
  const paramsJson = JSON.stringify(tool.parameters, null, 2)
  const body =
    paramsJson.length > MAX_FULL_SCHEMA_CHARS
      ? `${paramsJson.slice(0, MAX_FULL_SCHEMA_CHARS)}\n…(truncated)`
      : paramsJson
  lines.push(`Parameters:\n${body}`)
  return lines.join('\n')
}

/** 为缺参报错提取缺失字段的原始约束与说明，避免模型反复盲猜。 */
export function formatMissingParameterHints(tool: ToolSchema, missing: readonly string[]): string {
  const properties =
    isRecord(tool.parameters) && isRecord(tool.parameters.properties) ? tool.parameters.properties : undefined
  if (!properties) return ''
  const hints: string[] = []
  for (const key of missing) {
    const prop = properties[key]
    if (!isRecord(prop)) continue
    const desc = typeof prop.description === 'string' ? prop.description.trim() : ''
    const typeText = renderType(prop)
    if (desc) {
      const compactDesc = desc.length > 240 ? `${desc.slice(0, 240)}…` : desc
      hints.push(`- ${key} (${typeText}): ${compactDesc}`)
    }
  }
  return hints.length > 0 ? `\n缺失参数说明：\n${hints.join('\n')}` : ''
}
