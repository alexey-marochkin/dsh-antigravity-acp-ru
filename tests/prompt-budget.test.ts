import type { CompactionId } from '@deepseek-ai/dsh-compaction/types'
import {
  createMessage,
  createSystemMessage,
  createToolResultMessage,
  type RequestMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { expect, it } from 'vitest'
import {
  assertPromptBudget,
  buildCompactionDeltaPrompt,
  buildDeltaPrompt,
  buildFullPrompt,
  FULL_PROMPT_BYTE_BUDGET,
} from '../src/session/transcript.js'

const text = (text: string) => ({ type: 'text' as const, text })
const user = (body: string): RequestMessage => ({ role: 'user', content: [text(body)] })
const options = { supported: false }
const quote = `\n\n<recent-messages>\n${'记录🙂'.repeat(18000)}\n</recent-messages>`
const current = user('唯一的新任务')
function checkpoint(before: boolean, recent = quote): RequestMessage {
  return createMessage({
    role: 'user',
    source: { kind: 'compact-checkpoint', compactionId: 'test' as CompactionId },
    content: [
      text(`checkpoint${before ? recent : ''}\n\n<compacted-summary>`),
      text('第一段摘要'),
      text('第二段 <recent-messages>字面量</recent-messages>'),
      text(`</compacted-summary>${before ? '' : recent}`),
    ],
  })
}
const join = (blocks: Awaited<ReturnType<typeof buildFullPrompt>>) =>
  blocks.map((b) => (b.type === 'text' ? b.text : '')).join('')

it.each([true, false])('omits only native checkpoint quotes before dropping history (before=%s)', async (before) => {
  const cp = checkpoint(before)
  const original = structuredClone(cp)
  let bytes = 0
  const blocks = await buildFullPrompt(undefined, [cp, user('正常历史'), current], [], {
    ...options,
    onBudget: (r) => {
      bytes = r.finalBytes
      expect(r.omittedCheckpointQuotes).toBe(1)
      expect(r.droppedMessages).toBe(0)
    },
  })
  const body = join(blocks)
  expect(bytes).toBe(Buffer.byteLength(body))
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  for (const part of [
    '第一段摘要',
    '第二段 <recent-messages>字面量</recent-messages>',
    '正常历史',
    '唯一的新任务',
    'цитаты недавних сообщений пропущены',
  ])
    expect(body).toContain(part)
  expect(body).not.toContain('记录🙂')
  expect(cp).toEqual(original)
})

it('keeps system tool descriptions intact when omitting checkpoint quotes already fits budget', async () => {
  const catalog = [
    '### On-demand tools from MCP server docs',
    '',
    'These tools are not in your tool list. Before calling one, load it with docs_load.',
    '',
    `- docs/read: ${'重要工具说明'.repeat(20)}`,
  ].join('\n')
  let compactedMode: string | undefined = 'unset'
  const blocks = await buildFullPrompt(undefined, [createSystemMessage(catalog), checkpoint(false), current], [], {
    ...options,
    onBudget: (r) => {
      compactedMode = r.compactedSystemMode
      expect(r.omittedCheckpointQuotes).toBe(1)
    },
  })
  expect(compactedMode).toBeUndefined()
  const body = join(blocks)
  expect(body).toContain('重要工具说明')
  expect(body).not.toContain('记录🙂')
  expect(() => assertPromptBudget(blocks)).not.toThrow()
})

it('leaves short quotes and untrusted literal markup intact', async () => {
  const short = checkpoint(false, '\n\n<recent-messages>\n短\n</recent-messages>')
  const normal = await buildFullPrompt(undefined, [short, current], [], options)
  expect(normal).toEqual(await buildFullPrompt(undefined, [short, current], [], { ...options, byteBudget: Infinity }))
  const cp = checkpoint(false)
  const literal: RequestMessage = { role: 'user', content: cp.content }
  const blocks = await buildFullPrompt(undefined, [literal], [], options)
  expect(join(blocks)).toContain('记录🙂')
  expect(() => assertPromptBudget(blocks)).toThrow(/не отправлен/)
})

it('strips only MCP catalog descriptions, preserving loader, names and adjacent policy', async () => {
  const header =
    '### On-demand tools from MCP server docs\n\nThese tools are not in your tool list. Before calling one, load it with docs_load.\n\n'
  const catalog =
    header +
    `- docs/special@v1: ${'特'.repeat(80)}\n` +
    Array.from({ length: 900 }, (_, i) => `- docs_${i}: ${'中'.repeat(80)}`).join('\n') +
    '\n\n- policy: keep me'
  const system = createSystemMessage(catalog)
  const blocks = await buildFullPrompt(undefined, [system, current], [], options)
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  const body = join(blocks)
  for (const part of ['docs_load', '- docs/special@v1', '- docs_0', '- docs_899', '- policy: keep me', '唯一的新任务'])
    expect(body).toContain(part)
  expect(body).not.toContain('中中')
  expect(body).not.toContain('特特')
})

it('checks the exact UTF-8 boundary across blocks', () => {
  const blocks = [text('🙂'), text('a'.repeat(FULL_PROMPT_BYTE_BUDGET - 4))]
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  expect(() => assertPromptBudget([...blocks, text('a')])).toThrow(/140001/)
})

it('refuses irreducible full, incremental and fork prompts without slicing user data', async () => {
  const huge = user(`${'大'.repeat(60000)}不可丢失`)
  for (const blocks of [
    await buildFullPrompt(undefined, [huge], [], options),
    await buildDeltaPrompt([huge], options),
    await buildCompactionDeltaPrompt([current], {
      ...options,
      truncatedPrefix: false,
      extraUndeliveredMessages: [huge],
    }),
  ]) {
    expect(join(blocks)).toContain('不可丢失')
    expect(() => assertPromptBudget(blocks)).toThrow(/не отправлен/)
  }
})

it('folds superseded system-prompt sections on step-2 dynamic discovery without losing latest catalogs or tool results (Issue #56)', async () => {
  const skills = `## Skills\n${'技能目录说明条目\n'.repeat(1000)}` // ~25 KB
  const opsV1 = `## OPS v1\n${'旧版运维目录说明\n'.repeat(1000)}` // ~25 KB
  const sdkV1 = `Available \`run_code\` tool \`old_tool\`:\n\n${'旧版SDK描述'.repeat(3000)}\n\`\`\`ts\ntools.old_tool: (args: {}) => Promise<void>\n\`\`\`` // ~45 KB
  const opsV2 = `## OPS v2\n${'新版运维目录说明\n'.repeat(1000)}` // ~25 KB
  const sdkV2 = `Available \`run_code\` tool \`new_tool\`:\n\n${'新版SDK描述'.repeat(2000)}\n\`\`\`ts\ntools.new_tool: (args: { target: string }) => Promise<string>\n\`\`\`` // ~30 KB

  const sys0 = createMessage({
    role: 'system',
    content: [text(skills), text(opsV1), text(sdkV1)],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'skills:catalog', order: 10, state: 'active', contentIndex: 0 },
        { name: 'ops:catalog', order: 20, state: 'active', contentIndex: 1 },
        { name: 'tools:sdk', order: 30, state: 'active', contentIndex: 2 },
      ],
    },
  })
  const sys1 = createMessage({
    role: 'system',
    content: [
      text('The following replaces the earlier instructions from ops:catalog.'),
      text(opsV2),
      text('The following replaces the earlier instructions from tools:sdk.'),
      text(sdkV2),
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'ops:catalog', order: 20, state: 'active', noticeIndex: [0], contentIndex: 1 },
        { name: 'tools:sdk', order: 30, state: 'active', noticeIndex: [2], contentIndex: 3 },
      ],
    },
  })
  const toolRes = createToolResultMessage({
    callId: ToolCallId('call_1'),
    isError: false,
    content: [text(`Loaded 2 skills and discovered 4 tools.\n${'tool_result_line\n'.repeat(900)}`)],
  })
  const originalSys0 = structuredClone(sys0)
  let report: { foldedSystemSections?: number; compactedSystemMode?: string } | undefined
  const blocks = await buildFullPrompt(
    undefined,
    [sys0, current, toolRes, sys1],
    [{ name: 'run_code', description: 'Run TS', parameters: { type: 'object' } }],
    {
      ...options,
      onBudget: (r) => {
        report = r
      },
    },
  )
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  expect(report?.foldedSystemSections).toBe(2)
  expect(report?.compactedSystemMode).toBeUndefined()
  const body = join(blocks)
  expect(body).not.toContain('旧版运维目录说明')
  expect(body).not.toContain('旧版SDK描述')
  for (const keep of [
    '技能目录说明条目',
    '新版运维目录说明',
    '新版SDK描述',
    'Loaded 2 skills',
    '唯一的新任务',
    'run_code',
  ]) {
    expect(body).toContain(keep)
  }
  expect(sys0).toEqual(originalSys0)
})

it('handles system-prompt reset and retired sections while preserving non-system-prompt system messages', async () => {
  const customSys = { role: 'system', content: [text('手写外部系统约束不可删除')] } as unknown as RequestMessage
  const sys0 = createMessage({
    role: 'system',
    content: [text('A'.repeat(80_000)), text('B'.repeat(80_000))],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'sec:a', order: 1, state: 'active', contentIndex: 0 },
        { name: 'sec:b', order: 2, state: 'active', contentIndex: 1 },
      ],
    },
  })
  const sysRetire = createMessage({
    role: 'system',
    content: [text('Retired sec:a')],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'sec:a', state: 'retired', noticeIndex: [0] }],
    },
  })
  const sysReset = createMessage({
    role: 'system',
    content: [text('Fresh system prompt after reset')],
    source: {
      kind: 'system-prompt',
      reset: true,
      sections: [{ name: 'sec:fresh', order: 1, state: 'active', contentIndex: 0 }],
    },
  })
  const blocks = await buildFullPrompt(undefined, [customSys, sys0, sysRetire, sysReset, current], [], options)
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  const body = join(blocks)
  expect(body).toContain('手写外部系统约束不可删除')
  expect(body).toContain('Fresh system prompt after reset')
  expect(body).not.toContain('AAAA')
  expect(body).not.toContain('BBBB')
  expect(body).not.toContain('Retired sec:a')
})

it('folds superseded system replacements in buildDeltaPrompt without dropping tool results', async () => {
  const sdkOld = createMessage({
    role: 'system',
    content: [text(`OLD_SDK:${'旧'.repeat(35_000)}`)],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'tools:sdk', order: 1, state: 'active', contentIndex: 0 }],
    },
  })
  const sdkNew = createMessage({
    role: 'system',
    content: [text('replace'), text(`NEW_SDK:${'新'.repeat(20_000)}`)],
    source: {
      kind: 'system-prompt',
      sections: [{ name: 'tools:sdk', order: 1, state: 'active', noticeIndex: [0], contentIndex: 1 }],
    },
  })
  const toolRes = createToolResultMessage({
    callId: ToolCallId('call_delta'),
    isError: false,
    content: [text('CRITICAL_TOOL_RESULT_KEEP')],
  })
  let foldedCount = 0
  const blocks = await buildDeltaPrompt([sdkOld, toolRes, sdkNew], {
    ...options,
    onBudget: (r) => {
      foldedCount = r.foldedSystemSections ?? 0
    },
  })
  expect(foldedCount).toBe(1)
  expect(() => assertPromptBudget(blocks)).not.toThrow()
  const body = join(blocks)
  expect(body).not.toContain('OLD_SDK:')
  expect(body).toContain('NEW_SDK:')
  expect(body).toContain('CRITICAL_TOOL_RESULT_KEEP')
})

it('emits sanitized oversize diagnostics with path and byte breakdown without leaking body text', async () => {
  const secret = 'TOP_SECRET_USER_PAYLOAD_DO_NOT_LOG'
  const huge = user(`${secret}${'x'.repeat(150_000)}`)
  const blocks = await buildDeltaPrompt([huge], options)
  let diagnostic = ''
  expect(() =>
    assertPromptBudget(blocks, {
      path: 'delta',
      messages: [huge],
      onOversize: (summary) => {
        diagnostic = summary
      },
    }),
  ).toThrow(/path=delta/)
  expect(diagnostic).toContain('path=delta')
  expect(diagnostic).toContain('budget=140000B')
  expect(diagnostic).toContain('roles={user:')
  expect(diagnostic).not.toContain(secret)
})
