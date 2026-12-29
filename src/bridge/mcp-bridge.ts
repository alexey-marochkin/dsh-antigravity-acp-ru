/**
 * 私有 loopback MCP 桥（纯 `node:http` 无状态 JSON-RPC 2.0 + `tools/call` 单次 SSE 流）。
 *
 * - 每个对话作用域（`owner`）独立拥有 Bearer token、工具目录、轻量 `sessionIds`、
 *   `pending` 挂起调用队列与 `onParked` 监听器；
 * - 按 `agy 1.6.1`（官方 Go `StreamableClientTransport`）与 MCP Streamable HTTP 契约：
 *   - `GET /mcp` 返回 `405 Method Not Allowed`（不维持独立 GET SSE）；
 *   - `POST /mcp` 支持 `initialize` / `ping` / `tools/list` / `tools/call` 与 `202` notification；
 *   - `tools/call` 响应在需要推送 `notifications/tools/list_changed` 且客户端接受 `text/event-stream`
 *     时以单次 SSE 流先推通知再写结果并收尾，其余请求直接返回 `application/json`。
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { isRecord } from '../core/guards.js'
import type { ToolListNotifier } from './mcp-scope.js'
import { BridgeScopeManager, DEFAULT_SCOPE_OWNER } from './mcp-scope.js'
import type {
  BridgeParkedCall,
  BridgeToolResult,
  McpCallToolResult,
  McpToolBridgeOptions,
  ScopeBridgeDiagnostic,
  ToolsListedDiagnostic,
} from './mcp-types.js'
import {
  AGY_BRIDGE_ERROR,
  BRIDGE_AUTH_HEADER,
  BRIDGE_MCP_SERVER_NAME,
  BRIDGE_SESSION_HEADER,
  matchesBridgeToken,
} from './mcp-types.js'
import type { ExposedToolsPlan } from './tool-args.js'

export type {
  BridgeParkedCall,
  BridgeToolResult,
  McpCallToolResult,
  McpToolBridgeOptions,
  ScopeBridgeDiagnostic,
  ToolsListedDiagnostic,
}
export { AGY_BRIDGE_ERROR, BRIDGE_AUTH_HEADER, BRIDGE_MCP_SERVER_NAME, BRIDGE_SESSION_HEADER, matchesBridgeToken }

const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024

type JsonRpcId = string | number

class HttpBodyTooLargeError extends Error {}

function writeJsonRpcError(
  res: ServerResponse,
  statusCode: number,
  message: string,
  code = -32001,
  id: JsonRpcId | null = null,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(statusCode, { 'content-type': 'application/json', ...extraHeaders })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id }))
}

function writeJsonRpcResult(
  res: ServerResponse,
  id: JsonRpcId,
  result: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(200, { 'content-type': 'application/json', ...extraHeaders })
  res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
}

function readJsonBody(req: IncomingMessage, maxBytes = MAX_MCP_BODY_BYTES): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const finish = (fn: () => void) => {
      if (done) return
      done = true
      fn()
    }
    req.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.byteLength
      if (total > maxBytes) {
        finish(() => {
          reject(new HttpBodyTooLargeError(`MCP 请求体超过上限（>${maxBytes} 字节）`))
        })
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.once('end', () => {
      finish(() => {
        try {
          const text = Buffer.concat(chunks, total).toString('utf8').trim()
          resolve(text.length === 0 ? {} : JSON.parse(text))
        } catch (error) {
          reject(error)
        }
      })
    })
    req.once('error', (error) => {
      finish(() => reject(error))
    })
  })
}

function writeResponseChunk(res: ServerResponse, data: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (res.writableEnded || res.destroyed) {
      reject(new Error('HTTP 响应流已关闭'))
      return
    }
    res.write(data, 'utf8', (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value[0]
  return undefined
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

export class McpToolBridge implements AsyncDisposable {
  readonly #requestedPort: number
  readonly #onError: ((context: string, error: unknown) => void) | undefined
  readonly #beforeSendNotification: McpToolBridgeOptions['beforeSendNotification']
  readonly #scopes: BridgeScopeManager
  readonly #activeMcpResponses = new Set<Promise<void>>()
  readonly #inFlightCalls = new Map<string, AbortController>()
  #http: Server | undefined
  #starting: Promise<void> | undefined
  #closing: Promise<void> | undefined
  #bound = false
  #closed = false
  #address: string | undefined

  constructor(options: McpToolBridgeOptions = {}) {
    this.#requestedPort = options.port ?? 0
    this.#onError = options.onError
    this.#beforeSendNotification = options.beforeSendNotification
    this.#scopes = new BridgeScopeManager({
      ...(options.token === undefined ? {} : { defaultToken: options.token }),
      ...(options.onToolsListed ? { onToolsListed: options.onToolsListed } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    })
  }

  get url(): string | undefined {
    return this.#address
  }
  get listening(): boolean {
    return this.#bound
  }
  get requestTimeout(): number | undefined {
    return this.#http?.requestTimeout
  }
  tokenFor(owner = DEFAULT_SCOPE_OWNER): string {
    return this.#scopes.tokenFor(owner)
  }

  /** 订阅指定对话作用域的 park 事件；返回退订函数。 */
  onParked(
    ownerOrListener: string | ((call: BridgeParkedCall) => void),
    maybeListener?: (call: BridgeParkedCall) => void,
  ): () => void {
    const owner = typeof ownerOrListener === 'string' ? ownerOrListener : DEFAULT_SCOPE_OWNER
    const listener = typeof ownerOrListener === 'function' ? ownerOrListener : maybeListener!
    return this.#scopes.onParked(owner, listener)
  }

  publishTools(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    this.#scopes.registerTools(tools, owner)
  }

  /** 暴露给 `agy` 的实际 MCP 工具清单（溢出时含合成路由工具 `dsh_call_tool`），供权限识别放行使用。 */
  exposedToolSchemas(owner = DEFAULT_SCOPE_OWNER): readonly ToolSchema[] {
    return this.#scopes.exposedToolSchemas(owner)
  }

  exposedToolNames(owner = DEFAULT_SCOPE_OWNER): string[] {
    return this.#scopes.exposedToolNames(owner)
  }

  exposedToolsPlan(owner = DEFAULT_SCOPE_OWNER): ExposedToolsPlan {
    return this.#scopes.exposedToolsPlan(owner)
  }

  hasScope(owner: string): boolean {
    return this.#scopes.hasScope(owner)
  }

  /** 检查指定作用域当前工具目录是否已被上游 MCP 客户端成功拉取（`tools/list`）。 */
  hasListedCurrentTools(owner = DEFAULT_SCOPE_OWNER): boolean {
    return this.#scopes.hasListedCurrentTools(owner)
  }

  /** 返回指定作用域的桥接连接与 HTTP 观测快照（供预载未就绪告警排障）。 */
  scopeDiagnostics(owner = DEFAULT_SCOPE_OWNER): ScopeBridgeDiagnostic | undefined {
    return this.#scopes.scopeDiagnostics(owner)
  }

  /** 为新 ACP 会话准备隔离作用域：轮换该 owner 的 token 与代次，绝不影响其他并发对话。 */
  beginRound(tools: readonly ToolSchema[], owner = DEFAULT_SCOPE_OWNER): void {
    this.#scopes.beginRound(tools, owner)
  }

  /** 复用已有 ACP 会话：仅刷新该作用域的工具目录，保留 token 与既有会话 ID。 */
  activateRound(tools: readonly ToolSchema[], owner: string): boolean {
    return this.#scopes.activateRound(tools, owner)
  }

  /** 作废指定作用域的凭证、挂起调用与会话 ID（不触碰其他对话）。 */
  invalidateScope(owner: string, reason: string): void {
    this.#scopes.invalidateScope(owner, reason)
  }

  /** 彻底释放指定对话作用域。 */
  releaseScope(owner: string): void {
    this.#scopes.releaseOwner(owner)
  }

  acpRegistration(owner = DEFAULT_SCOPE_OWNER): AcpMcpServer[] {
    if (!this.#address) {
      throw new Error(`${AGY_BRIDGE_ERROR.NOT_LISTENING}: MCP 桥尚未监听，无法生成 ACP 注册信息`)
    }
    const scope = this.#scopes.getOrCreateScope(owner)
    return [
      {
        type: 'http',
        name: BRIDGE_MCP_SERVER_NAME,
        url: this.#address,
        headers: [{ name: BRIDGE_AUTH_HEADER, value: `Bearer ${scope.token}` }],
      },
    ]
  }

  hasPending(callId: string): boolean {
    return this.#scopes.hasPending(callId)
  }

  deliverResults(results: readonly BridgeToolResult[]): Promise<void> {
    return this.#scopes.deliverResults(results)
  }

  resetPending(reason: string, owner?: string): void {
    this.#scopes.cancelPending(reason, owner)
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭`)
    if (this.#bound) return
    if (this.#starting) return this.#starting
    const run = (async () => {
      const http = createServer((req: IncomingMessage, res: ServerResponse) => {
        this.#handleHttp(req, res).catch((error) => {
          this.#onError?.('HTTP 请求处理异常', error)
          if (!res.headersSent) res.statusCode = 500
          if (!res.writableEnded) res.end()
        })
      })
      // 禁用 Node 默认 5 分钟 requestTimeout，避免长耗时工具或人工审批挂起期间误断 loopback MCP 连接（Issue #19）。
      http.requestTimeout = 0
      http.on('error', () => undefined)
      try {
        await new Promise<void>((resolve, reject) => {
          http.once('error', reject)
          http.listen(this.#requestedPort, '127.0.0.1', () => {
            http.removeListener('error', reject)
            resolve()
          })
        })
      } catch (error) {
        await new Promise<void>((resolve) => http.close(() => resolve())).catch(() => undefined)
        throw error
      }
      if (this.#closed) {
        await new Promise<void>((resolve) => {
          http.close(() => resolve())
          http.closeIdleConnections?.()
          http.closeAllConnections?.()
        })
        throw new Error(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥在启动期间已关闭`)
      }
      this.#http = http
      const address = http.address() as AddressInfo | null
      const port = address?.port ?? this.#requestedPort
      this.#address = `http://127.0.0.1:${port}/mcp`
      this.#bound = true
    })()
    this.#starting = run
    try {
      await run
    } finally {
      if (this.#starting === run) this.#starting = undefined
    }
  }

  async close(): Promise<void> {
    if (this.#closing) return this.#closing
    this.#closed = true
    this.#scopes.markClosed()
    this.#closing = this.#doClose()
    return this.#closing
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close()
  }

  /* ── 内部实现 ────────────────────────────────────────────────────── */

  async #doClose(): Promise<void> {
    if (this.#starting) await this.#starting.catch(() => undefined)
    this.#scopes.cancelPending(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，未执行的工具调用作废`)
    if (this.#activeMcpResponses.size > 0) {
      // 等待活跃 POST /mcp（含已 settle 的 tools/call）响应刷出到客户端（最多 100ms），避免 closeAllConnections 抢先断链。
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.allSettled([...this.#activeMcpResponses]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 100)
          timer.unref?.()
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
    }
    const http = this.#http
    this.#http = undefined
    if (http) {
      await new Promise<void>((resolve) => {
        http.close(() => resolve())
        http.closeIdleConnections?.()
        http.closeAllConnections?.()
      })
    }
    this.#scopes.cancelPending(`${AGY_BRIDGE_ERROR.CLOSED}: MCP 桥已关闭，未执行的工具调用作废`)
    this.#scopes.clearAllForClose()
    this.#inFlightCalls.clear()
    this.#address = undefined
    this.#bound = false
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? '').split('?')[0] ?? ''
    if (pathname !== '/mcp') {
      res.writeHead(404)
      res.end()
      return
    }

    const scope = this.#scopes.resolveScopeByAuth(req.headers[BRIDGE_AUTH_HEADER])
    if (!scope) {
      this.#onError?.(
        'HTTP 401 鉴权拒绝',
        new Error(
          `method=${req.method ?? '?'} hasAuth=${Boolean(req.headers[BRIDGE_AUTH_HEADER])} hasSession=${Boolean(req.headers[BRIDGE_SESSION_HEADER])}`,
        ),
      )
      writeJsonRpcError(res, 401, AGY_BRIDGE_ERROR.UNAUTHORIZED)
      return
    }

    const method = req.method ?? ''
    const sessionId = headerString(req.headers[BRIDGE_SESSION_HEADER])

    if (method === 'GET') {
      // agy 1.6.1 Go SDK 与 TS SDK 均视 405 为服务端不提供独立 GET SSE 的正常契约。
      this.#scopes.recordScopeHttp(scope, 'GET', 405)
      res.writeHead(405, { allow: 'POST, DELETE' })
      res.end()
      return
    }

    if (method === 'DELETE') {
      if (sessionId) {
        if (!scope.sessionIds.delete(sessionId)) {
          this.#scopes.recordScopeHttp(scope, 'DELETE', 404)
          this.#onError?.(
            'HTTP 404 未知 MCP 会话',
            new Error(`owner=${scope.owner} method=DELETE sessionId=${sessionId.slice(0, 12)}`),
          )
          writeJsonRpcError(res, 404, `${AGY_BRIDGE_ERROR.UNKNOWN_SESSION}: 未知的 MCP 会话`)
          return
        }
      }
      this.#scopes.recordScopeHttp(scope, 'DELETE', 204)
      res.writeHead(204)
      res.end()
      return
    }

    if (method !== 'POST') {
      this.#scopes.recordScopeHttp(scope, method, 405)
      res.writeHead(405, { allow: 'POST, DELETE' })
      res.end()
      return
    }

    if (sessionId && !scope.sessionIds.has(sessionId)) {
      this.#scopes.recordScopeHttp(scope, 'POST', 404)
      this.#onError?.(
        'HTTP 404 未知 MCP 会话',
        new Error(`owner=${scope.owner} method=POST sessionId=${sessionId.slice(0, 12)}`),
      )
      writeJsonRpcError(res, 404, `${AGY_BRIDGE_ERROR.UNKNOWN_SESSION}: 未知的 MCP 会话`)
      return
    }

    const generation = scope.generation
    const responseDone = new Promise<void>((resolve) => {
      if (res.writableEnded || res.destroyed) {
        resolve()
        return
      }
      const done = () => {
        res.off('finish', done)
        res.off('close', done)
        resolve()
      }
      res.once('finish', done)
      res.once('close', done)
    })
    this.#activeMcpResponses.add(responseDone)
    void responseDone.finally(() => {
      this.#activeMcpResponses.delete(responseDone)
    })

    let body: unknown
    try {
      body = await readJsonBody(req)
    } catch (error) {
      const status = error instanceof HttpBodyTooLargeError ? 413 : 400
      this.#scopes.recordScopeHttp(scope, 'POST', status)
      this.#onError?.(`HTTP ${status} MCP 请求体异常`, error)
      writeJsonRpcError(res, status, error instanceof Error ? error.message : 'Parse error', -32700)
      return
    }

    if (this.#closed || !scope.valid || generation !== scope.generation) {
      this.#scopes.recordScopeHttp(scope, 'POST', 401)
      this.#onError?.(
        'HTTP 401 请求处理期间作用域已失效',
        new Error(`owner=${scope.owner} method=POST closed=${this.#closed}`),
      )
      writeJsonRpcError(res, 401, this.#closed ? AGY_BRIDGE_ERROR.CLOSED : AGY_BRIDGE_ERROR.UNAUTHORIZED)
      return
    }

    if (!isRecord(body)) {
      this.#scopes.recordScopeHttp(scope, 'POST', 400)
      writeJsonRpcError(res, 400, 'Invalid JSON-RPC payload', -32600)
      return
    }

    const rpcMethod = typeof body.method === 'string' ? body.method : ''
    const rpcParams = isRecord(body.params) ? body.params : {}
    const id = body.id
    const sessionHeaders = sessionId ? { [BRIDGE_SESSION_HEADER]: sessionId } : undefined

    // Notification（无 id）：处理 notifications/cancelled 并回 202 空体
    if (!isJsonRpcId(id)) {
      if (rpcMethod === 'notifications/cancelled' && isJsonRpcId(rpcParams.requestId)) {
        const cancelKey = `${scope.owner}:${scope.generation}:${String(rpcParams.requestId)}`
        this.#inFlightCalls
          .get(cancelKey)
          ?.abort(typeof rpcParams.reason === 'string' ? new Error(rpcParams.reason) : undefined)
      }
      this.#scopes.recordScopeHttp(scope, 'POST', 202)
      res.writeHead(202, sessionHeaders)
      res.end()
      return
    }

    if (rpcMethod === 'initialize') {
      const newSessionId = sessionId ?? randomUUID()
      scope.sessionIds.add(newSessionId)
      const requestedVersion =
        typeof rpcParams.protocolVersion === 'string' && rpcParams.protocolVersion.trim().length > 0
          ? rpcParams.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION
      this.#scopes.recordScopeHttp(scope, 'POST', 200)
      writeJsonRpcResult(
        res,
        id,
        {
          protocolVersion: requestedVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: BRIDGE_MCP_SERVER_NAME, version: '1.0.0' },
        },
        { [BRIDGE_SESSION_HEADER]: newSessionId },
      )
      return
    }

    if (rpcMethod === 'ping') {
      this.#scopes.recordScopeHttp(scope, 'POST', 200)
      writeJsonRpcResult(res, id, {}, sessionHeaders)
      return
    }

    if (rpcMethod === 'tools/list') {
      const tools = this.#scopes.listToolsForScope(scope, generation)
      this.#scopes.recordScopeHttp(scope, 'POST', 200)
      writeJsonRpcResult(res, id, { tools }, sessionHeaders)
      return
    }

    if (rpcMethod === 'tools/call') {
      const toolName = typeof rpcParams.name === 'string' ? rpcParams.name : ''
      if (!toolName) {
        this.#scopes.recordScopeHttp(scope, 'POST', 200)
        writeJsonRpcError(res, 200, 'Missing tool name', -32602, id, sessionHeaders)
        return
      }
      const toolArgs = isRecord(rpcParams.arguments) ? rpcParams.arguments : undefined
      const ac = new AbortController()
      const callKey = `${scope.owner}:${generation}:${String(id)}`
      this.#inFlightCalls.set(callKey, ac)
      const onClose = () => {
        if (!res.writableEnded) ac.abort()
      }
      res.once('close', onClose)

      const accept = headerString(req.headers.accept) ?? ''
      const acceptsSse = accept.toLowerCase().includes('text/event-stream')
      let sseStarted = false
      const sendNotification: ToolListNotifier | undefined = acceptsSse
        ? async (notification) => {
            if (res.writableEnded || res.destroyed) throw new Error('HTTP 响应流已关闭')
            if (this.#beforeSendNotification) await this.#beforeSendNotification(notification)
            if (!sseStarted) {
              sseStarted = true
              res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
                connection: 'keep-alive',
                ...sessionHeaders,
              })
            }
            const frame = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: notification.method })}\n\n`
            await writeResponseChunk(res, frame)
          }
        : undefined

      try {
        const result = await this.#scopes.parkCall(scope, toolName, toolArgs, generation, sendNotification, ac.signal)
        if (res.writableEnded || res.destroyed) return
        this.#scopes.recordScopeHttp(scope, 'POST', 200)
        const payload = JSON.stringify({ jsonrpc: '2.0', id, result })
        if (sseStarted) {
          res.end(`event: message\ndata: ${payload}\n\n`)
        } else {
          res.writeHead(200, { 'content-type': 'application/json', ...sessionHeaders })
          res.end(payload)
        }
      } finally {
        res.off('close', onClose)
        if (this.#inFlightCalls.get(callKey) === ac) this.#inFlightCalls.delete(callKey)
      }
      return
    }

    this.#scopes.recordScopeHttp(scope, 'POST', 200)
    writeJsonRpcError(res, 200, `Method not found: ${rpcMethod}`, -32601, id, sessionHeaders)
  }
}
