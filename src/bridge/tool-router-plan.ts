/**
 * MCP 工具暴露预算规划与溢出路由合成（纯函数，无 IO）。
 *
 * `agy 1.5+` 对暴露给模型的 MCP 工具存在全局 `20,000` customization tokens 上限
 * （`ceil(utf8Bytes / 3)`，且每工具附加 ~340 B 的 `toolSummary` 与前缀开销）以及 64 字符全名上限。
 *
 * 采用「Schema 清洗 + 固定截断阶梯 + 单一溢出路由 `dsh_call_tool`」策略：
 * 1. 先经 `sanitizeToolSchema` 完成 RE2 / `items` / `$ref` 兼容性清洗；
 * 2. 短名超 41 字符（加最坏前缀 >64 字符）或含非法字符的工具无条件收口至 `dsh_call_tool`；
 * 3. 若总估算超预算，按固定阶梯（240 B → 96 B → 0 B）裁剪描述；
 * 4. 若仍超出硬阈值，按 `deferLoading → mcp__* → 非核心` 将长尾工具收口至 `dsh_call_tool`，
 *    并为留下的核心直出工具重新放宽描述阶梯。
 */
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { isRecord, utf8Bytes } from '../core/guards.js'
import { sanitizeToolSchema } from './tool-schema.js'

export const BRIDGE_ROUTER_TOOL_NAME = 'dsh_call_tool'
/** `agy 1.5.25` 强制校验 MCP 工具全名不超过 64 字符且仅含合法标识符字符。 */
export const MCP_TOOL_MAX_FULL_NAME_LEN = 64
/** 私有桥最坏前缀 `mcp_dsh-tools_<8位hex>_` 占 23 字符，剩余短名安全上限 41 字符。 */
export const MCP_BRIDGE_MAX_PREFIX_LEN = 23
export const MCP_TOOL_MAX_SHORT_NAME_LEN = MCP_TOOL_MAX_FULL_NAME_LEN - MCP_BRIDGE_MAX_PREFIX_LEN
/** 对齐 `agy 1.5.30` `shared.ValidateToolName`（`^[a-zA-Z0-9_-]{1,64}$`，禁止 `.`）。 */
const MCP_DIRECT_TOOL_NAME_RE = /^[A-Za-z0-9_-]+$/

/** 判断工具短名加上最坏前缀后是否超长（>64 字符）或含非法字符，须强制收口至 `dsh_call_tool`。 */
export function requiresRouterForNameSafety(name: string): boolean {
  return name.length === 0 || name.length > MCP_TOOL_MAX_SHORT_NAME_LEN || !MCP_DIRECT_TOOL_NAME_RE.test(name)
}

export const MCP_TOOLS_SAFE_BUDGET_BYTES = 40_000
export const MCP_TOOLS_HARD_BUDGET_BYTES = 46_000
export const MCP_TOOL_OVERHEAD_BYTES = 340
export const MCP_TOOLS_MIN_BUDGET_BYTES = 10_000
export const MIN_TEXT_BYTES = 24
export const MCP_TOOL_ALWAYS_LOAD_META: Readonly<Record<string, unknown>> = Object.freeze({
  'antigravity/alwaysLoad': true,
})

const COMPACT_STEPS: ReadonlyArray<{ readonly toolDesc: number; readonly propDesc: number }> = [
  { toolDesc: 360, propDesc: 240 },
  { toolDesc: 160, propDesc: 96 },
  { toolDesc: 0, propDesc: 0 },
]

/** 高频核心工具：溢出路由时最后才考虑折叠，优先保留为一等直出工具。 */
const CORE_DIRECT_TOOL_NAMES = new Set([
  'bash',
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'read_image',
  'ask_user_question',
  'subagent',
  'subagent_fork',
  'list_agents',
  'send_message',
  'wait_agent',
  'web_search',
  'web_fetch',
  'working_directory',
  'present',
  'job_list',
  'job_output',
  'job_kill',
  'plugin_manager',
  'workflow',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'memory_read',
  'memory_search',
  'memory_remember',
  'memory_update',
  'timeline_tree',
  'timeline_tasks',
  'timeline_read',
  'timeline_pull',
  'timeline_reply',
  'create_goal',
  'get_goal',
  'update_goal',
])

export interface ToolBudgetOptions {
  maxBytes?: number
  hardBudgetBytes?: number
  perToolOverheadBytes?: number
  /** 为 `false` 时关闭溢出路由，仅执行 Schema 清洗与阶梯压缩。默认 `true`。 */
  allowOverflowRouter?: boolean
}

export interface ExposedToolsPlan {
  readonly routerName?: string
  readonly exposed: readonly ToolSchema[]
  readonly routedNames: readonly string[]
  readonly rawBytes: number
  readonly exposedBytes: number
  readonly estimatedAgyBytes: number
  readonly estimatedAgyTokens: number
  readonly compacted: boolean
}

/** 本地估算 customization 用量：`ceil(UTF-8 bytes / 3)`。 */
export function agyTokens(text: string): number {
  return Math.ceil(utf8Bytes(text) / 3)
}

/**
 * 按 UTF-8 字节上限安全裁剪描述文本：
 * - 先剥离末尾 `Examples?: ...` 块，能直接塞下则不加省略号；
 * - 否则按完整码点截断并尽量收束在句末边界；
 * - 若截断上限低于 `MIN_TEXT_BYTES`（24 B），直接返回 `undefined` 丢弃碎片。
 */
export function cutUtf8Text(text: string, maxBytes: number): string | undefined {
  if (utf8Bytes(text) <= maxBytes) return text
  const bare = text.replace(/\s*\bExamples?:[\s\S]*$/i, '').trimEnd()
  if (bare.length > 0 && utf8Bytes(bare) <= maxBytes) return bare
  if (maxBytes < MIN_TEXT_BYTES) return undefined
  const ellipsisBytes = utf8Bytes('…')
  const room = maxBytes - ellipsisBytes
  if (room < 4) return undefined
  const source = bare.length > 0 ? bare : text
  let out = ''
  let used = 0
  for (const ch of source) {
    const chBytes = utf8Bytes(ch)
    if (used + chBytes > room) break
    out += ch
    used += chBytes
  }
  const stop = Math.max(out.lastIndexOf('. '), out.lastIndexOf('; '), out.lastIndexOf('。'), out.lastIndexOf('；'))
  if (stop > out.length / 2) {
    out = out.slice(0, stop + 1)
  }
  const trimmed = out.trimEnd()
  return trimmed.length > 0 ? `${trimmed}…` : undefined
}

function walkSchemaWithCap(node: unknown, propCap: number): unknown {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((item) => walkSchemaWithCap(item, propCap))
  if (!isRecord(node)) return node
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'description' && typeof value === 'string') {
      const next = propCap <= 0 ? undefined : cutUtf8Text(value, propCap)
      if (next !== undefined) out.description = next
      continue
    }
    out[key] = walkSchemaWithCap(value, propCap)
  }
  return out
}

function trimToolDescriptions(tool: ToolSchema, toolCap: number, propCap: number): ToolSchema {
  return {
    ...(tool.deferLoading ? { deferLoading: true as const } : {}),
    name: tool.name,
    description: toolCap <= 0 ? '' : (cutUtf8Text(tool.description, toolCap) ?? ''),
    parameters: walkSchemaWithCap(tool.parameters, propCap) as ToolSchema['parameters'],
  }
}

function serializedToolBytes(tool: ToolSchema): number {
  return utf8Bytes(JSON.stringify(tool))
}

function serializedToolsBytes(tools: readonly ToolSchema[]): number {
  return utf8Bytes(JSON.stringify(tools))
}

function estimatedAgyBytesFor(tools: readonly ToolSchema[], overhead: number): number {
  return serializedToolsBytes(tools) + tools.length * overhead
}

function estimatedAgyTokensFor(tools: readonly ToolSchema[], overhead: number): number {
  let tokens = 0
  for (const tool of tools) {
    tokens += Math.ceil((serializedToolBytes(tool) + overhead) / 3)
  }
  return tokens
}

function compactToBudget(
  tools: readonly ToolSchema[],
  maxBytes: number,
  overhead: number,
  maxTokensOverride?: number,
): { tools: readonly ToolSchema[]; compacted: boolean } {
  if (tools.length === 0) return { tools, compacted: false }
  const maxTokens = maxTokensOverride ?? Math.floor(maxBytes / 3)
  const schemaBudget = Math.max(0, maxBytes - tools.length * overhead)
  const fits = (list: readonly ToolSchema[]): boolean =>
    estimatedAgyTokensFor(list, overhead) <= maxTokens &&
    estimatedAgyBytesFor(list, overhead) <= maxBytes &&
    serializedToolsBytes(list) <= schemaBudget

  if (fits(tools)) return { tools, compacted: false }

  let current: readonly ToolSchema[] = tools
  for (const step of COMPACT_STEPS) {
    current = tools.map((tool) => trimToolDescriptions(tool, step.toolDesc, step.propDesc))
    if (fits(current)) return { tools: current, compacted: true }
  }
  return { tools: current, compacted: true }
}

export function buildRouterToolSchema(
  routedNames: readonly string[],
  routerName: string = BRIDGE_ROUTER_TOOL_NAME,
): ToolSchema {
  const preview = cutUtf8Text(routedNames.slice(0, 10).join(', '), 1024) ?? ''
  const more = routedNames.length > 10 ? ` (+${routedNames.length - 10} more)` : ''
  return {
    name: routerName,
    description: `Call any overflow DSH tool by exact short name (${routedNames.length} tools: ${preview}${more}), or set describe=true to inspect full uncompressed schema of any DSH tool. See <dsh-tool-signatures>.`,
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Exact DSH short tool name listed in <dsh-tool-signatures>.',
        },
        arguments: {
          type: 'object',
          description: 'JSON object matching the target tool parameters.',
        },
        describe: {
          type: 'boolean',
          description:
            'When true, return the full uncompressed description and parameter schema for `name` without executing it.',
        },
      },
      required: ['name'],
    },
  }
}

/** 计算溢出路由淘汰优先级（返回值越小越先被收口到 `dsh_call_tool`）。 */
function overflowEvictionTier(tool: ToolSchema): number {
  if (tool.deferLoading === true) return 0
  if (tool.name.startsWith('mcp__')) return 1
  if (!CORE_DIRECT_TOOL_NAMES.has(tool.name)) return 2
  return 3
}

/**
 * 规划暴露给 `agy` 的 MCP 工具集：
 * - 先经 `sanitizeToolSchema` 完成兼容性清洗与装饰键剥离；
 * - 超长/非法字符工具名无条件收口至 `dsh_call_tool`；
 * - 其余工具走固定阶梯（240 B → 96 B → 0 B）压缩，超出硬预算时将低优先级长尾工具收口到 `dsh_call_tool`。
 */
export function planExposedTools(tools: readonly ToolSchema[], options?: ToolBudgetOptions): ExposedToolsPlan {
  const overhead = options?.perToolOverheadBytes ?? MCP_TOOL_OVERHEAD_BYTES
  const hardBudget = options?.hardBudgetBytes ?? Math.max(options?.maxBytes ?? 0, MCP_TOOLS_HARD_BUDGET_BYTES)
  const safeBudget = Math.min(options?.maxBytes ?? MCP_TOOLS_SAFE_BUDGET_BYTES, hardBudget)
  const safeTokens = Math.floor(safeBudget / 3)
  const hardTokens = Math.floor(hardBudget / 3)
  const allowRouter = options?.allowOverflowRouter !== false

  if (tools.length === 0) {
    return {
      exposed: tools,
      routedNames: [],
      rawBytes: 0,
      exposedBytes: 0,
      estimatedAgyBytes: 0,
      estimatedAgyTokens: 0,
      compacted: false,
    }
  }

  const rawBytes = serializedToolsBytes(tools)
  const sanitized = tools.map((tool) => sanitizeToolSchema(tool))
  const sanitizedBytes = serializedToolsBytes(sanitized)
  const sanitizedChanged = sanitizedBytes !== rawBytes
  const names = new Set(sanitized.map((tool) => tool.name))
  let routerName: string = BRIDGE_ROUTER_TOOL_NAME
  for (let suffix = 1; names.has(routerName); suffix++) routerName = `${BRIDGE_ROUTER_TOOL_NAME}_${suffix}`

  // 前置硬规则（agy 1.5.25）：凡加最坏前缀后超过 64 字符或含非法字符的工具名，
  // 无论总字节预算是否超限，均无条件收口至 `dsh_call_tool`，避免被 agy 静默拒载。
  const forcedRoutedIndices = new Set<number>()
  for (let i = 0; i < sanitized.length; i += 1) {
    if (requiresRouterForNameSafety(sanitized[i]!.name)) forcedRoutedIndices.add(i)
  }

  const firstPass = compactToBudget(sanitized, safeBudget, overhead)
  const firstExposedBytes = serializedToolsBytes(firstPass.tools)
  const firstEst = firstExposedBytes + firstPass.tools.length * overhead
  const firstTokens = estimatedAgyTokensFor(firstPass.tools, overhead)

  if (forcedRoutedIndices.size === 0 && firstEst <= hardBudget && firstTokens <= hardTokens) {
    return {
      exposed: firstPass.tools,
      routedNames: [],
      rawBytes,
      exposedBytes: firstExposedBytes,
      estimatedAgyBytes: firstEst,
      estimatedAgyTokens: firstTokens,
      compacted: firstPass.compacted || sanitizedChanged,
    }
  }
  if (!allowRouter) throw new RangeError('MCP 工具名或预算超限，且溢出路由已禁用')
  const collectRoutedNames = (indices: ReadonlySet<number>): string[] => {
    const names: string[] = []
    for (let i = 0; i < sanitized.length; i += 1) {
      if (indices.has(i)) names.push(sanitized[i]!.name)
    }
    return names
  }

  const buildWithRouter = (
    indices: ReadonlySet<number>,
  ): {
    exposed: readonly ToolSchema[]
    routedNames: string[]
    exposedBytes: number
    estimatedAgyBytes: number
    estimatedAgyTokens: number
  } => {
    const directRaw: ToolSchema[] = []
    const routedNames: string[] = []
    for (let i = 0; i < sanitized.length; i += 1) {
      if (indices.has(i)) routedNames.push(sanitized[i]!.name)
      else directRaw.push(sanitized[i]!)
    }
    const routerTool = buildRouterToolSchema(routedNames, routerName)
    const routerBytes = serializedToolBytes(routerTool)
    const routerCost = routerBytes + overhead
    const routerTokens = Math.ceil(routerCost / 3)
    const commaBytes = directRaw.length > 0 ? 1 : 0
    // 溢出工具移走后，为留下的直出核心工具在真实剩余预算（字节 + token）内重新跑阶梯压缩
    const directBudget = Math.max(0, safeBudget - routerCost - commaBytes)
    const directMaxTokens = Math.max(0, safeTokens - routerTokens)
    const directPass = compactToBudget(directRaw, directBudget, overhead, directMaxTokens)
    const exposed = [...directPass.tools, routerTool]
    const exposedBytes = serializedToolsBytes(exposed)
    return {
      exposed,
      routedNames,
      exposedBytes,
      estimatedAgyBytes: exposedBytes + exposed.length * overhead,
      estimatedAgyTokens: estimatedAgyTokensFor(exposed, overhead),
    }
  }

  // 存在强制收口工具（超长/非法名）时，也必须基于真实路由工具体积校验 hardBudget 与 hardTokens
  if (forcedRoutedIndices.size > 0) {
    const forcedOnly = buildWithRouter(forcedRoutedIndices)
    if (forcedOnly.estimatedAgyBytes <= hardBudget && forcedOnly.estimatedAgyTokens <= hardTokens) {
      return { ...forcedOnly, routerName, rawBytes, compacted: true }
    }
  }

  // 按最紧裁剪水位测量单工具字节与 token，避免未裁剪描述干扰淘汰判断
  const tightStep = COMPACT_STEPS[COMPACT_STEPS.length - 1]!
  const tightTools = sanitized.map((tool) => trimToolDescriptions(tool, tightStep.toolDesc, tightStep.propDesc))
  const sizeByIndex = tightTools.map((tool) => serializedToolBytes(tool))
  const tokensByIndex = sizeByIndex.map((bytes) => Math.ceil((bytes + overhead) / 3))

  // 按优先级与体积排序决定收口顺序：先强制收口（超长/非法字符），再 deferLoading、mcp__*、非核心、核心。
  const candidates = sanitized
    .map((tool, index) => ({
      index,
      tier: overflowEvictionTier(tool),
      bytes: sizeByIndex[index]!,
      tokens: tokensByIndex[index]!,
    }))
    .filter((candidate) => !forcedRoutedIndices.has(candidate.index))
    .sort((a, b) => a.tier - b.tier || b.bytes - a.bytes || a.index - b.index)

  const routedIndices = new Set<number>(forcedRoutedIndices)
  let directBytesSum = 0
  let directTokensSum = 0
  let directCount = 0
  for (let i = 0; i < sanitized.length; i += 1) {
    if (!routedIndices.has(i)) {
      directBytesSum += sizeByIndex[i]!
      directTokensSum += tokensByIndex[i]!
      directCount += 1
    }
  }

  // 动态基于真实 buildRouterToolSchema(routedNames) 计算路由工具序列化字节与 token，杜绝低估
  const measureCurrentWithRouter = (): { estBytes: number; estTokens: number } => {
    const routerTool = buildRouterToolSchema(collectRoutedNames(routedIndices), routerName)
    const routerBytes = serializedToolBytes(routerTool)
    const routerCost = routerBytes + overhead
    const routerTokens = Math.ceil(routerCost / 3)
    const totalCount = directCount + 1
    const jsonBytes = 2 + directBytesSum + routerBytes + Math.max(0, totalCount - 1)
    return {
      estBytes: jsonBytes + totalCount * overhead,
      estTokens: directTokensSum + routerTokens,
    }
  }

  const minDirectKeep = Math.min(8, Math.max(0, sanitized.length - forcedRoutedIndices.size - 1))

  for (const candidate of candidates) {
    if (routedIndices.size > 0) {
      const current = measureCurrentWithRouter()
      const fitsSafe = current.estBytes <= safeBudget && current.estTokens <= safeTokens
      if (fitsSafe) break
      const fitsHard = current.estBytes <= hardBudget && current.estTokens <= hardTokens
      if (fitsHard && directCount <= minDirectKeep) break
    }
    routedIndices.add(candidate.index)
    directBytesSum -= candidate.bytes
    directTokensSum -= candidate.tokens
    directCount -= 1
  }

  const finalPlan = buildWithRouter(routedIndices)
  if (finalPlan.estimatedAgyBytes > hardBudget || finalPlan.estimatedAgyTokens > hardTokens)
    throw new RangeError('MCP 工具路由仍超出硬预算')
  return { ...finalPlan, routerName, rawBytes, compacted: true }
}
