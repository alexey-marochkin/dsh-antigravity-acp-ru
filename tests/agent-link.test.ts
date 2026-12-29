/**
 * ACP 握手测试桩：不起真实官方二进制，用注入的 fake 双向流（Web
 * TransformStream 交叉连接）验证 initialize 请求构造、响应关联、
 * authenticate 参数、session/new 会话保存、超时、通知分发与关闭语义。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RequestTimerControl } from '../src/protocol/agent-link.js'
import {
  ACP_JSONRPC_RESOURCE_NOT_FOUND,
  AGY_CLIENT_INFO,
  AGY_LINK_ERROR,
  AgentLink,
  AgentLinkError,
  agentStreamFromSubprocess,
  boundedFrameStream,
  isResourceNotFoundError,
  launchAcpAgent,
  officialAgentEnv,
  readPackageVersion,
} from '../src/protocol/agent-link.js'
import { ndjsonStreamFromStdio } from '../src/protocol/agent-stream.js'

/** client 侧 Stream 与 fake agent 侧读写端的交叉连接。 */
function fakePair(): {
  stream: Stream
  agentIn: ReadableStreamDefaultReader<AnyMessage>
  agentOut: WritableStreamDefaultWriter<AnyMessage>
} {
  const agentToClient = new TransformStream<AnyMessage, AnyMessage>()
  const clientToAgent = new TransformStream<AnyMessage, AnyMessage>()
  const stream: Stream = {
    writable: clientToAgent.writable,
    readable: agentToClient.readable,
  }
  return {
    stream,
    agentIn: clientToAgent.readable.getReader(),
    agentOut: agentToClient.writable.getWriter(),
  }
}

/** fake agent 侧的消息视图：按需窄化 AnyMessage 的 method/id/params。 */
type FakeAgentView = AnyMessage & { method?: string; params?: unknown; id?: string | number | null }

/** fake agent 的入站泵：对每个收到的消息调用 handler。 */
function pumpAgent(
  pair: ReturnType<typeof fakePair>,
  handler: (message: FakeAgentView, reply: (response: AnyMessage) => Promise<void>) => void | Promise<void>,
): void {
  void (async () => {
    for (;;) {
      const { done, value } = await pair.agentIn.read()
      if (done) break
      await handler(value as FakeAgentView, (response) => pair.agentOut.write(response))
    }
  })()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('AgentLink 握手', () => {
  it('initialize 请求构造正确并解析响应', async () => {
    const pair = fakePair()
    let seenMethod: string | undefined
    let seenParams: unknown
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        seenMethod = message.method
        seenParams = message.params
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1, agentCapabilities: {} } })
      }
    })
    const link = new AgentLink({ stream: pair.stream, clientInfo: { name: 'test-client', version: '0.0.1' } })
    link.start()
    const response = await link.initialize()
    expect(link.initialized).toBe(true)
    expect(response.protocolVersion).toBe(1)
    expect(seenMethod).toBe('initialize')
    expect(seenParams).toMatchObject({ protocolVersion: 1, clientInfo: { name: 'test-client', version: '0.0.1' } })
    await link.close()
  })

  it('并发请求的响应按 id 正确关联', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'session/new') {
        // 故意延迟回包，打乱与 initialize 的返回顺序。
        await new Promise((resolve) => setTimeout(resolve, 10))
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessionId: 'session-concurrent' } })
      } else if (message.method === 'session/list') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessions: [] } })
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    const [authless, session] = await Promise.all([
      link.request('session/list', {}),
      link.newSession({ cwd: '/tmp', mcpServers: [] }),
    ])
    expect(session.sessionId).toBe('session-concurrent')
    expect(link.sessionId).toBe('session-concurrent')
    expect(authless).toBeDefined()
    await link.close()
  })

  it('未 initialize 时调用会话方法抛 AGY_NOT_INITIALIZED', async () => {
    const pair = fakePair()
    const link = new AgentLink({ stream: pair.stream })
    await expect(link.newSession({ cwd: '/tmp', mcpServers: [] })).rejects.toMatchObject({
      code: AGY_LINK_ERROR.NOT_INITIALIZED,
    })
  })
})

describe('AgentLink 超时与取消', () => {
  it('写入被 backpressure 永久阻塞时，deadline 仍结束请求并封闭连接', async () => {
    const link = new AgentLink({
      stream: { writable: new WritableStream({ write: () => new Promise(() => {}) }), readable: new ReadableStream() },
      requestTimeoutMs: 20,
      closeTimeoutMs: 20,
    })
    const result = await Promise.race([
      link.request('test', {}).then(
        () => 'unexpected',
        (error: AgentLinkError) => error.code,
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 200)),
    ])
    expect(result).toBe(AGY_LINK_ERROR.REQUEST_TIMEOUT)
    expect(link.closed).toBe(true)
    await link.close()
  })

  it('写入阻塞期间 abort 仍立即结束；close 不等永远不完成的底层流', async () => {
    const link = new AgentLink({
      stream: {
        writable: new WritableStream({ write: () => new Promise(() => {}) }),
        readable: new ReadableStream({ cancel: () => new Promise(() => {}) }),
      },
      requestTimeoutMs: 10_000,
      closeTimeoutMs: 20,
    })
    link.start()
    const controller = new AbortController()
    const pending = link.request('test', {}, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
    expect(
      await Promise.race([
        link.close().then(() => 'closed'),
        new Promise((resolve) => setTimeout(() => resolve('hung'), 200)),
      ]),
    ).toBe('closed')
  })
  it('握手超时触发 AGY_HANDSHAKE_TIMEOUT', async () => {
    const pair = fakePair()
    // fake agent 对 initialize 装聋。
    pumpAgent(pair, () => undefined)
    const link = new AgentLink({ stream: pair.stream, handshakeTimeoutMs: 30 })
    link.start()
    await expect(link.initialize()).rejects.toMatchObject({ code: AGY_LINK_ERROR.HANDSHAKE_TIMEOUT })
    await link.close()
  })

  it('普通请求超时触发 AGY_REQUEST_TIMEOUT', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      }
    })
    const link = new AgentLink({ stream: pair.stream, requestTimeoutMs: 30 })
    link.start()
    await link.initialize()
    await expect(link.request('session/list', {})).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
    await link.close()
  })

  it('外部 abort 触发请求拒绝并发出 $/cancel_request', async () => {
    const pair = fakePair()
    const cancelNotifications: unknown[] = []
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === '$/cancel_request') {
        cancelNotifications.push(message.params)
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    const controller = new AbortController()
    const pending = link.request('session/prompt', { sessionId: 's', prompt: [] }, { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
    await vi.waitFor(() => expect(cancelNotifications).toEqual([{ requestId: 2 }]))
    await link.close()
  })
})

describe('AgentLink v1 能力协商', () => {
  it.each([0, 2, undefined])('拒绝不匹配或缺失的协议版本 %s', async (protocolVersion) => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion, agentCapabilities: {} } })
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await expect(link.initialize()).rejects.toMatchObject({ code: AGY_LINK_ERROR.INCOMPATIBLE_PROTOCOL })
    expect(link.initialized).toBe(false)
    await link.close()
  })

  it('未声明 mcpCapabilities 时放行 http mcpServers（官方 agy acp 正是这样）', async () => {
    const pair = fakePair()
    const methods: string[] = []
    pumpAgent(pair, async (message, reply) => {
      methods.push(message.method!)
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1, agentCapabilities: {} } })
        return
      }
      await reply({ jsonrpc: '2.0', id: message.id!, result: { sessionId: 's-oauthless' } })
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    // ACP v1 不要求声明 mcpCapabilities；把「未声明」当「不支持」会让官方
    // `agy acp` 这条路径完全不可用，因此只在明确 http:false 时拒绝。
    const session = await link.newSession({
      cwd: '/tmp',
      mcpServers: [{ type: 'http', name: 'tools', url: 'http://127.0.0.1:1/mcp', headers: [] }],
    })
    expect(session.sessionId).toBe('s-oauthless')
    expect(methods).toEqual(['initialize', 'session/new'])
    // 能力声明的放宽只针对 MCP：图像能力未声明时仍然在发请求前拒绝。
    await expect(
      link.prompt({ sessionId: 'test', prompt: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] }),
    ).rejects.toMatchObject({ code: AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY })
    await link.close()
  })

  it('服务端明确声明不支持 HTTP MCP 时在发请求之前拒绝', async () => {
    const pair = fakePair()
    const methods: string[] = []
    pumpAgent(pair, async (message, reply) => {
      methods.push(message.method!)
      await reply({
        jsonrpc: '2.0',
        id: message.id!,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            mcpCapabilities: { http: false, sse: false },
            sessionCapabilities: { resume: {}, fork: {} },
          },
        },
      })
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    await expect(
      link.newSession({
        cwd: '/tmp',
        mcpServers: [{ type: 'http', name: 'tools', url: 'http://127.0.0.1:1/mcp', headers: [] }],
      }),
    ).rejects.toMatchObject({ code: AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY })
    await expect(
      link.resumeSession({
        sessionId: 's1',
        cwd: '/tmp',
        mcpServers: [{ type: 'http', name: 'tools', url: 'http://127.0.0.1:1/mcp', headers: [] }],
      }),
    ).rejects.toMatchObject({ code: AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY })
    await expect(
      link.forkSession({
        sessionId: 's1',
        cwd: '/tmp',
        mcpServers: [{ type: 'sse', name: 'tools', url: 'http://127.0.0.1:1/sse', headers: [] }],
      }),
    ).rejects.toMatchObject({ code: AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY })
    expect(methods).toEqual(['initialize'])
    await link.close()
  })

  it('服务端显式声明 mcpCapabilities.http=true（agy 1.5.26+）时放行 new/resume/fork HTTP MCP', async () => {
    const pair = fakePair()
    const methods: string[] = []
    pumpAgent(pair, async (message, reply) => {
      methods.push(message.method!)
      if (message.method === 'initialize') {
        await reply({
          jsonrpc: '2.0',
          id: message.id!,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              mcpCapabilities: { http: true },
              sessionCapabilities: { resume: {}, fork: {} },
            },
          },
        })
        return
      }
      await reply({ jsonrpc: '2.0', id: message.id!, result: { sessionId: `${message.method}-ok` } })
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    const httpServer = [{ type: 'http' as const, name: 'dsh-tools', url: 'http://127.0.0.1:1/mcp', headers: [] }]
    await expect(link.newSession({ cwd: '/tmp', mcpServers: httpServer })).resolves.toMatchObject({
      sessionId: 'session/new-ok',
    })
    await expect(link.resumeSession({ sessionId: 's1', cwd: '/tmp', mcpServers: httpServer })).resolves.toMatchObject({
      sessionId: 'session/resume-ok',
    })
    await expect(link.forkSession({ sessionId: 's1', cwd: '/tmp', mcpServers: httpServer })).resolves.toMatchObject({
      sessionId: 'session/fork-ok',
    })
    expect(methods).toEqual(['initialize', 'session/new', 'session/resume', 'session/fork'])
    await link.close()
  })
})

describe('AgentLink 事件与会话', () => {
  it('session/update 通知分发到注册回调', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        await pair.agentOut.write({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 's1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
          },
        })
      }
    })
    const updates: unknown[] = []
    const link = new AgentLink({ stream: pair.stream, handlers: { onSessionUpdate: (n) => void updates.push(n) } })
    link.start()
    await link.initialize()
    await vi.waitFor(() => expect(updates.length).toBe(1))
    expect(updates[0]).toMatchObject({ sessionId: 's1' })
    await link.close()
  })

  it('无法路由的畸形帧只留痕并丢弃，链路与在途请求都不受影响', async () => {
    const pair = fakePair()
    const violations: string[] = []
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        // 对端 bug：既没有 method 也不是合法响应形状的帧。
        await pair.agentOut.write({ jsonrpc: '2.0', id: 999, nonsense: true } as unknown as AnyMessage)
        await pair.agentOut.write({ jsonrpc: '2.0' } as unknown as AnyMessage)
        return
      }
      if (message.method === 'session/list') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessions: [] } })
      }
    })
    const link = new AgentLink({
      stream: pair.stream,
      requestTimeoutMs: 2_000,
      handlers: { onProtocolViolation: (detail) => void violations.push(detail) },
    })
    link.start()
    await link.initialize()
    // 链路仍然存活：畸形帧之后发出的普通请求照常完成。
    await expect(link.request('session/list', {})).resolves.toMatchObject({ sessions: [] })
    expect(link.closed).toBe(false)
    await vi.waitFor(() => expect(violations).toHaveLength(2))
    expect(violations[0]).toContain('无法路由的 JSON-RPC 消息')
    await link.close()
  })

  it('留痕回调自身抛错也不关闭链路', async () => {
    // 回调来自 adapter；它抛错若没被隔离，就会沿消息泵把整条链路判死，
    // 正好抵消「单帧畸形不判死」这条修复。
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        await pair.agentOut.write({ jsonrpc: '2.0' } as unknown as AnyMessage)
        return
      }
      if (message.method === 'session/list') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessions: [] } })
      }
    })
    const link = new AgentLink({
      stream: pair.stream,
      requestTimeoutMs: 2_000,
      handlers: {
        onProtocolViolation: () => {
          throw new Error('写日志失败')
        },
      },
    })
    link.start()
    await link.initialize()
    await expect(link.request('session/list', {})).resolves.toMatchObject({ sessions: [] })
    expect(link.closed).toBe(false)
    await link.close()
  })

  it('形状非法的响应立即按协议违规拒绝对应请求，不白等请求超时', async () => {
    // 带 id、却既无 result 也无 error 的帧命中在途请求时必须立刻失败：
    // 单纯丢弃会让那个请求等到 requestTimeoutMs（默认 30s）才报超时。
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        return
      }
      if (message.method === 'session/list') {
        // 对端 bug：只回 id，不给 result/error。
        await pair.agentOut.write({ jsonrpc: '2.0', id: message.id } as unknown as AnyMessage)
      }
    })
    // 超时设得很长：若走的是超时路径，本用例会明显挂住而不是失败。
    const link = new AgentLink({ stream: pair.stream, requestTimeoutMs: 30_000 })
    link.start()
    await link.initialize()
    await expect(link.request('session/list', {})).rejects.toMatchObject({ code: AGY_LINK_ERROR.PROTOCOL_VIOLATION })
    expect(link.closed).toBe(false)
    await link.close()
  })

  it('session/cancel 以无 id 通知发出', async () => {
    const pair = fakePair()
    const notifications: AnyMessage[] = []
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'session/cancel') {
        notifications.push(message)
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    await link.cancel('s-9')
    await vi.waitFor(() => expect(notifications.length).toBe(1))
    expect(notifications[0]).toMatchObject({ method: 'session/cancel', params: { sessionId: 's-9' } })
    expect(notifications[0]).not.toHaveProperty('id')
    await link.close()
  })

  it('session/request_permission 入站请求交由 handler 应答', async () => {
    const pair = fakePair()
    let permissionOutcome: unknown
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        // fake agent 主动发起权限询问，等待 client 的应答（由 handler 给出）。
        await pair.agentOut.write({
          jsonrpc: '2.0',
          id: 'perm-1',
          method: 'session/request_permission',
          params: {
            sessionId: 's1',
            toolCall: { toolCallId: 't1' },
            options: [{ optionId: 'opt-1', name: 'Allow', kind: 'allow_once' }],
          },
        })
      } else if (message.method === 'session/prompt') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { stopReason: 'end_turn' } })
      } else if (message.id === 'perm-1' && !('method' in message)) {
        permissionOutcome = message
      }
    })
    const link = new AgentLink({
      stream: pair.stream,
      handlers: {
        onRequestPermission: () => ({ outcome: { outcome: 'selected', optionId: 'opt-1' } }),
      },
    })
    link.start()
    await link.initialize()
    await link.request('session/prompt', { sessionId: 's1', prompt: [] })
    await vi.waitFor(() => expect(permissionOutcome).toBeDefined())
    expect(permissionOutcome).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'opt-1' } } })
    await link.close()
  })

  it('对端 JSON-RPC error 映射为 AGY_AGENT_REFUSED', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === 'session/new') {
        await reply({ jsonrpc: '2.0', id: message.id!, error: { code: -32000, message: 'auth required' } })
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    const caught: unknown = await link.newSession({ cwd: '/tmp', mcpServers: [] }).then(
      () => null,
      (e: unknown) => e,
    )
    const error = caught as AgentLinkError
    expect(caught).toBeInstanceOf(AgentLinkError)
    expect(error.code).toBe(AGY_LINK_ERROR.AGENT_REFUSED)
    expect(error.jsonRpc?.code).toBe(-32000)
    await link.close()
  })
})

describe('AgentLink 关闭语义', () => {
  it('close 后在途请求按 AGY_LINK_CLOSED 拒绝', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      }
    })
    const link = new AgentLink({ stream: pair.stream })
    link.start()
    await link.initialize()
    const pending = link.request('session/list', {})
    await link.close()
    await expect(pending).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
    await expect(link.request('session/list', {})).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
  })

  it('agentStreamFromSubprocess 在 stdio 不完整时抛 AGY_LAUNCH_FAILED', () => {
    expect(() =>
      agentStreamFromSubprocess({
        stdin: undefined,
        stdout: undefined,
        stderr: undefined,
        control: undefined,
        collected: {},
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate: () => undefined,
        waitForExit: async () => true,
      } as never),
    ).toThrowError(expect.objectContaining({ code: AGY_LINK_ERROR.LAUNCH_FAILED }))
  })
})

describe('launchAcpAgent', () => {
  it('默认把 cwd 和 PATH 设为官方二进制所在目录', () => {
    const specs: unknown[] = []
    const subprocess = {
      spawn: (spec: unknown) => {
        specs.push(spec)
        return {
          stdin: undefined,
          stdout: undefined,
          collected: {},
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: () => undefined,
        }
      },
    }
    const exe = process.platform === 'win32' ? 'D:\\cache\\agy_acp_server.exe' : '/cache/agy_acp_server.exe'
    launchAcpAgent(subprocess as never, { executable: exe, tmpDir: 'D:\\tmp\\agy' })
    expect(specs).toHaveLength(1)
    const spec = specs[0] as {
      cwd: string
      env: { PATH: string; TEMP: string; TMP: string; AGY_CLI_AUTO_COMPACT_OVERRIDE?: string }
      argv: string[]
    }
    expect(spec.argv[0]).toBe(exe)
    expect(spec.cwd.toLowerCase()).toBe(process.platform === 'win32' ? 'd:\\cache' : '/cache')
    expect(spec.env.PATH.toLowerCase().startsWith(spec.cwd.toLowerCase())).toBe(true)
    expect(spec.env.TEMP).toBe('D:\\tmp\\agy')
    expect(spec.env.TMP).toBe('D:\\tmp\\agy')
    expect(spec.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe('100%')
  })

  it('officialAgentEnv 为 PyInstaller 强制写入可写 TEMP/TMP', () => {
    const env = officialAgentEnv({
      binaryDir: 'D:\\bin',
      tmpDir: 'D:\\tmp\\agy',
      parent: { PATH: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\x', SystemRoot: 'C:\\Windows' },
    })
    expect(env.TEMP).toBe('D:\\tmp\\agy')
    expect(env.TMP).toBe('D:\\tmp\\agy')
    expect(env.TMPDIR).toBe('D:\\tmp\\agy')
    expect(env.USERPROFILE).toBe('C:\\Users\\x')
    expect(env.SystemRoot).toBe('C:\\Windows')
  })

  it('officialAgentEnv 用隔离账号的 HOME 覆盖真实用户目录', () => {
    const env = officialAgentEnv({
      binaryDir: 'D:\\bin',
      tmpDir: 'D:\\tmp\\agy',
      homeDir: 'D:\\accounts\\acc_1',
      parent: { HOME: 'D:\\Users\\x', USERPROFILE: 'D:\\Users\\x', SystemRoot: 'C:\\Windows' },
    })
    expect(env.HOME).toBe('D:\\accounts\\acc_1')
    expect(env.ANTIGRAVITY_GEMINI_DIR).toBe(join('D:\\accounts\\acc_1', '.gemini'))
    expect(env.GEMINI_CLI_HOME).toBeUndefined()
    // 平台相关的 USERPROFILE / DBUS 覆盖在 isolated-home 单测里按平台断言。
    expect(env.SystemRoot).toBe('C:\\Windows')
  })

  it('officialAgentEnv 未配置代理时不注入任何 *_PROXY 变量', () => {
    const env = officialAgentEnv({ binaryDir: 'D:\\bin', tmpDir: 'D:\\tmp\\agy', parent: {} })
    expect(Object.keys(env).filter((key) => key.toLowerCase().includes('proxy'))).toEqual([])
  })

  it('officialAgentEnv 把代理写入大小写两套变量，loopback 始终绕过', () => {
    const env = officialAgentEnv({
      binaryDir: 'D:\\bin',
      tmpDir: 'D:\\tmp\\agy',
      proxy: { url: '127.0.0.1:7890' },
      parent: { HTTP_PROXY: 'http://stale:1' },
    })
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.https_proxy).toBe('http://127.0.0.1:7890')
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1')
    expect(env.TEMP).toBe('D:\\tmp\\agy')
  })

  it('launchAcpAgent 把代理透传给子进程 env', () => {
    const specs: unknown[] = []
    const subprocess = {
      spawn: (spec: unknown) => {
        specs.push(spec)
        return {
          stdin: {},
          stdout: {},
          collected: { stderr: { readFrom: () => ({ text: '' }) } },
          terminate: () => undefined,
        }
      },
    }
    launchAcpAgent(subprocess as never, {
      executable: process.platform === 'win32' ? 'D:\\cache\\agy_acp_server.exe' : '/cache/agy_acp_server.exe',
      tmpDir: 'D:\\tmp\\agy',
      proxy: { url: 'http://127.0.0.1:7890', bypass: '10.0.0.0/8' },
    })
    const spec = specs[0] as { env: Record<string, string> }
    expect(spec.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(spec.env.NO_PROXY).toBe('10.0.0.0/8,localhost,127.0.0.1,::1')
  })

  it('代理地址非法时 launchAcpAgent 就地抛出，不 spawn', () => {
    let spawned = false
    const subprocess = {
      spawn: () => {
        spawned = true
        return { stdin: {}, stdout: {}, terminate: () => undefined }
      },
    }
    expect(() =>
      launchAcpAgent(subprocess as never, {
        executable: process.platform === 'win32' ? 'D:\\cache\\agy_acp_server.exe' : '/cache/agy_acp_server.exe',
        tmpDir: 'D:\\tmp\\agy',
        proxy: { url: 'ftp://127.0.0.1:21' },
      }),
    ).toThrow()
    expect(spawned).toBe(false)
  })
})

describe('AgentLink 请求写出失败', () => {
  it('写出失败时清理未完成请求，不留下 unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    const stream: Stream = {
      writable: new WritableStream<AnyMessage>({
        write() {
          throw new Error('pipe broken')
        },
      }),
      readable: new ReadableStream<AnyMessage>({
        start() {
          /* 永不产出 */
        },
      }),
    }
    const link = new AgentLink({ stream, requestTimeoutMs: 30 })
    link.start()
    try {
      await expect(link.request('session/list', {})).rejects.toThrow('pipe broken')
      // 等超过 requestTimeoutMs：修复前该 pending 条目没人消费，定时器到期后会
      // reject 一个无人 await 的 promise（Node 默认行为是终止进程）。
      await new Promise((resolve) => setTimeout(resolve, 120))
    } finally {
      process.off('unhandledRejection', onUnhandled)
      await link.close()
    }
    expect(unhandled).toEqual([])
  })
})

describe('ACP 单帧上限', () => {
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
  const sourceOf = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk)
        controller.close()
      },
    })
  const readAll = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let text = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return text
      text += decoder.decode(value, { stream: true })
    }
  }

  it('换行会把帧计数归零，多帧拼接不会被误判超限', async () => {
    const stream = boundedFrameStream(sourceOf(encode('{"a":1}\n{"b":2}\n')), 8)
    expect(await readAll(stream)).toBe('{"a":1}\n{"b":2}\n')
  })

  it('单个 chunk 就超限时按协议违规报错，而不是无界缓冲', async () => {
    const stream = boundedFrameStream(sourceOf(encode('x'.repeat(12))), 8)
    const failure = await stream
      .getReader()
      .read()
      .catch((cause: unknown) => cause)
    expect(failure).toBeInstanceOf(AgentLinkError)
    expect((failure as AgentLinkError).code).toBe(AGY_LINK_ERROR.PROTOCOL_VIOLATION)
    expect((failure as Error).message).toContain('单帧超过上限')
  })

  it('跨 chunk 累计的同一帧超限同样失败', async () => {
    const stream = boundedFrameStream(sourceOf(encode('x'.repeat(6)), encode('y'.repeat(6))), 8)
    const reader = stream.getReader()
    await reader.read()
    const failure = await reader.read().catch((cause: unknown) => cause)
    expect((failure as AgentLinkError).code).toBe(AGY_LINK_ERROR.PROTOCOL_VIOLATION)
  })
})

describe('AgentLink 活跃续期超时（onTimerControl）', () => {
  it('touch 续期与 pause/resume 暂停能让长耗时请求超过初始 timeoutMs 仍正常返回', async () => {
    let resolveServer!: () => void
    const serverReady = new Promise<void>((r) => {
      resolveServer = r
    })
    let reqId: number | string | null | undefined
    let respond!: (value: unknown) => void
    const stream: Stream = {
      writable: new WritableStream<AnyMessage>({
        write(msg) {
          if ('method' in msg && 'id' in msg && msg.method === 'session/prompt') {
            reqId = msg.id
            resolveServer()
          }
        },
      }),
      readable: new ReadableStream<AnyMessage>({
        start(controller) {
          respond = (result) => {
            controller.enqueue({ jsonrpc: '2.0', id: reqId!, result })
            controller.close()
          }
        },
      }),
    }

    const link = new AgentLink({ stream, requestTimeoutMs: 60 })
    link.start()
    try {
      let control: { touch(): void; pause(): void; resume(): void } | undefined
      const pending = link.request<{ stopReason: string }>(
        'session/prompt',
        {},
        {
          timeoutMs: 60,
          onTimerControl: (c) => {
            control = c
          },
        },
      )
      await serverReady
      expect(control).toBeDefined()

      // 连续 touch 超过 60ms（累计 90ms）不超时
      await new Promise((r) => setTimeout(r, 35))
      control!.touch()
      await new Promise((r) => setTimeout(r, 35))
      control!.touch()
      // pause 后等待远超 60ms（100ms）也不超时
      control!.pause()
      await new Promise((r) => setTimeout(r, 100))
      control!.resume()
      await new Promise((r) => setTimeout(r, 20))

      respond({ stopReason: 'end_turn' })
      await expect(pending).resolves.toEqual({ stopReason: 'end_turn' })
    } finally {
      await link.close()
    }
  })

  it('无活动且未暂停时仍在 timeoutMs 后报 AGY_REQUEST_TIMEOUT', async () => {
    const stream: Stream = {
      writable: new WritableStream<AnyMessage>({
        write() {
          /* keep open */
        },
      }),
      readable: new ReadableStream<AnyMessage>({
        start() {
          /* silent */
        },
      }),
    }
    const link = new AgentLink({ stream, requestTimeoutMs: 40 })
    link.start()
    try {
      let control: { touch(): void; pause(): void; resume(): void } | undefined
      const pending = link.request(
        'session/prompt',
        {},
        {
          timeoutMs: 40,
          onTimerControl: (c) => {
            control = c
          },
        },
      )
      control!.pause()
      await new Promise((r) => setTimeout(r, 60))
      control!.resume()
      await expect(pending).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
    } finally {
      await link.close()
    }
  })

  it('boundedFrameStream 遇到跨 chunk 换行前先校验整帧长度（不漏检超大帧）', async () => {
    const chunk1 = new Uint8Array(60).fill(0x61) // 60 bytes without \n
    const chunk2 = new Uint8Array(50).fill(0x62)
    chunk2[49] = 0x0a // 60 + 49 = 109 bytes > limit 100
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk1)
        controller.enqueue(chunk2)
        controller.close()
      },
    })
    const bounded = boundedFrameStream(source, 100)
    const reader = bounded.getReader()
    const first = await reader.read()
    expect(first.done).toBe(false)
    await expect(reader.read()).rejects.toMatchObject({ code: AGY_LINK_ERROR.PROTOCOL_VIOLATION })
  })

  it.each(['missing', 'loaded', 'other-error', 'other-id', 'other-version', 'no-load', 'no-permission', 'load-error'])(
    'проверяет потерю сессии до prompt, без генераций и повторов: %s',
    async (scenario) => {
      const { stream, agentIn, agentOut } = fakePair()
      const link = new AgentLink({ stream, requestTimeoutMs: 1000 })
      const request = { sessionId: 'original', cwd: '/work', mcpServers: [] }
      const methods: string[] = []
      const hintId = scenario === 'other-id' ? 'wrong' : request.sessionId
      const hint = `Failed to read session ${hintId}; retry, or load it with session/load`
      const resumeError = { code: -32603, message: scenario === 'other-error' ? `${hint}.` : hint }
      const responder = (async () => {
        for (;;) {
          const { done, value } = await agentIn.read()
          if (done) return
          if (!('method' in value) || !('id' in value) || value.id === undefined) continue
          methods.push(value.method)
          const frame = { jsonrpc: '2.0' as const, id: value.id }
          if (value.method === 'initialize') {
            await agentOut.write({
              ...frame,
              result: {
                protocolVersion: 1,
                agentInfo: {
                  name: 'Antigravity ACP Server',
                  version: scenario === 'other-version' ? '1.5.33' : '1.5.32',
                },
                agentCapabilities: { loadSession: scenario !== 'no-load', sessionCapabilities: { resume: {} } },
              },
            })
          } else if (value.method === 'session/resume') {
            await agentOut.write({ ...frame, error: resumeError })
          } else if (value.method === 'session/load') {
            expect(value.params).toEqual(request)
            if (scenario === 'loaded') await agentOut.write({ ...frame, result: { configOptions: [] } })
            else
              await agentOut.write({
                ...frame,
                error: { code: scenario === 'missing' ? -32002 : -32603, message: 'load' },
              })
          }
        }
      })()
      link.start()
      try {
        await link.initialize()
        const result = link.resumeSession(request, undefined, scenario !== 'no-permission')
        if (scenario === 'loaded') {
          await expect(result).resolves.toEqual({ configOptions: [] })
          expect(link.sessionId).toBe(request.sessionId)
        } else {
          const error =
            scenario === 'missing'
              ? { code: -32002 }
              : scenario === 'load-error'
                ? { code: -32603, message: 'load' }
                : resumeError
          await expect(result).rejects.toMatchObject({ jsonRpc: error })
          expect(link.sessionId).toBeUndefined()
        }
        const load = ['loaded', 'missing', 'load-error'].includes(scenario)
        expect(methods).toEqual(['initialize', 'session/resume', ...(load ? ['session/load'] : [])])
      } finally {
        await link.close()
        await responder
      }
    },
  )

  it('supportsForkSession / forkSession 校验能力、转发请求并识别 -32002 资源不存在错误', async () => {
    const { stream, agentIn, agentOut } = fakePair()
    const link = new AgentLink({ stream, requestTimeoutMs: 500 })
    link.start()
    const seenMethods: string[] = []
    const responder = (async () => {
      for (;;) {
        const { done, value } = await agentIn.read()
        if (done) break
        if (!('method' in value) || !('id' in value) || value.id === undefined) continue
        seenMethods.push(value.method)
        if (value.method === 'initialize') {
          await agentOut.write({
            jsonrpc: '2.0',
            id: value.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { resume: {}, fork: {} } },
            },
          })
        } else if (value.method === 'session/fork') {
          const p = value.params as { sessionId: string }
          if (p.sessionId === 'missing-parent') {
            await agentOut.write({
              jsonrpc: '2.0',
              id: value.id,
              error: { code: ACP_JSONRPC_RESOURCE_NOT_FOUND, message: 'session not found' },
            })
          } else {
            await agentOut.write({
              jsonrpc: '2.0',
              id: value.id,
              result: { sessionId: 'forked-sess-1', configOptions: [] },
            })
          }
        }
      }
    })()

    try {
      await link.initialize()
      expect(link.supportsForkSession()).toBe(true)
      const res = await link.forkSession({ sessionId: 'parent-sess-1', cwd: '/work', mcpServers: [] })
      expect(res.sessionId).toBe('forked-sess-1')
      expect(link.sessionId).toBe('forked-sess-1')

      let caught: unknown
      try {
        await link.forkSession({ sessionId: 'missing-parent', cwd: '/work', mcpServers: [] })
      } catch (err) {
        caught = err
      }
      expect(isResourceNotFoundError(caught)).toBe(true)
      // Тестовый сервер всегда возвращает forked-sess-1, в том числе при попытке разветвить его самого.
      await expect(
        link.forkSession({ sessionId: 'forked-sess-1', cwd: '/work', mcpServers: [] }),
      ).rejects.toMatchObject({ code: AGY_LINK_ERROR.PROTOCOL_VIOLATION })
      expect(seenMethods).toEqual(['initialize', 'session/fork', 'session/fork', 'session/fork'])
    } finally {
      await link.close()
      await responder
    }
  })

  it('P2 #11: 共享链路极早单方 abort 不误关整条 AgentLink，且仍发送 $/cancel_request 并保留其他并发会话可用', async () => {
    const pair = fakePair()
    const cancels: unknown[] = []
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      } else if (message.method === '$/cancel_request') {
        cancels.push(message.params)
      } else if (message.method === 'session/list') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessions: ['alive'] } })
      } else if (message.method === 'session/prompt') {
        // 保持静默，由调用方 abort 取消
      }
    })

    const link = new AgentLink({ stream: pair.stream })
    link.start()
    try {
      await link.initialize()

      // 同步立刻 abort（在 this.#write microtask 完成之前），模拟共享链路上单方极早取消
      const ac = new AbortController()
      const abortedReq = link.request('session/prompt', { sessionId: 's-cancel', prompt: [] }, { signal: ac.signal })
      const peerReq = link.request<{ sessions: string[] }>('session/list', {})
      ac.abort(new Error('user cancelled immediately'))

      await expect(abortedReq).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
      expect(link.closed).toBe(false)
      await expect(peerReq).resolves.toEqual({ sessions: ['alive'] })
      await vi.waitFor(() => expect(cancels).toHaveLength(1))

      // 后续请求仍可在同一共享链路上正常往返
      await expect(link.request('session/list', {})).resolves.toEqual({ sessions: ['alive'] })
      expect(link.closed).toBe(false)
    } finally {
      await link.close()
    }
  })
})

describe('AgentLink AsyncDisposable 与定时器清理加固', () => {
  it('[Symbol.asyncDispose]() 支持 await using 自动关闭链路并拒绝在途请求', async () => {
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
      }
    })

    let capturedLink: AgentLink | undefined
    let inflight!: Promise<unknown>
    {
      await using link = new AgentLink({ stream: pair.stream })
      capturedLink = link
      link.start()
      await link.initialize()
      inflight = link.request('session/list', {})
      void inflight.catch(() => undefined)
      expect(link.closed).toBe(false)
    }

    expect(capturedLink?.closed).toBe(true)
    await expect(inflight).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
    // 再次显式调用 [Symbol.asyncDispose] 或 close 保持幂等
    await capturedLink?.[Symbol.asyncDispose]()
    await capturedLink?.close()
  })

  it('pause/resume/touch 定时器在 close 时全部清理，关闭后再调用控制器不会泄漏新定时器', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    pumpAgent(pair, () => undefined)
    const link = new AgentLink({ stream: pair.stream, requestTimeoutMs: 5_000, closeTimeoutMs: 100 })
    link.start()

    let control: RequestTimerControl | undefined
    const pending = link.request(
      'session/prompt',
      {},
      {
        timeoutMs: 5_000,
        onTimerControl: (c) => {
          control = c
        },
      },
    )
    void pending.catch(() => undefined)

    expect(control).toBeDefined()
    expect(vi.getTimerCount()).toBe(1)

    // touch 重置定时器，维持单一活跃定时器
    control!.touch()
    expect(vi.getTimerCount()).toBe(1)

    // pause 清除定时器；暂停期间 touch 不重新挂载定时器
    control!.pause()
    expect(vi.getTimerCount()).toBe(0)
    control!.touch()
    expect(vi.getTimerCount()).toBe(0)

    // resume 重新挂载定时器
    control!.resume()
    expect(vi.getTimerCount()).toBe(1)

    // close 立刻清理在途定时器与关闭超时定时器，且关闭后再次 touch/resume 不泄漏定时器
    await link.close()
    await expect(pending).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
    expect(vi.getTimerCount()).toBe(0)

    control!.resume()
    control!.touch()
    control!.pause()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('pause 状态下 close 不遗留定时器，且请求定时器均调用 unref()', async () => {
    const unrefSpy = vi.fn()
    const realSetTimeout = globalThis.setTimeout
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(fn, ms, ...args)
      const origUnref = handle.unref?.bind(handle)
      handle.unref = () => {
        unrefSpy()
        return origUnref ? origUnref() : handle
      }
      return handle
    }) as typeof setTimeout)

    try {
      const pair = fakePair()
      pumpAgent(pair, () => undefined)
      const link = new AgentLink({ stream: pair.stream, requestTimeoutMs: 10_000, closeTimeoutMs: 50 })
      link.start()

      let control: RequestTimerControl | undefined
      const pending = link.request(
        'session/prompt',
        {},
        {
          onTimerControl: (c) => {
            control = c
          },
        },
      )
      void pending.catch(() => undefined)
      control!.touch()
      control!.pause()
      await link.close()
      await expect(pending).rejects.toMatchObject({ code: AGY_LINK_ERROR.LINK_CLOSED })
      // 初始定时 + touch 重置 + closeBounded 兜底定时均调用了 unref()
      expect(unrefSpy).toHaveBeenCalledTimes(3)
    } finally {
      setTimeoutSpy.mockRestore()
    }
  })

  it('onTimerControl 同步抛错时立即清理 pending 与定时器，不误关共享链路', async () => {
    vi.useFakeTimers()
    const pair = fakePair()
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'session/list') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessions: ['ok'] } })
      }
    })
    const link = new AgentLink({ stream: pair.stream, requestTimeoutMs: 5_000 })
    link.start()

    await expect(
      link.request(
        'session/prompt',
        {},
        {
          onTimerControl: () => {
            throw new Error('timer hook failed')
          },
        },
      ),
    ).rejects.toThrow('timer hook failed')

    expect(vi.getTimerCount()).toBe(0)
    expect(link.closed).toBe(false)

    // 链路依然健康，后续请求正常完成
    await expect(link.request('session/list', {})).resolves.toEqual({ sessions: ['ok'] })
    await link.close()
  })

  it('非对象 JSON 帧（null / 原始值 / 数组）由 isRecord 拦截留痕，不崩溃也不关闭链路', async () => {
    const pair = fakePair()
    const violations: string[] = []
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        await pair.agentOut.write(null as unknown as AnyMessage)
        await pair.agentOut.write('not-an-object' as unknown as AnyMessage)
        await pair.agentOut.write([1, 2, 3] as unknown as AnyMessage)
      } else if (message.method === 'session/list') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { sessions: [] } })
      }
    })
    const link = new AgentLink({
      stream: pair.stream,
      handlers: { onProtocolViolation: (detail) => void violations.push(detail) },
    })
    link.start()
    try {
      await link.initialize()
      await expect(link.request('session/list', {})).resolves.toEqual({ sessions: [] })
      expect(link.closed).toBe(false)
      await vi.waitFor(() => expect(violations).toHaveLength(3))
    } finally {
      await link.close()
    }
  })

  it('launchAcpAgent 在提供 homeDir 时自动隔离文件凭据，未提供 homeDir 时仍支持显式 forceFileTokenStorage', () => {
    const specs: Array<{ env: Record<string, string | undefined> }> = []
    const subprocess = {
      spawn: (spec: { env: Record<string, string | undefined> }) => {
        specs.push(spec)
        return { stdin: {}, stdout: {}, collected: {}, terminate: () => undefined }
      },
    }
    const exe = process.platform === 'win32' ? 'D:\\cache\\agy_acp_server.exe' : '/cache/agy_acp_server.exe'
    launchAcpAgent(subprocess as never, {
      executable: exe,
      tmpDir: '/tmp/agy',
      homeDir: '/accounts/acc-1',
      forceFileTokenStorage: true,
    })
    launchAcpAgent(subprocess as never, {
      executable: exe,
      tmpDir: '/tmp/agy',
      forceFileTokenStorage: true,
    })
    expect(specs[0]?.env.HOME).toBe('/accounts/acc-1')
    expect(specs[0]?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(specs[1]?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(specs[1]?.env.ANTIGRAVITY_GEMINI_DIR).toBeUndefined()
  })

  it('readPackageVersion 缓存包版本且与 AGY_CLIENT_INFO.version 一致', () => {
    const first = readPackageVersion()
    const second = readPackageVersion()
    expect(first).toBe(second)
    expect(first.length).toBeGreaterThan(0)
    expect(AGY_CLIENT_INFO.version).toBe(first)
  })

  it('src/protocol/ 模块无任何 ../bridge/ 反向依赖且按模块清晰拆分', () => {
    const protocolDir = fileURLToPath(new URL('../src/protocol', import.meta.url))
    const files = readdirSync(protocolDir)
      .filter((name) => name.endsWith('.ts'))
      .sort()
    expect(files).toEqual(['acp-types.ts', 'agent-link.ts', 'agent-stream.ts'])
    for (const file of files) {
      const source = readFileSync(join(protocolDir, file), 'utf8')
      expect(source, `${file} 不应依赖 ../bridge/`).not.toMatch(/['"]\.\.\/bridge\//)
    }
  })

  it('onRequestPermission 处理器抛错时回传标准 JSON-RPC -32603 (internalError) 而非 -32000 (authRequired)', async () => {
    const pair = fakePair()
    const replies: Array<{ id?: unknown; error?: { code?: number; message?: string } }> = []
    pumpAgent(pair, async (message, reply) => {
      if (message.method === 'initialize') {
        await reply({ jsonrpc: '2.0', id: message.id!, result: { protocolVersion: 1 } })
        return
      }
      if ('error' in message) {
        replies.push(message as { id?: unknown; error?: { code?: number; message?: string } })
      }
    })

    const link = new AgentLink({
      stream: pair.stream,
      handlers: {
        onRequestPermission: async () => {
          throw new Error('handler crashed')
        },
      },
    })
    link.start()
    try {
      await link.initialize()
      await pair.agentOut.write({
        jsonrpc: '2.0',
        id: 'perm-err-1',
        method: 'session/request_permission',
        params: { sessionId: 's-1', toolCall: { toolCallId: 'tc-1' }, options: [] },
      })
      await vi.waitFor(() => expect(replies).toHaveLength(1))
      expect(replies[0]).toMatchObject({
        id: 'perm-err-1',
        error: { code: -32603, message: 'handler crashed' },
      })
    } finally {
      await link.close()
    }
  })

  it('ndjsonStreamFromStdio 支持跨 chunk UTF-8 切帧、空行跳过、单帧超限拦截与写端背压', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stream = ndjsonStreamFromStdio(stdin, stdout, 64)
    const reader = stream.readable.getReader()
    const writer = stream.writable.getWriter()

    // 1. 跨 chunk UTF-8 多字节字符 + 空行 + 尾部无换行收尾
    const utf8Line = Buffer.from('{"jsonrpc":"2.0","id":1,"result":{"msg":"你好世界"}}\n', 'utf8')
    stdout.write(utf8Line.subarray(0, 38)) // 刻意从多字节中文中间切断
    stdout.write(utf8Line.subarray(38))
    stdout.write('\n   \n{"jsonrpc":"2.0","id":2,"result":{"ok":true}}')
    stdout.end()

    const first = await reader.read()
    const second = await reader.read()
    const end = await reader.read()
    expect(first.value).toEqual({ jsonrpc: '2.0', id: 1, result: { msg: '你好世界' } })
    expect(second.value).toEqual({ jsonrpc: '2.0', id: 2, result: { ok: true } })
    expect(end.done).toBe(true)

    // 2. 写端按行写出 NDJSON 并正常关闭
    const written: string[] = []
    stdin.on('data', (chunk: Buffer) => written.push(chunk.toString('utf8')))
    await writer.write({ jsonrpc: '2.0', id: 7, method: 'ping', params: {} })
    await writer.close()
    expect(written.join('')).toBe('{"jsonrpc":"2.0","id":7,"method":"ping","params":{}}\n')

    // 3. 单帧超限立即抛 AGY_PROTOCOL_VIOLATION
    const stdout2 = new PassThrough()
    const bounded = ndjsonStreamFromStdio(new PassThrough(), stdout2, 16)
    const reader2 = bounded.readable.getReader()
    stdout2.write('{"jsonrpc":"2.0","long":"0123456789abcdef"}\n')
    await expect(reader2.read()).rejects.toMatchObject({ code: AGY_LINK_ERROR.PROTOCOL_VIOLATION })

    // 4. 写端背压等待 drain 后再 resolve，已关闭 stdin 立即 reject
    let releaseWrite: (() => void) | undefined
    const slowStdin = new Writable({
      highWaterMark: 1,
      write(_chunk, _enc, cb) {
        releaseWrite = cb
      },
    })
    const bpStream = ndjsonStreamFromStdio(slowStdin, new PassThrough())
    const bpWriter = bpStream.writable.getWriter()
    let bpSettled = false
    const writePromise = bpWriter.write({ jsonrpc: '2.0', id: 9, method: 'test', params: {} }).then(() => {
      bpSettled = true
    })
    await Promise.resolve()
    expect(bpSettled).toBe(false)
    releaseWrite?.()
    await writePromise
    expect(bpSettled).toBe(true)

    slowStdin.destroy()
    await expect(bpWriter.write({ jsonrpc: '2.0', id: 10, method: 'test', params: {} })).rejects.toThrow()
  })
})
