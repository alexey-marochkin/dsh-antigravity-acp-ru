/**
 * MCP 桥多会话作用域（`BridgeScope`）注册表、工具路由与 park/deliver 状态机。
 */
import { createHash, randomBytes } from 'node:crypto'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { isRecord } from '../core/guards.js'
import type {
  BridgeParkedCall,
  BridgeToolResult,
  McpCallToolResult,
  McpToolDefinition,
  ScopeBridgeDiagnostic,
  ToolsListedDiagnostic,
} from './mcp-types.js'
import { AGY_BRIDGE_ERROR, BRIDGE_MCP_SERVER_NAME, matchesBridgeToken } from './mcp-types.js'
import type { ExposedToolsPlan } from './tool-args.js'
import {
  formatFullToolSchema,
  formatMissingParameterHints,
  inspectToolArguments,
  MCP_TOOL_ALWAYS_LOAD_META,
  planExposedTools,
  renderToolSignature,
  safeKeyNames,
} from './tool-args.js'

export const DEFAULT_SCOPE_OWNER = '__default__'
const MAX_SCOPES = 128

export type ToolListNotifier = (notification: { method: 'notifications/tools/list_changed' }) => Promise<void>

export interface PendingEntry {
  owner: string
  call: BridgeParkedCall
  settle: (result: McpCallToolResult) => void
  sendNotification?: ToolListNotifier
}

export interface BridgeScope {
  readonly owner: string
  token: string
  generation: number
  valid: boolean
  tools: readonly ToolSchema[]
  exposedPlan: ExposedToolsPlan
  toolsFingerprint: string
  toolsVersion: number
  lastListedVersion: number | undefined
  lastNotifiedVersion: number | undefined
  httpRequests: number
  lastHttpStatus: number | undefined
  lastHttpMethod: string | undefined
  readonly sessionIds: Set<string>
  readonly pending: Map<string, PendingEntry>
  readonly listeners: Set<(call: BridgeParkedCall) => void>
}

export const EMPTY_PLAN: ExposedToolsPlan = {
  exposed: [],
  routedNames: [],
  rawBytes: 0,
  exposedBytes: 0,
  estimatedAgyBytes: 0,
  estimatedAgyTokens: 0,
  compacted: false,
}

const ROUTER_PREFIX_RE = new RegExp(`^mcp_${BRIDGE_MCP_SERVER_NAME}_(?:[0-9a-f]{8}_)?`, 'i')

function fingerprintTools(tools: readonly ToolSchema[]): string {
  if (tools.length === 0) return ''
  return createHash('sha256').update(JSON.stringify(tools)).digest('hex')
}

export interface BridgeScopeManagerOptions {
  defaultToken?: string
  onToolsListed?: (diag: ToolsListedDiagnostic) => void
  onError?: (context: string, error: unknown) => void
}

export class BridgeScopeManager {
  readonly #onToolsListed: ((diag: ToolsListedDiagnostic) => void) | undefined
  readonly #onError: ((context: string, error: unknown) => void) | undefined
  readonly #scopes = new Map<string, BridgeScope>()
  readonly #callOwners = new Map<string, string>()
  /** 实例级 48-bit 随机前缀，确保桥重建、插件重载或 DSH 重启后 #callSeq 归零也不会与历史会话日志中的 callId 撞号（Issue #17）。 */
  readonly #instanceId = randomBytes(6).toString('hex')
  #closed = false
  #callSeq = 0

  constructor(options: BridgeScopeManagerOptions = {}) {
    this.#onToolsListed = options.onToolsListed
    this.#onError = options.onError
    this.getOrCreateScope(DEFAULT_SCOPE_OWNER, options.defaultToken)
  }

  get closed(): boolean {
    return this.#closed
  }

  markClosed(): void {
    this.#closed = true
  }

  getOrCreateScope(owner: string, initialToken?: string): BridgeScope {
    const existing = this.#scopes.get(owner)
    if (existing) {
      this.#touchScope(existing)
      return existing
    }
    const created: BridgeScope = {
      owner,
      token: initialToken ?? randomBytes(32).toString('hex'),
      generation: 0,
      valid: true,
      tools: [],
      exposedPlan: EMPTY_PLAN,
      toolsFingerprint: '',
      toolsVersion: 0,
      lastListedVersion: undefined,
      lastNotifiedVersion: undefined,
      httpRequests: 0,
      lastHttpStatus: undefined,
      lastHttpMethod: undefined,
      sessionIds: new Set(),
      pending: new Map(),
      listeners: new Set(),
    }
    this.#scopes.set(owner, created)
    this.#evictOverflowScopes()
    return created
  }

  hasScope(owner: string): boolean {
    return this.#scopes.get(owner)?.valid === true
  }

  /** 检查当前有效作用域是否已完成最新工具目录的 `tools/list` 拉取。 */
  hasListedCurrentTools(owner = DEFAULT_SCOPE_OWNER): boolean {
    const scope = this.#scopes.get(owner)
    return Boolean(scope?.valid && scope.lastListedVersion === scope.toolsVersion)
  }

  /** 记录作用域侧 HTTP 请求观测结果，供预载就绪门禁与异常诊断使用。 */
  recordScopeHttp(scope: BridgeScope, method: string | undefined, status: number): void {
    scope.httpRequests += 1
    scope.lastHttpStatus = status
    scope.lastHttpMethod = method
  }

  scopeDiagnostics(owner = DEFAULT_SCOPE_OWNER): ScopeBridgeDiagnostic | undefined {
    const scope = this.#scopes.get(owner)
    if (!scope) return undefined
    return {
      owner: scope.owner,
      valid: scope.valid,
      generation: scope.generation,
      toolsVersion: scope.toolsVersion,
      lastListedVersion: scope.lastListedVersion,
      sessionCount: scope.sessionIds.size,
      httpRequests: scope.httpRequests,
      lastHttpStatus: scope.lastHttpStatus,
      lastHttpMethod: scope.lastHttpMethod,
    }
  }

  tokenFor(owner = DEFAULT_SCOPE_OWNER): string {
    return this.getOrCreateScope(owner).token
  }

  onParked(owner: string, listener: (call: BridgeParkedCall) => void): () => void {
    const scope = this.getOrCreateScope(owner)
    scope.listeners.add(listener)
    return () => {
      scope.listeners.delete(listener)
    }
  }

  registerTools(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    const scope = this.getOrCreateScope(owner)
    this.#updateScopeTools(scope, tools)
  }

  exposedToolSchemas(owner = DEFAULT_SCOPE_OWNER): readonly ToolSchema[] {
    return this.#scopes.get(owner)?.exposedPlan.exposed ?? []
  }

  exposedToolNames(owner = DEFAULT_SCOPE_OWNER): string[] {
    return this.exposedToolSchemas(owner).map((tool) => tool.name)
  }

  exposedToolsPlan(owner = DEFAULT_SCOPE_OWNER): ExposedToolsPlan {
    return this.#scopes.get(owner)?.exposedPlan ?? EMPTY_PLAN
  }

  /** 为新 ACP 会话准备隔离作用域：轮换该 owner 的 token 与代次，绝不影响其他并发对话。 */
  beginRound(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    const existing = this.#scopes.get(owner)
    if (existing) {
      // 先递增代次再清理挂起调用，彻底阻断旧代次 callTool 并发挤入 pending。
      existing.generation += 1
      this.cancelPending('已切换 ACP 回合', owner)
      existing.token = randomBytes(32).toString('hex')
      existing.valid = true
      existing.lastListedVersion = undefined
      existing.lastNotifiedVersion = undefined
      existing.httpRequests = 0
      existing.lastHttpStatus = undefined
      existing.lastHttpMethod = undefined
      this.#updateScopeTools(existing, tools)
      existing.sessionIds.clear()
      this.#touchScope(existing)
    } else {
      const created = this.getOrCreateScope(owner)
      this.#updateScopeTools(created, tools)
    }
  }

  /** 复用已有 ACP 会话：仅刷新该作用域的工具目录，保留 token 与既有会话 ID。 */
  activateRound(tools: readonly ToolSchema[], owner: string): boolean {
    const scope = this.#scopes.get(owner)
    if (!scope?.valid) return false
    this.cancelPending('已切换 ACP 回合', owner)
    this.#updateScopeTools(scope, tools)
    this.#touchScope(scope)
    return true
  }

  /** 作废指定作用域的凭证、挂起调用与会话 ID（不触碰其他对话）。 */
  invalidateScope(owner: string, reason: string): void {
    const scope = this.#scopes.get(owner)
    if (!scope) return
    scope.generation += 1
    scope.token = randomBytes(32).toString('hex')
    scope.valid = false
    scope.tools = []
    scope.exposedPlan = EMPTY_PLAN
    scope.toolsFingerprint = ''
    scope.lastListedVersion = undefined
    scope.lastNotifiedVersion = undefined
    scope.httpRequests = 0
    scope.lastHttpStatus = undefined
    scope.lastHttpMethod = undefined
    this.cancelPending(reason, owner)
    scope.sessionIds.clear()
  }

  /** 彻底释放指定对话作用域。 */
  releaseOwner(owner: string): void {
    if (owner === DEFAULT_SCOPE_OWNER) return
    const scope = this.#scopes.get(owner)
    if (!scope) return
    // 先失活与升代再清空挂起队列，避免并发 parkCall 在释放期间残留在 pending 中。
    scope.generation += 1
    scope.valid = false
    scope.tools = []
    scope.exposedPlan = EMPTY_PLAN
    scope.toolsFingerprint = ''
    scope.lastListedVersion = undefined
    scope.lastNotifiedVersion = undefined
    scope.httpRequests = 0
    scope.lastHttpStatus = undefined
    scope.lastHttpMethod = undefined
    scope.listeners.clear()
    this.cancelPending('对话作用域已释放', owner)
    scope.sessionIds.clear()
    this.#scopes.delete(owner)
  }

  /** 关闭桥时集中失活所有作用域并清空会话 ID。 */
  clearAllForClose(): void {
    for (const scope of this.#scopes.values()) {
      scope.sessionIds.clear()
      scope.listeners.clear()
      scope.generation += 1
      scope.valid = false
      scope.tools = []
      scope.exposedPlan = EMPTY_PLAN
    }
  }

  resolveScopeByAuth(header: string | string[] | undefined): BridgeScope | undefined {
    let matched: BridgeScope | undefined
    for (const scope of this.#scopes.values()) {
      if (scope.valid && matchesBridgeToken(header, scope.token)) matched = scope
    }
    return matched
  }

  hasPending(callId: string): boolean {
    return this.#callOwners.has(callId)
  }

  async deliverResults(results: readonly BridgeToolResult[]): Promise<void> {
    if (this.#closed) throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，无法回喂工具结果`)
    // 先同步全量校验再一次性摘除，保证批内原子性，避免半批已投递半批抛错。
    const seen = new Set<string>()
    const matched: Array<{ result: BridgeToolResult; scope: BridgeScope; entry: PendingEntry }> = []
    for (const result of results) {
      const owner = this.#callOwners.get(result.callId)
      const scope = owner === undefined ? undefined : this.#scopes.get(owner)
      const entry = scope?.pending.get(result.callId)
      if (!entry || !scope || seen.has(result.callId)) {
        throw new Error(`${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: 未登记的 park 调用 ${result.callId}`)
      }
      seen.add(result.callId)
      matched.push({ result, scope, entry })
    }
    for (const { result, scope } of matched) {
      scope.pending.delete(result.callId)
      this.#callOwners.delete(result.callId)
    }
    for (const { result, scope, entry } of matched) {
      // 真机 1.5.21 实测：`agy` 不维持独立 GET SSE，但在 `tools/call` 响应 SSE 流内推送
      // `notifications/tools/list_changed` 会立刻触发重拉 `tools/list`。
      if (
        entry.sendNotification &&
        !this.#closed &&
        scope.valid &&
        scope.lastListedVersion !== undefined &&
        scope.toolsVersion > scope.lastListedVersion &&
        scope.toolsVersion > (scope.lastNotifiedVersion ?? 0)
      ) {
        const targetVersion = scope.toolsVersion
        const targetGeneration = scope.generation
        try {
          await entry.sendNotification({ method: 'notifications/tools/list_changed' })
          if (
            !this.#closed &&
            scope.valid &&
            scope.generation === targetGeneration &&
            targetVersion > (scope.lastNotifiedVersion ?? 0)
          ) {
            scope.lastNotifiedVersion = targetVersion
          }
        } catch {
          // 推送失败不推进 lastNotifiedVersion，允许后续调用重试推送。
        }
      }
      entry.settle({
        content: result.content ?? [{ type: 'text', text: result.text }],
        isError: result.isError,
      })
    }
  }

  cancelPending(reason: string, owner?: string): number {
    const scopes =
      owner === undefined ? [...this.#scopes.values()] : this.#scopes.has(owner) ? [this.#scopes.get(owner)!] : []
    let settledCount = 0
    for (const scope of scopes) {
      if (scope.pending.size === 0) continue
      const entries = [...scope.pending.entries()]
      scope.pending.clear()
      for (const [callId, entry] of entries) {
        this.#callOwners.delete(callId)
        settledCount += 1
        entry.settle({ content: [{ type: 'text', text: reason }], isError: true })
      }
    }
    return settledCount
  }

  listToolsForScope(scope: BridgeScope, generation: number): McpToolDefinition[] {
    if (this.#closed || !scope.valid || generation !== scope.generation) return []
    scope.lastListedVersion = scope.toolsVersion
    const plan = scope.exposedPlan
    this.#onToolsListed?.({
      owner: scope.owner,
      totalTools: scope.tools.length,
      exposedTools: plan.exposed.length,
      routedTools: plan.routedNames.length,
      rawBytes: plan.rawBytes,
      exposedBytes: plan.exposedBytes,
      estimatedAgyBytes: plan.estimatedAgyBytes,
      estimatedAgyTokens: plan.estimatedAgyTokens,
      compacted: plan.compacted,
    })
    return plan.exposed.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters as Record<string, unknown>,
      _meta: { ...MCP_TOOL_ALWAYS_LOAD_META },
    }))
  }

  parkCall(
    scope: BridgeScope,
    name: string,
    args: Record<string, unknown> | undefined,
    generation: number,
    sendNotification?: ToolListNotifier,
    signal?: AbortSignal,
  ): Promise<McpCallToolResult> {
    if (this.#closed || !scope.valid || generation !== scope.generation) {
      return Promise.resolve({
        content: [
          { type: 'text', text: `${this.#closed ? AGY_BRIDGE_ERROR.CLOSED : AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${name}` },
        ],
        isError: true,
      })
    }
    if (signal?.aborted) {
      return Promise.resolve({
        content: [{ type: 'text', text: `${AGY_BRIDGE_ERROR.CLOSED}: ${name}` }],
        isError: true,
      })
    }

    let resolvedName = name
    let resolvedArgs: Record<string, unknown> = args ?? {}
    if (name === scope.exposedPlan.routerName) {
      if (args?.describe === true) {
        const rawName = typeof args.name === 'string' ? args.name : ''
        return Promise.resolve(this.#describeToolsLocally(scope, rawName ? [rawName] : []))
      }
      const unwrapped = this.#unwrapRouterCall(scope, args)
      if (!unwrapped.ok) {
        return Promise.resolve({
          content: [{ type: 'text', text: unwrapped.message }],
          isError: true,
        })
      }
      resolvedName = unwrapped.name
      resolvedArgs = unwrapped.args
    }

    const tool = scope.tools.find((item) => item.name === resolvedName)
    if (!tool) {
      return Promise.resolve({
        content: [{ type: 'text', text: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${resolvedName}` }],
        isError: true,
      })
    }
    const { missing } = inspectToolArguments(tool, resolvedArgs)
    if (missing.length > 0) {
      const hints = formatMissingParameterHints(tool, missing)
      return Promise.resolve({
        content: [
          {
            type: 'text',
            text: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${resolvedName} 缺少必填参数 ${safeKeyNames(missing).join(', ')}。正确签名：${renderToolSignature(tool)}。${hints}\n请补齐后重新调用。`,
          },
        ],
        isError: true,
      })
    }

    const callId = `${BRIDGE_MCP_SERVER_NAME}-${this.#instanceId}-${++this.#callSeq}`
    const call: BridgeParkedCall = { callId, name: resolvedName, arguments: JSON.stringify(resolvedArgs) }
    return new Promise<McpCallToolResult>((resolve) => {
      let settled = false
      const onAbort = () => {
        if (!scope.pending.delete(callId)) return
        this.#callOwners.delete(callId)
        settleOnce({
          content: [{ type: 'text', text: `${AGY_BRIDGE_ERROR.CLOSED}: ${resolvedName}` }],
          isError: true,
        })
      }
      const settleOnce = (result: McpCallToolResult) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        resolve(result)
      }

      scope.pending.set(callId, {
        owner: scope.owner,
        call,
        settle: settleOnce,
        ...(sendNotification ? { sendNotification } : {}),
      })
      this.#callOwners.set(callId, scope.owner)
      signal?.addEventListener('abort', onAbort, { once: true })

      for (const listener of [...scope.listeners]) {
        try {
          listener(call)
        } catch (error) {
          this.#onError?.('onParked 回调执行异常', error)
        }
      }

      // 若监听器重入或并发竞态使作用域失活/换代、桥关闭或请求中止，立即兜底清理并 settle，绝不悬挂 Promise。
      if (!settled && (this.#closed || !scope.valid || generation !== scope.generation || signal?.aborted)) {
        scope.pending.delete(callId)
        this.#callOwners.delete(callId)
        settleOnce({
          content: [
            {
              type: 'text',
              text: `${this.#closed || signal?.aborted ? AGY_BRIDGE_ERROR.CLOSED : AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${resolvedName}`,
            },
          ],
          isError: true,
        })
      }
    })
  }

  /* ── 内部辅助 ────────────────────────────────────────────────────── */

  #touchScope(scope: BridgeScope): void {
    this.#scopes.delete(scope.owner)
    this.#scopes.set(scope.owner, scope)
  }

  #evictOverflowScopes(): void {
    while (this.#scopes.size > MAX_SCOPES) {
      let victim: BridgeScope | undefined
      for (const candidate of this.#scopes.values()) {
        if (candidate.owner === DEFAULT_SCOPE_OWNER) continue
        if (candidate.pending.size > 0 || candidate.listeners.size > 0) continue
        victim = candidate
        break
      }
      if (!victim) break
      victim.generation += 1
      victim.valid = false
      victim.tools = []
      victim.exposedPlan = EMPTY_PLAN
      this.cancelPending('对话作用域已淘汰', victim.owner)
      victim.sessionIds.clear()
      this.#scopes.delete(victim.owner)
    }
  }

  #updateScopeTools(scope: BridgeScope, tools: readonly ToolSchema[]): void {
    const nextFp = fingerprintTools(tools)
    scope.tools = [...tools]
    if (nextFp === scope.toolsFingerprint && (tools.length === 0 || scope.exposedPlan.exposed.length > 0)) return
    scope.exposedPlan = planExposedTools(scope.tools)
    if (nextFp === scope.toolsFingerprint) return
    scope.toolsFingerprint = nextFp
    scope.toolsVersion += 1
  }

  #unwrapRouterCall(
    scope: BridgeScope,
    rawArgs: Record<string, unknown> | undefined,
  ): { ok: true; name: string; args: Record<string, unknown> } | { ok: false; message: string } {
    const rawName = typeof rawArgs?.name === 'string' ? rawArgs.name.trim() : ''
    if (!rawName) {
      return {
        ok: false,
        message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${scope.exposedPlan.routerName} 缺少必填参数 name（目标 DSH 工具短名）。`,
      }
    }
    const targetName = rawName.replace(ROUTER_PREFIX_RE, '')
    if (!scope.tools.some((tool) => tool.name === targetName)) {
      return {
        ok: false,
        message: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${targetName}（请对照 <dsh-tool-signatures> 中的准确工具短名）`,
      }
    }
    const supplied = rawArgs?.arguments
    if (supplied === undefined || supplied === null) {
      return { ok: true, name: targetName, args: {} }
    }
    if (typeof supplied === 'string') {
      const trimmed = supplied.trim()
      if (!trimmed) return { ok: true, name: targetName, args: {} }
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isRecord(parsed)) return { ok: true, name: targetName, args: parsed }
      } catch {
        // 下方统一报 INVALID_ARGUMENTS
      }
      return {
        ok: false,
        message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${scope.exposedPlan.routerName}.arguments 必须是合法 JSON 对象。`,
      }
    }
    if (isRecord(supplied)) return { ok: true, name: targetName, args: supplied }
    return {
      ok: false,
      message: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: ${scope.exposedPlan.routerName}.arguments 必须是 JSON 对象。`,
    }
  }

  #describeToolsLocally(scope: BridgeScope, rawNames: readonly string[]): McpCallToolResult {
    const cleaned = rawNames
      .map((item) => item.trim().replace(ROUTER_PREFIX_RE, ''))
      .filter((item) => item.length > 0)
      .slice(0, 10)
    if (cleaned.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `${AGY_BRIDGE_ERROR.INVALID_ARGUMENTS}: 请至少传入 1 个 DSH 工具短名（见 <dsh-tool-signatures>）。`,
          },
        ],
        isError: true,
      }
    }
    const found: string[] = []
    const unknown: string[] = []
    for (const targetName of cleaned) {
      const tool = scope.tools.find((item) => item.name === targetName)
      if (tool) found.push(formatFullToolSchema(tool))
      else unknown.push(targetName)
    }
    if (found.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `${AGY_BRIDGE_ERROR.UNKNOWN_TOOL}: ${unknown.join(', ')}（请对照 <dsh-tool-signatures> 中的准确工具短名）`,
          },
        ],
        isError: true,
      }
    }
    const suffix = unknown.length > 0 ? `\n\n未找到以下工具：${unknown.join(', ')}` : ''
    return {
      content: [{ type: 'text', text: `${found.join('\n\n')}${suffix}` }],
      isError: false,
    }
  }
}
