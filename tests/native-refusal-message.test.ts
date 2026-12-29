/**
 * `PromptTurn` 对被拒非预期原生活动的报错文案回归（docs/claims.md #72）。
 *
 * agy 在权限请求被拒后会立即结束回合，DSH 侧只看到一段 reasoning 之后的 `AGY_NATIVE_ACTIVITY_REFUSED`。
 * 报错必须点名被拒的原生工具，用户才知道是模型改用了原生工具而不是桥工具出错；名称只收固定字符集的
 * 程序化名称，不把 title、参数或路径写进报错，`mcp_` 前缀的桥工具不点名。
 * 拒绝响应本身、输出块与 finish 种类必须与点名之前完全一致。
 */
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import { describe, expect, it } from 'vitest'
import { type NativeRefusalInfo, PromptTurn } from '../src/session/turn-runner.js'

const SESSION = 'acp-session-test'
const BASE_MESSAGE =
  'Antigravity ACP завершил ход без ответа. Отклонено запросов встроенных или неизвестных инструментов: '
const SUFFIX_RE =
  /^Antigravity ACP завершил ход без ответа\. Отклонено запросов встроенных или неизвестных инструментов: (\d+)\. Инструменты: (.+)\. Вместо них модель должна использовать инструменты сессии mcp_dsh-tools_\*\.$/

function permissionRequest(name: unknown, toolCallId = 'call-1'): RequestPermissionRequest {
  return {
    sessionId: SESSION,
    toolCall: { toolCallId, name, kind: 'read', rawInput: { Path: '/home/u/proj/a.ts' } },
    options: [
      { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
      { optionId: 'deny', kind: 'reject_once', name: 'Reject' },
    ],
  } as unknown as RequestPermissionRequest
}

type Step = ['thought', string] | ['text', string] | ['permission', unknown, string?] | ['request', string] | ['resume']

interface ScenarioResult {
  kind: string | undefined
  code: string | undefined
  message: string
  permissionResponses: string[]
  refusals: NativeRefusalInfo[]
  blocks: string
}

async function runScenario(steps: Step[]): Promise<ScenarioResult> {
  let settlePrompt: (response: { stopReason: string }) => void = () => undefined
  const refusals: NativeRefusalInfo[] = []
  const permissionResponses: string[] = []
  const turn = new PromptTurn(SESSION, {
    link: {
      prompt: () =>
        new Promise<{ stopReason: string }>((resolve) => {
          settlePrompt = resolve
        }),
      cancel: async () => undefined,
    } as never,
    bridge: {
      hasPending: () => false,
      deliverResults: async () => undefined,
      exposedToolSchemas: () => [],
      exposedToolNames: () => [],
    } as never,
    bridgeOwner: 'owner-refusal',
    promptTimeoutMs: 60_000,
    parkSettleMs: 5,
    onNativeRefusal: (info) => refusals.push(info),
    onTerminate: () => undefined,
  })
  turn.startPrompt([{ type: 'text', text: 'hi' }])
  for (const step of steps) {
    if (step[0] === 'permission')
      permissionResponses.push(JSON.stringify(turn.handleRequestPermission(step[1] as RequestPermissionRequest)))
    else if (step[0] === 'request') turn.handleUnexpectedNativeRequest(step[1])
    else if (step[0] === 'thought') {
      turn.handleSessionUpdate({
        sessionId: SESSION,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: step[1] } },
      })
    } else if (step[0] === 'text') {
      turn.handleSessionUpdate({
        sessionId: SESSION,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: step[1] } },
      })
    } else turn.resume()
  }
  settlePrompt({ stopReason: 'end_turn' })
  const chunks: Array<Record<string, unknown>> = []
  for (;;) {
    const chunk = await turn.nextChunk()
    if (chunk === undefined) break
    chunks.push(chunk as unknown as Record<string, unknown>)
  }
  const finish = chunks.find((chunk) => chunk.type === 'finish') as
    | { reason?: { kind?: string; failure?: { code?: string; message?: string } } }
    | undefined
  return {
    kind: finish?.reason?.kind,
    code: finish?.reason?.failure?.code,
    message: finish?.reason?.failure?.message ?? '',
    permissionResponses,
    refusals,
    blocks: JSON.stringify(chunks.filter((chunk) => chunk.type === 'block-end').map((chunk) => chunk.block)),
  }
}

const REJECTED = '{"outcome":{"outcome":"selected","optionId":"deny"}}'

describe('PromptTurn native refusal message', () => {
  it('names the refused native tool after an empty turn ended by a refused permission request', async () => {
    const result = await runScenario([
      ['thought', 'I will read the docs next.'],
      ['permission', permissionRequest('read_file')],
    ])
    expect(result.code).toBe('AGY_NATIVE_ACTIVITY_REFUSED')
    expect(result.kind).toBe('error')
    expect(result.message).toMatch(SUFFIX_RE)
    expect(result.message.match(SUFFIX_RE)?.slice(1)).toEqual(['1', 'read_file'])
    expect(result.permissionResponses).toEqual([REJECTED])
    expect(result.refusals).toEqual([
      { kind: 'permission', detail: 'session/request_permission', count: 1, toolName: 'read_file' },
    ])
    expect(result.blocks).toBe(JSON.stringify([{ type: 'reasoning', text: 'I will read the docs next.' }]))
  })

  it('names an undeclared native capability by its method name', async () => {
    const result = await runScenario([
      ['request', 'fs/read_text_file'],
      ['thought', '…'],
    ])
    expect(result.code).toBe('AGY_NATIVE_ACTIVITY_REFUSED')
    expect(result.message.match(SUFFIX_RE)?.slice(1)).toEqual(['1', 'fs/read_text_file'])
    expect(result.refusals[0]?.toolName).toBe('fs/read_text_file')
  })

  it('labels an undeclared native capability only when its method name is a lowercase two-segment identifier', async () => {
    for (const method of ['read_file', 'FS/ReadTextFile', 'fs/read text file', 'fs/read_text_file\n', 'fs//x']) {
      const result = await runScenario([['request', method]])
      expect(result.code, JSON.stringify(method)).toBe('AGY_NATIVE_ACTIVITY_REFUSED')
      expect(result.message, JSON.stringify(method)).toBe(`${BASE_MESSAGE}1.`)
      expect(result.refusals[0]?.toolName, JSON.stringify(method)).toBeUndefined()
      expect(result.refusals[0]?.detail, JSON.stringify(method)).toBe(method)
    }
  })

  it('lists each refused tool once while still counting every refusal', async () => {
    const twice = await runScenario([
      ['permission', permissionRequest('read_file', 'call-1')],
      ['permission', permissionRequest('read_file', 'call-2')],
    ])
    expect(twice.message.match(SUFFIX_RE)?.slice(1)).toEqual(['2', 'read_file'])
    const distinct = await runScenario([
      ['permission', permissionRequest('read_file', 'call-1')],
      ['permission', permissionRequest('view_file', 'call-2')],
    ])
    expect(distinct.message.match(SUFFIX_RE)?.slice(1)).toEqual(['2', 'read_file, view_file'])
  })

  it('does not echo bridge tool names, paths or anything outside a fixed character set', async () => {
    for (const name of [
      'mcp_dsh-tools_unknown',
      'mcp_dsh-tools-read',
      'read_file /etc/passwd',
      '/tmp/demo.png',
      'C:/demo.png',
      '../etc/passwd',
      'read_file\n',
      'x'.repeat(65),
    ]) {
      const result = await runScenario([['permission', permissionRequest(name)]])
      expect(result.code, String(name)).toBe('AGY_NATIVE_ACTIVITY_REFUSED')
      expect(result.message, String(name)).toBe(`${BASE_MESSAGE}1.`)
      expect(result.refusals[0]?.toolName, String(name)).toBeUndefined()
    }
  })

  it('counts only the current step after resume()', async () => {
    const result = await runScenario([
      ['permission', permissionRequest('read_file', 'call-1')],
      ['resume'],
      ['permission', permissionRequest('view_file', 'call-2')],
    ])
    expect(result.message.match(SUFFIX_RE)?.slice(1)).toEqual(['1', 'view_file'])
  })

  it('leaves turns without refusals and the empty-response path untouched', async () => {
    const answered = await runScenario([
      ['thought', '…'],
      ['text', 'done'],
    ])
    expect(answered.kind).toBe('stop')
    expect(answered.message).toBe('')
    expect(answered.refusals).toEqual([])
    const empty = await runScenario([['thought', '…']])
    expect(empty.kind).toBe('error')
    expect(empty.code).toBe('AGY_EMPTY_RESPONSE')
    expect(empty.message).toBe('Antigravity ACP завершил ход без текста и вызовов инструментов. Ответ не получен.')
  })
})
