/**
 * transcript / prompt-blocks / permission / media-path-guard 单元测试。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk'
import type { RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  describePermissionRequest,
  extractAutoReviewMeta,
  hasUnsafePathSyntax,
  isBridgeMcpToolCallUpdate,
  matchNativeImageGeneration,
  matchOffloadedMediaRead,
  parsePermissionHandoff,
  stripFileScheme,
} from '../src/session/permission.js'
import {
  buildCompactionDeltaPrompt,
  buildFullPrompt,
  buildMidTurnHostContent,
  buildToolPolicyText,
  buildToolResultContent,
  COMPACTION_SCOPE_OPEN,
  CURRENT_REQUEST_OPEN,
  HISTORY_OPEN,
  isDirectUserRequest,
  MID_TURN_EVENTS_OPEN,
  NATIVE_IMAGE_GEN_POLICY_LINE,
  OFFLOADED_MEDIA_HINT_TEXT,
} from '../src/session/transcript.js'
import { linkTestFile } from './helpers/link-test-file.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeAssistantMessage(text: string): RequestMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
  } as unknown as RequestMessage
}

function makePermRequest(overrides: Partial<RequestPermissionRequest> = {}): RequestPermissionRequest {
  return {
    sessionId: 'sess-1',
    toolCall: {
      toolCallId: 'tc-1',
      name: 'mcp_dsh-tools_bash',
      kind: 'execute',
      rawInput: { command: 'ls', description: 'list files' },
    },
    options: [
      { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
    ],
    ...overrides,
  } as RequestPermissionRequest
}

describe('transcript & prompt-blocks', () => {
  it('distinguishes direct user requests (user/goal/schedule/im/webhook) from host notifications and non-user roles', () => {
    const directKinds = [undefined, 'user', 'goal', 'schedule', 'im', 'webhook'] as const
    for (const kind of directKinds) {
      const msg = {
        role: 'user',
        content: [{ type: 'text', text: 'hi' }],
        ...(kind ? { source: { kind } } : {}),
      } as unknown as RequestMessage
      expect(isDirectUserRequest(msg)).toBe(true)
    }

    const nonDirectHost = {
      role: 'user',
      content: [{ type: 'text', text: 'subagent done' }],
      source: { kind: 'subagent-report' },
    } as unknown as RequestMessage
    expect(isDirectUserRequest(nonDirectHost)).toBe(false)

    expect(isDirectUserRequest(makeAssistantMessage('ok'))).toBe(false)
  })

  it('builds full prompt with tool policy, tool signatures, history notice, current request, and inline images', async () => {
    const tools: ToolSchema[] = [
      {
        name: 'read',
        description: 'Read a file.',
        parameters: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    ]
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const messages: RequestMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'old turn' }] },
      makeAssistantMessage('old reply'),
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect image' },
          {
            type: 'image',
            attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: pngBytes.byteLength },
          },
        ],
      } as unknown as RequestMessage,
    ]

    const blocks = await buildFullPrompt('You are helpful.', messages, tools, {
      supported: true,
      readImage: async (ref) => ({ ref, data: pngBytes }),
    })

    const texts = blocks.filter((b) => b.type === 'text').map((b) => b.text)
    expect(texts[0]).toContain('<dsh-system>You are helpful.</dsh-system>')
    expect(texts.some((t) => t.includes('<dsh-tool-signatures>'))).toBe(true)
    expect(texts.some((t) => t.includes(HISTORY_OPEN))).toBe(true)
    expect(texts.at(-1)).toContain(CURRENT_REQUEST_OPEN)
    expect(texts.at(-1)).toContain('inspect image')

    const imgBlock = blocks.find((b) => b.type === 'image')
    expect(imgBlock).toEqual({
      type: 'image',
      mimeType: 'image/png',
      data: Buffer.from(pngBytes).toString('base64'),
    })
  })

  it('builds compaction delta prompt with scope anchor when prefix is truncated, and tool/mid-turn image hints', async () => {
    const compactionBlocks = await buildCompactionDeltaPrompt(
      [
        { role: 'user', content: [{ type: 'text', text: 'first question' }] },
        makeAssistantMessage('cutoff answer'),
        { role: 'user', content: [{ type: 'text', text: 'summarize now' }] },
      ],
      { supported: false, truncatedPrefix: true },
    )
    expect(compactionBlocks[0]).toMatchObject({ type: 'text' })
    expect((compactionBlocks[0] as { type: 'text'; text: string }).text).toContain(COMPACTION_SCOPE_OPEN)
    expect((compactionBlocks[0] as { type: 'text'; text: string }).text).toContain('cutoff answer')

    const bytes = new Uint8Array([1, 2, 3])
    const toolContent = await buildToolResultContent(
      [
        { type: 'text', text: 'screenshot ready' },
        {
          type: 'image',
          attachment: { attachmentId: 'img-1', mediaType: 'image/png', bytes: 3 },
        } as unknown as RequestMessage['content'][number],
      ],
      { supported: true, readImage: async (ref) => ({ ref, data: bytes }) },
    )
    expect(toolContent.some((b) => b.type === 'image')).toBe(true)
    expect(toolContent.at(-1)).toEqual({ type: 'text', text: OFFLOADED_MEDIA_HINT_TEXT })

    // DSH coordinateSpace：逻辑坐标与编码尺寸不同时注入 <image_resize_notice>，相等时省略
    const scaledToolContent = await buildToolResultContent(
      [
        {
          type: 'image',
          attachment: {
            attachmentId: 'img-cua',
            mediaType: 'image/png',
            bytes: 3,
            width: 1000,
            height: 625,
            coordinateSpace: { width: 1440, height: 900 },
          },
        } as unknown as RequestMessage['content'][number],
      ],
      { supported: true, readImage: async (ref) => ({ ref, data: bytes }) },
    )
    expect(scaledToolContent[0]).toEqual({
      type: 'text',
      text: '<image_resize_notice>Coordinate space 1440x900. Convert preview pixels once using x = imageX * 1440 / 1000, y = imageY * 900 / 625.</image_resize_notice>',
    })
    expect(scaledToolContent[1]).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(scaledToolContent[2]).toEqual({ type: 'text', text: OFFLOADED_MEDIA_HINT_TEXT })

    const unscaledToolContent = await buildToolResultContent(
      [
        {
          type: 'image',
          attachment: {
            attachmentId: 'img-same',
            mediaType: 'image/png',
            bytes: 3,
            width: 1440,
            height: 900,
            coordinateSpace: { width: 1440, height: 900 },
          },
        } as unknown as RequestMessage['content'][number],
      ],
      { supported: true, readImage: async (ref) => ({ ref, data: bytes }) },
    )
    expect(unscaledToolContent).toHaveLength(2)
    expect(unscaledToolContent[0]).toMatchObject({ type: 'image', mimeType: 'image/png' })

    const midTurn = await buildMidTurnHostContent(
      [{ role: 'user', content: [{ type: 'text', text: 'worker finished' }] }],
      { supported: false },
    )
    expect(midTurn).toHaveLength(1)
    expect((midTurn[0] as { type: 'text'; text: string }).text).toContain(MID_TURN_EVENTS_OPEN)
    expect((midTurn[0] as { type: 'text'; text: string }).text).toContain('worker finished')
  })

  it('compacts per-tool PTC sections with inline fences and reports budget telemetry', async () => {
    const descLong = `Execute a shell command inside sandbox. ${'usage '.repeat(30)}`
    const argDoc = `Command string to run. \`\`\`json {}\`\`\` ${'argdoc '.repeat(25)}`
    const outDoc = `Captured stdout text. ${'outdoc '.repeat(25)}`
    const systemText = [
      'You are an AI agent powered by DeepSeek Harness.',
      '## Writing code for run_code',
      'Program-only SDK bindings:',
      '```ts',
      'type JsonValue = null | boolean | number | string',
      '```',
      '',
      'Available `run_code` tool `bash`:',
      '',
      descLong,
      '```ts',
      'tools.bash: (args: {',
      `  /** ${argDoc} */`,
      '  command: string;',
      '}) => Promise<{',
      `  /** ${outDoc} */`,
      '  stdout: string;',
      '}>',
      '```',
      '',
      'Available `run_code` tool `my-tool`:',
      '',
      'Short tool summary.',
      '```ts',
      'tools["my-tool"]: (args: {',
      '  /** Nested parameter doc */',
      '  id: string;',
      '}) => Promise<JsonValue>',
      '```',
    ].join('\n')

    const sysMsg = {
      role: 'system',
      content: [{ type: 'text', text: systemText }],
    } as unknown as RequestMessage
    const userMsg = {
      role: 'user',
      content: [{ type: 'text', text: 'first ptc message' }],
      source: { kind: 'user' },
    } as unknown as RequestMessage

    const byteLen = (blocks: Awaited<ReturnType<typeof buildFullPrompt>>) =>
      blocks.reduce((sum, b) => sum + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0), 0)

    const untouched = await buildFullPrompt(undefined, [sysMsg, userMsg], [], {
      supported: false,
      byteBudget: Number.POSITIVE_INFINITY,
    })
    const fullBytes = byteLen(untouched)

    // 1. summary 档：保留标题、单行描述摘要与完整 TS 签名，移除代码块内 JSDoc，并触发 onBudget 报告
    let summaryReport: { compactedSystemMode?: string; compactedSystemSavedBytes?: number } | undefined
    const summarized = await buildFullPrompt(undefined, [sysMsg, userMsg], [], {
      supported: false,
      byteBudget: fullBytes - 1,
      onBudget: (r) => {
        summaryReport = r
      },
    })
    const summaryBytes = byteLen(summarized)
    const summarizedText = summarized
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    expect(summaryBytes).toBeLessThan(fullBytes)
    expect(summaryReport?.compactedSystemMode).toBe('summary')
    expect(summaryReport?.compactedSystemSavedBytes).toBeGreaterThan(0)
    expect(summarizedText).toContain('Available `run_code` tool `bash`:')
    expect(summarizedText).toContain('Execute a shell command inside sandbox.')
    expect(summarizedText).toContain('…')
    expect(summarizedText).not.toContain(argDoc)
    expect(summarizedText).not.toContain(outDoc)
    expect(summarizedText).toContain('tools.bash: (args: {')
    expect(summarizedText).toContain('command: string;')
    expect(summarizedText).toContain('stdout: string;')
    expect(summarizedText).toContain('tools["my-tool"]: (args: {')
    expect(summarizedText).toContain('first ptc message')
    expect((sysMsg.content[0] as { type: 'text'; text: string }).text).toBe(systemText)

    // 2. strip 档：移除工具描述段，保留标题与全部 TS 签名
    let stripReport: { compactedSystemMode?: string; compactedSystemSavedBytes?: number } | undefined
    const stripped = await buildFullPrompt(undefined, [sysMsg, userMsg], [], {
      supported: false,
      byteBudget: summaryBytes - 1,
      onBudget: (r) => {
        stripReport = r
      },
    })
    const strippedText = stripped
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    expect(stripReport?.compactedSystemMode).toBe('strip')
    expect(strippedText).not.toContain('Execute a shell command inside sandbox.')
    expect(strippedText).not.toContain('Short tool summary.')
    expect(strippedText).toContain('Available `run_code` tool `bash`:')
    expect(strippedText).toContain('tools.bash: (args: {')
    expect(strippedText).toContain('tools["my-tool"]: (args: {')
    expect(strippedText).toContain('first ptc message')
  })

  it('deduplicates oversized current user request in cold replay history before stripping SDK docs or dropping earlier turns', async () => {
    const priorUser = {
      role: 'user',
      content: [{ type: 'text', text: 'earlier question kept intact' }],
      source: { kind: 'user' },
    } as unknown as RequestMessage
    const priorAssistant = makeAssistantMessage('earlier answer kept intact')
    const bigBody = 'DETAIL-BLOCK-'.repeat(400)
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const currentWithImage = {
      role: 'user',
      content: [
        { type: 'text', text: bigBody },
        {
          type: 'image',
          attachment: { attachmentId: 'att-dedup', mediaType: 'image/png', bytes: pngBytes.byteLength },
        },
      ],
      source: { kind: 'user' },
    } as unknown as RequestMessage

    const byteLen = (blocks: Awaited<ReturnType<typeof buildFullPrompt>>) =>
      blocks.reduce((sum, b) => sum + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0), 0)

    const full = await buildFullPrompt('SYS', [priorUser, priorAssistant, currentWithImage], [], {
      supported: true,
      readImage: async (ref) => ({ ref, data: pngBytes }),
      byteBudget: Number.POSITIVE_INFINITY,
    })
    const fullBytes = byteLen(full)

    // 设定预算小于双份字节数、但大于去重后字节数：仅靠当前请求去重即可达标，不丢更早历史且保留图片块
    const tightBudget = fullBytes - Math.floor(Buffer.byteLength(bigBody, 'utf8') / 2)
    let report:
      | {
          originalBytes: number
          finalBytes: number
          droppedMessages: number
          droppedNotices: number
          dedupedCurrentRequestSavedBytes?: number
        }
      | undefined
    const deduped = await buildFullPrompt('SYS', [priorUser, priorAssistant, currentWithImage], [], {
      supported: true,
      readImage: async (ref) => ({ ref, data: pngBytes }),
      byteBudget: tightBudget,
      onBudget: (r) => {
        report = r
      },
    })
    expect(byteLen(deduped)).toBeLessThanOrEqual(tightBudget)
    expect(report?.dedupedCurrentRequestSavedBytes).toBeGreaterThan(4000)
    expect(report?.droppedMessages).toBe(0)
    expect(report?.droppedNotices).toBe(0)
    expect(deduped.some((b) => b.type === 'image')).toBe(true)
    const texts = deduped.filter((b) => b.type === 'text').map((b) => b.text)
    expect(texts.join('\n')).toContain('earlier question kept intact')
    expect(texts.join('\n')).toContain('earlier answer kept intact')
    expect(texts.at(-1)).toContain(bigBody)
    // 历史部分不再重复整段大文本，且绝不原地修改调用方的原始消息对象
    expect(texts.slice(0, -1).join('\n')).not.toContain(bigBody)
    expect((currentWithImage.content[0] as { type: 'text'; text: string }).text).toBe(bigBody)
  })

  it('elides oversized trailing host notices as last resort while preserving turn drivers, checkpoints, and latest tool results', async () => {
    const userReq = {
      role: 'user',
      content: [{ type: 'text', text: 'do the task' }],
      source: { kind: 'user' },
    } as unknown as RequestMessage
    const a1 = makeAssistantMessage('step 1')
    const staleNotice = {
      role: 'user',
      content: [{ type: 'text', text: `STALE-NOTICE-${'S'.repeat(3000)}` }],
      source: { kind: 'runtime-context', form: 'notice' },
    } as unknown as RequestMessage
    const devNotice = {
      role: 'developer',
      content: [{ type: 'text', text: `DEV-SNAPSHOT-${'D'.repeat(2500)}` }],
    } as unknown as RequestMessage
    const relayMsg = {
      role: 'user',
      content: [{ type: 'text', text: `AGENT-RELAY-${'R'.repeat(600)}` }],
      source: { kind: 'agent-message' },
    } as unknown as RequestMessage
    const spineCard = {
      role: 'user',
      content: [{ type: 'text', text: `SPINE-CARD-${'C'.repeat(600)}` }],
      source: { kind: 'spine-checkpoint' },
    } as unknown as RequestMessage
    const a2 = makeAssistantMessage('step 2')
    const freshTool = {
      role: 'tool',
      toolCallId: 'tc-fresh',
      isError: false,
      content: [{ type: 'text', text: `FRESH-TOOL-${'T'.repeat(800)}` }],
    } as unknown as RequestMessage
    const freshNotice = {
      role: 'user',
      content: [{ type: 'text', text: `FRESH-NOTICE-${'F'.repeat(3500)}` }],
      source: { kind: 'runtime-context', form: 'notice' },
    } as unknown as RequestMessage

    const messages = [userReq, a1, staleNotice, devNotice, relayMsg, spineCard, a2, freshTool, freshNotice]
    // 1. 预算足以在仅省略 lastAssistant 之前的过期通知后达标：优先保留 lastAssistant 之后的新通知
    const byteLen = (blocks: Awaited<ReturnType<typeof buildFullPrompt>>) =>
      blocks.reduce((sum, b) => sum + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0), 0)
    const full = await buildFullPrompt('SYS', messages, [], {
      supported: false,
      byteBudget: Number.POSITIVE_INFINITY,
    })
    const midBudget = byteLen(full) - 4000
    let midReport: { droppedNotices: number; finalBytes: number } | undefined
    const midPrompt = await buildFullPrompt('SYS', messages, [], {
      supported: false,
      byteBudget: midBudget,
      onBudget: (r) => {
        midReport = r
      },
    })
    const midJoined = midPrompt
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    expect(byteLen(midPrompt)).toBeLessThanOrEqual(midBudget)
    expect(midReport?.droppedNotices).toBe(2)
    expect(midJoined).not.toContain('STALE-NOTICE-')
    expect(midJoined).not.toContain('DEV-SNAPSHOT-')
    expect(midJoined).toContain('FRESH-NOTICE-')
    expect(midJoined).toContain('AGENT-RELAY-')
    expect(midJoined).toContain('SPINE-CARD-')
    expect(midJoined).toContain('FRESH-TOOL-')

    // 2. 预算更紧时连带省略 lastAssistant 之后的超大宿主通知，但仍保护中继消息、spine 检查点与最新工具结果
    let tightReport: { droppedNotices: number; finalBytes: number } | undefined
    const tightPrompt = await buildFullPrompt('SYS', messages, [], {
      supported: false,
      byteBudget: 4500,
      onBudget: (r) => {
        tightReport = r
      },
    })
    const tightJoined = tightPrompt
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    expect(tightReport?.droppedNotices).toBe(3)
    expect(tightJoined).not.toContain('FRESH-NOTICE-')
    expect(tightJoined).toContain('пропущено служебное уведомление')
    expect(tightJoined).toContain('AGENT-RELAY-')
    expect(tightJoined).toContain('SPINE-CARD-')
    expect(tightJoined).toContain('FRESH-TOOL-')
    expect(tightJoined).toContain('do the task')
  })

  it('elides old assistant reasoning and tool-call arguments before failing the budget on long multi-step tool loops', async () => {
    const sys = {
      role: 'system',
      content: [{ type: 'text', text: `SYS-${'S'.repeat(12000)}` }],
    } as unknown as RequestMessage
    const req = {
      role: 'user',
      content: [{ type: 'text', text: 'continue the long tool loop' }],
      source: { kind: 'user' },
    } as unknown as RequestMessage
    const steps: RequestMessage[] = []
    for (let i = 0; i < 24; i += 1) {
      steps.push({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: `REASON-${i}-${'R'.repeat(900)}` },
          {
            type: 'tool-call',
            id: `call-${i}`,
            name: 'run_code',
            arguments: JSON.stringify({ code: `TOOL-CODE-${i}-${'C'.repeat(1400)}` }),
          },
        ],
      } as unknown as RequestMessage)
      steps.push({
        role: 'tool',
        toolCallId: `call-${i}`,
        isError: false,
        content: [{ type: 'text', text: `TOOL-RESULT-${i}-${'T'.repeat(200)}` }],
      } as unknown as RequestMessage)
    }
    const finalAssistant = {
      role: 'assistant',
      content: [{ type: 'text', text: 'FINAL VISIBLE ANSWER' }],
    } as unknown as RequestMessage
    const messages = [sys, req, ...steps, finalAssistant]
    let report:
      | {
          elidedToolResults: number
          elidedAssistantMessages: number
          droppedNotices: number
          finalBytes: number
        }
      | undefined
    const prompt = await buildFullPrompt(undefined, messages, [], {
      supported: false,
      byteBudget: 32_000,
      onBudget: (r) => {
        report = r
      },
    })
    const text = prompt
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    expect(report?.elidedAssistantMessages).toBeGreaterThan(0)
    expect(report?.finalBytes).toBeLessThanOrEqual(32_000)
    expect(text).toContain('continue the long tool loop')
    expect(text).toContain('FINAL VISIBLE ANSWER')
    expect(text).toContain('Пропущены аргументы прежнего вызова')
    expect(text).toContain('Пропущено прежнее рассуждение')
    expect(text).not.toContain('TOOL-CODE-0-')
    expect(text).not.toContain('REASON-0-')
  })

  it('protects ContextForm instructions/recall/developer tool deltas, preserves checkpoints & short tool args, and stages lastAssistant reasoning before tool args', async () => {
    const sys = { role: 'system', content: [{ type: 'text', text: 'SYS' }] } as unknown as RequestMessage
    const spineCheckpoint = {
      role: 'user',
      content: [{ type: 'text', text: 'SPINE-CHECKPOINT-ANCHOR' }],
      source: { kind: 'spine-checkpoint' },
    } as unknown as RequestMessage
    const oldUser = {
      role: 'user',
      content: [{ type: 'text', text: `OLD-TURN-${'x'.repeat(2000)}` }],
      source: { kind: 'user' },
    } as unknown as RequestMessage
    const oldAssistant = makeAssistantMessage(`OLD-ANSWER-${'y'.repeat(2000)}`)
    const req = {
      role: 'user',
      content: [{ type: 'text', text: 'current request' }],
      source: { kind: 'user' },
    } as unknown as RequestMessage
    const assistantWithShortArg = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: `LONG-REASONING-${'r'.repeat(4000)}` },
        { type: 'tool-call', id: 'call_short', name: 'read', arguments: '{"file_path":"a.ts"}' },
      ],
    } as unknown as RequestMessage
    const shortResult = {
      role: 'tool',
      toolCallId: 'call_short',
      content: [{ type: 'text', text: 'ok' }],
    } as unknown as RequestMessage
    const lastAssistantWithLongReasoning = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: `LAST-REASONING-${'z'.repeat(4500)}` },
        { type: 'tool-call', id: 'call_last', name: 'edit', arguments: '{"file_path":"keep-last-arg.ts","line":12}' },
      ],
    } as unknown as RequestMessage
    const lastToolResult = {
      role: 'tool',
      toolCallId: 'call_last',
      content: [{ type: 'text', text: 'edit error at line 12' }],
    } as unknown as RequestMessage
    const protectedInstructions = {
      role: 'user',
      content: [{ type: 'text', text: `PROTECTED-SKILL-INSTRUCTIONS-${'i'.repeat(1200)}` }],
      source: { kind: 'skill', form: 'instructions' },
    } as unknown as RequestMessage
    const protectedRecall = {
      role: 'user',
      content: [{ type: 'text', text: `PROTECTED-MEMORY-RECALL-${'m'.repeat(1200)}` }],
      source: { kind: 'world', form: 'recall' },
    } as unknown as RequestMessage
    const protectedDevToolDelta = {
      role: 'developer',
      content: [{ type: 'tool-addition', toolName: 'dynamic_tool_keep' }],
    } as unknown as RequestMessage
    const transientNotice = {
      role: 'user',
      content: [{ type: 'text', text: `TRANSIENT-NOTICE-${'n'.repeat(2500)}` }],
      source: { kind: 'runtime-context', form: 'notice', summary: 'env' },
    } as unknown as RequestMessage

    const messages = [
      sys,
      spineCheckpoint,
      oldUser,
      oldAssistant,
      req,
      assistantWithShortArg,
      shortResult,
      lastAssistantWithLongReasoning,
      lastToolResult,
      protectedInstructions,
      protectedRecall,
      protectedDevToolDelta,
      transientNotice,
    ]

    let report: { elidedAssistantMessages: number; droppedNotices: number; droppedMessages: number } | undefined
    const prompt = await buildFullPrompt(undefined, messages, [], {
      supported: false,
      byteBudget: 6_500,
      onBudget: (r) => {
        report = r
      },
    })
    const text = prompt
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')

    // 1. 压缩检查点永不被 Step 2 整条丢弃（即使更早普通消息被丢弃）
    expect(report?.droppedMessages).toBeGreaterThan(0)
    expect(text).toContain('SPINE-CHECKPOINT-ANCHOR')
    expect(text).not.toContain('OLD-TURN-')

    // 2. ContextForm=instructions / recall 与含 tool-addition 的 developer 消息受保护，仅省略瞬态 notice
    expect(report?.droppedNotices).toBe(1)
    expect(text).toContain('PROTECTED-SKILL-INSTRUCTIONS-')
    expect(text).toContain('PROTECTED-MEMORY-RECALL-')
    expect(text).toContain('dynamic_tool_keep')
    expect(text).not.toContain('TRANSIENT-NOTICE-')

    // 3. 单块门控不误抹 22B 短工具参数；lastAssistant 先压长 reasoning、保留其 tool-call.arguments
    expect(report?.elidedAssistantMessages).toBe(2)
    expect(text).toContain('a.ts')
    expect(text).toContain('keep-last-arg.ts')
    expect(text).not.toContain('LONG-REASONING-')
    expect(text).not.toContain('LAST-REASONING-')
  })
})

describe('permission handoff & diagnostics', () => {
  const tools: ToolSchema[] = [
    {
      name: 'bash',
      description: 'Run shell command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  ]

  it('matches direct, hashed-scope, and title fallback bridge tool names while rejecting mismatched sessions', () => {
    const direct = parsePermissionHandoff(makePermRequest(), {
      sessionId: 'sess-1',
      serverName: 'dsh-tools',
      tools,
    })
    expect(direct).toEqual({ name: 'bash', arguments: JSON.stringify({ command: 'ls', description: 'list files' }) })

    const hashed = parsePermissionHandoff(
      makePermRequest({
        toolCall: { toolCallId: 'tc-2', name: 'mcp_dsh-tools_a1b2c3d4_bash', rawInput: { command: 'pwd' } },
      }),
      { sessionId: 'sess-1', serverName: 'dsh-tools', tools },
    )
    expect(hashed).toEqual({ name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) })

    const titleFallback = parsePermissionHandoff(
      makePermRequest({
        toolCall: { toolCallId: 'tc-3', title: 'Run mcp_dsh-tools_deadbeef_bash', rawInput: { command: 'id' } },
      }),
      { sessionId: 'sess-1', serverName: 'dsh-tools', tools },
    )
    expect(titleFallback).toEqual({ name: 'bash', arguments: JSON.stringify({ command: 'id' }) })

    const wrongSession = parsePermissionHandoff(makePermRequest({ sessionId: 'sess-other' }), {
      sessionId: 'sess-1',
      serverName: 'dsh-tools',
      tools,
    })
    expect(wrongSession).toBeUndefined()
  })

  it('recognizes bridge MCP updates and produces fixed-vocabulary redacted diagnostics with autoReview metadata', () => {
    expect(isBridgeMcpToolCallUpdate({ name: 'mcp_dsh-tools_read' }, 'dsh-tools')).toBe(true)
    expect(isBridgeMcpToolCallUpdate({ title: 'Run mcp_dsh-tools_read' }, 'dsh-tools')).toBe(true)
    expect(isBridgeMcpToolCallUpdate({ name: 'read_file' }, 'dsh-tools')).toBe(false)

    const diag = describePermissionRequest(
      makePermRequest({
        toolCall: {
          toolCallId: 'tc-4',
          name: 'mcp_dsh-tools_bash',
          kind: 'execute',
          title: 'Run secret command',
          rawInput: { command: 'echo top-secret' },
          _meta: {
            antigravity: {
              autoReview: {
                decision: 'escalated',
                mode: 'auto',
                trigger: { type: 'shell', detail: 'destructive command' },
              },
            },
          },
        },
      }),
      { sessionId: 'sess-1', serverName: 'dsh-tools', toolNames: ['bash'] },
    )
    expect(diag).toEqual({
      sessionMatches: true,
      programmaticName: 'bridge-mcp',
      kind: 'execute',
      titlePresent: true,
      metaPresent: true,
      autoReview: {
        decision: 'escalated',
        mode: 'auto',
        trigger: { type: 'shell', detail: 'destructive command' },
      },
      inputShape: 'object',
      options: ['allow_once', 'reject_once'],
    })
    expect(JSON.stringify(diag)).not.toContain('top-secret')
    expect(extractAutoReviewMeta({ antigravity: { autoReview: {} } })).toBeUndefined()
  })
})

describe('media-path-guard (Issue #13 offloaded image whitelist)', () => {
  it('validates file:// URIs and rejects unsafe Windows/traversal/ADS path syntax', () => {
    expect(stripFileScheme('file:///tmp/brain/s1/.system_generated/steps/1/media_0.png')).toBe(
      '/tmp/brain/s1/.system_generated/steps/1/media_0.png',
    )
    expect(stripFileScheme('file://C:/Users/me/brain/s1/.system_generated/steps/1/media_0.png')).toBeUndefined()
    expect(stripFileScheme('file://evil.example/share/media_0.png')).toBeUndefined()
    expect(stripFileScheme('/tmp/bad\x00path.png')).toBeUndefined()

    expect(hasUnsafePathSyntax('/tmp/brain/../escape/media_0.png')).toBe(true)
    expect(hasUnsafePathSyntax('/tmp/media_0.png:stream')).toBe(true)
    expect(hasUnsafePathSyntax('\\\\?\\C:\\media_0.png')).toBe(true)
    expect(hasUnsafePathSyntax('/tmp/brain/s1/.system_generated/steps/1/media_0.png')).toBe(false)
  })

  it('allows valid offloaded media reads inside allowedBrainRoots and blocks symlink escapes', () => {
    const root = mkdtempSync(join(tmpdir(), 'agy-media-guard-'))
    const outside = mkdtempSync(join(tmpdir(), 'agy-media-out-'))
    tempDirs.push(root, outside)

    const brainRoot = join(root, 'brain')
    const steps = join(brainRoot, 'sess-1', '.system_generated', 'steps')
    const stepsDir = join(steps, '3')
    mkdirSync(stepsDir, { recursive: true })
    const validFile = join(stepsDir, 'media_0.png')
    writeFileSync(validFile, 'png')

    // У цели корректный хвост пути: основанием для отказа должен быть выход за разрешённый корень.
    const outsideStep = join(outside, 'brain', 'sess-1', '.system_generated', 'steps', '4')
    mkdirSync(outsideStep, { recursive: true })
    const outsideFile = join(outsideStep, 'media_1.png')
    writeFileSync(outsideFile, 'secret')
    const escapeLink = linkTestFile(outsideFile, join(steps, '4'))

    const okReq = makePermRequest({
      toolCall: {
        toolCallId: 'tc-img-ok',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: pathToFileURL(validFile).href },
      },
    })
    expect(
      matchOffloadedMediaRead(okReq, {
        sessionId: 'sess-1',
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBe(validFile)

    // Without delivered image -> denied
    expect(
      matchOffloadedMediaRead(okReq, {
        sessionId: 'sess-1',
        hasDeliveredImage: false,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBeUndefined()

    // Symlink escaping brainRoot -> denied
    const linkReq = makePermRequest({
      toolCall: {
        toolCallId: 'tc-img-link',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: escapeLink },
      },
    })
    expect(
      matchOffloadedMediaRead(linkReq, {
        sessionId: 'sess-1',
        hasDeliveredImage: true,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBeUndefined()
  })

  it('Issue #25: matchNativeImageGeneration enforces opt-in flag, safe ImageName, valid AspectRatio, and strict ImagePaths boundaries', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'agy-img-ws-'))
    const brainRoot = mkdtempSync(join(tmpdir(), 'agy-img-brain-'))
    const outside = mkdtempSync(join(tmpdir(), 'agy-img-out-'))
    tempDirs.push(workspace, brainRoot, outside)

    const wsRefImg = join(workspace, 'assets', 'ref.png')
    mkdirSync(join(workspace, 'assets'), { recursive: true })
    writeFileSync(wsRefImg, 'png')

    const wsTextFile = join(workspace, 'secret.txt')
    writeFileSync(wsTextFile, 'nope')

    const sessionBrainDir = join(brainRoot, 'sess-1')
    mkdirSync(sessionBrainDir, { recursive: true })
    const generatedImg = join(sessionBrainDir, 'hero_banner_12345.jpg')
    writeFileSync(generatedImg, 'jpg')

    const otherSessionDir = join(brainRoot, 'sess-other')
    mkdirSync(otherSessionDir, { recursive: true })
    const otherSessionImg = join(otherSessionDir, 'leak.png')
    writeFileSync(otherSessionImg, 'png')

    const outsideImg = join(outside, 'private.png')
    writeFileSync(outsideImg, 'png')
    const symlinkEscape = linkTestFile(outsideImg, join(workspace, 'assets', 'linked'))

    const genReq = (rawInput: Record<string, unknown>, overrides?: Partial<RequestPermissionRequest['toolCall']>) =>
      makePermRequest({
        toolCall: {
          toolCallId: 'tc-gen-1',
          name: 'generate_image',
          kind: 'other',
          rawInput,
          ...overrides,
        },
      })

    const enabledCtx = {
      sessionId: 'sess-1',
      enabled: true,
      cwd: workspace,
      allowedBrainRoots: [brainRoot],
    }

    // 1. 默认关闭时严格拒绝
    expect(
      matchNativeImageGeneration(genReq({ Prompt: 'a blue square', ImageName: 'blue_sq', AspectRatio: '1:1' }), {
        ...enabledCtx,
        enabled: false,
      }),
    ).toBeUndefined()

    // 2. 合法文生图 + 合法参考图（工作区内 & 当前会话 brain 目录内）均放行
    expect(
      matchNativeImageGeneration(
        genReq({
          Prompt: 'a blue square icon',
          ImageName: 'blue_sq',
          AspectRatio: '16:9',
          ImagePaths: [wsRefImg, pathToFileURL(generatedImg).href],
        }),
        enabledCtx,
      ),
    ).toEqual({ imageName: 'blue_sq', referenceCount: 2 })

    // 3. 安全防御矩阵：空 Prompt、路径穿越 ImageName、非法比例、越界参考图、符号链接逃逸、非图片文件、>3 张参考图、别名冲突均拒绝
    const badInputs: Record<string, unknown>[] = [
      { Prompt: '   ', ImageName: 'blue_sq' },
      { Prompt: 'ok', ImageName: '../escape' },
      { Prompt: 'ok', ImageName: 'dir/blue_sq' },
      { Prompt: 'ok', ImageName: 'blue_sq.' },
      { Prompt: 'ok', ImageName: 'blue_sq', AspectRatio: '21:9' },
      { Prompt: 'ok', ImageName: 'blue_sq', ImagePaths: [outsideImg] },
      { Prompt: 'ok', ImageName: 'blue_sq', ImagePaths: [otherSessionImg] },
      { Prompt: 'ok', ImageName: 'blue_sq', ImagePaths: [symlinkEscape] },
      { Prompt: 'ok', ImageName: 'blue_sq', ImagePaths: [wsTextFile] },
      { Prompt: 'ok', ImageName: 'blue_sq', ImagePaths: [wsRefImg, wsRefImg, wsRefImg, wsRefImg] },
      { Prompt: 'ok', prompt: 'dup', ImageName: 'blue_sq' },
      { Prompt: 'ok', ImageName: 'blue_sq', ImagePaths: [wsRefImg], image_paths: [outsideImg] },
      { Prompt: 'ok', ImageName: 'blue_sq', ImagePaths: ['ref.png'] },
      { Prompt: 'ok', ImageName: 'blue_sq', ImagePaths: ['./example/frames/keyframe.png'] },
    ]
    for (const rawInput of badInputs) {
      expect(matchNativeImageGeneration(genReq(rawInput), enabledCtx)).toBeUndefined()
    }

    // 3.5 Windows 盘符路径（含大小写差异与嵌套子目录，Issue #29 典型场景）放行，越界拒绝
    expect(
      matchNativeImageGeneration(
        genReq({
          Prompt: 'new angle',
          ImageName: 'keyframe_view',
          ImagePaths: ['C:\\Users\\alice\\Desktop\\workspace\\example\\frames\\keyframe.png'],
        }),
        {
          sessionId: 'sess-1',
          enabled: true,
          cwd: 'c:\\users\\alice\\desktop\\workspace',
          allowedBrainRoots: [],
        },
      ),
    ).toEqual({ imageName: 'keyframe_view', referenceCount: 1 })
    expect(
      matchNativeImageGeneration(
        genReq({
          Prompt: 'new angle',
          ImageName: 'keyframe_view',
          ImagePaths: ['C:\\Users\\alice\\Desktop\\workspace\\example\\frames\\keyframe.png'],
        }),
        {
          sessionId: 'sess-1',
          enabled: true,
          cwd: 'C:\\Users\\alice\\.dsh\\profiles\\desktop',
          allowedBrainRoots: [],
        },
      ),
    ).toBeUndefined()

    // 4. 本回合批准过 generate_image 后，read_file 允许只读当前会话 brain/<sessionId>/<safe>.jpg，仍拒绝跨会话/越界
    const readGeneratedReq = makePermRequest({
      toolCall: {
        toolCallId: 'tc-read-gen',
        name: 'read_file',
        kind: 'read',
        rawInput: { Path: generatedImg },
      },
    })
    expect(
      matchOffloadedMediaRead(readGeneratedReq, {
        sessionId: 'sess-1',
        hasDeliveredImage: false,
        hasGeneratedImage: false,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBeUndefined()
    expect(
      matchOffloadedMediaRead(readGeneratedReq, {
        sessionId: 'sess-1',
        hasDeliveredImage: false,
        hasGeneratedImage: true,
        allowedBrainRoots: [brainRoot],
      }),
    ).toBe(generatedImg)
    expect(
      matchOffloadedMediaRead(
        makePermRequest({
          toolCall: {
            toolCallId: 'tc-read-other-sess',
            name: 'read_file',
            kind: 'read',
            rawInput: { Path: otherSessionImg },
          },
        }),
        {
          sessionId: 'sess-1',
          hasDeliveredImage: false,
          hasGeneratedImage: true,
          allowedBrainRoots: [brainRoot],
        },
      ),
    ).toBeUndefined()

    // 5. <dsh-tool-policy> 随开关动态增减 Nano Banana 策略说明
    expect(buildToolPolicyText({ enableNativeImageGeneration: false })).not.toContain(NATIVE_IMAGE_GEN_POLICY_LINE)
    expect(buildToolPolicyText({ enableNativeImageGeneration: true })).toContain(NATIVE_IMAGE_GEN_POLICY_LINE)
    const promptOn = await buildFullPrompt(
      'SYS',
      [{ role: 'user', content: [{ type: 'text', text: 'draw a cat' }] } as RequestMessage],
      [],
      { supported: false, enableNativeImageGeneration: true },
    )
    const headerTexts = promptOn.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(headerTexts).toContain('generate_image')
  })
})
