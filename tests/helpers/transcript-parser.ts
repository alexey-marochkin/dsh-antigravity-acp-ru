/**
 * 测试专用逆解析辅助：验证 `buildFullPrompt` / `buildDeltaPrompt` 产出的信封结构。
 */
import type { ContentBlock, TextContent } from '@agentclientprotocol/sdk'
import { CURRENT_REQUEST_OPEN, HISTORY_OPEN } from '../../src/session/transcript.js'

const MESSAGE_OPEN_PREFIX = '<dsh-message role="'
const MESSAGE_OPEN_SUFFIX = '">'
const MESSAGE_CLOSE = '</dsh-message>'
const SYSTEM_OPEN = '<dsh-system>'
const SYSTEM_CLOSE = '</dsh-system>'

export interface TranscriptEntry {
  role: string
  content: unknown[]
  toolCallId?: string
  isError?: boolean
}

export function parsePromptTranscript(blocks: readonly ContentBlock[]): {
  system?: string
  entries: TranscriptEntry[]
} {
  const texts = blocks
    .filter((block): block is TextContent & { type: 'text' } => block.type === 'text')
    .map((block) => block.text)
  let system: string | undefined
  const entries: TranscriptEntry[] = []
  for (const text of texts) {
    if (text.startsWith(SYSTEM_OPEN) && text.endsWith(SYSTEM_CLOSE)) {
      system = text.slice(SYSTEM_OPEN.length, text.length - SYSTEM_CLOSE.length)
      continue
    }
    if (text.startsWith(HISTORY_OPEN) || text.startsWith(CURRENT_REQUEST_OPEN)) continue
    let cursor = 0
    for (;;) {
      const open = text.indexOf(MESSAGE_OPEN_PREFIX, cursor)
      if (open < 0) break
      const roleStart = open + MESSAGE_OPEN_PREFIX.length
      const roleEnd = text.indexOf(MESSAGE_OPEN_SUFFIX, roleStart)
      if (roleEnd < 0) break
      const bodyStart = roleEnd + MESSAGE_OPEN_SUFFIX.length
      const bodyEnd = text.indexOf(MESSAGE_CLOSE, bodyStart)
      if (bodyEnd < 0) break
      const role = text.slice(roleStart, roleEnd)
      const body = text.slice(bodyStart, bodyEnd)
      if (role === 'system' && body.startsWith('\n') && body.endsWith('\n')) {
        entries.push({ role, content: [{ type: 'text', text: body.slice(1, -1) }] })
      } else {
        try {
          const content = JSON.parse(body) as unknown
          if (Array.isArray(content)) {
            entries.push({ role, content })
          } else if (role === 'tool' && content !== null && typeof content === 'object') {
            const payload = content as Record<string, unknown>
            if (
              Array.isArray(payload.content) &&
              typeof payload.toolCallId === 'string' &&
              typeof payload.isError === 'boolean'
            ) {
              entries.push({ role, content: payload.content, toolCallId: payload.toolCallId, isError: payload.isError })
            }
          }
        } catch {
          /* 非本模块信封跳过 */
        }
      }
      cursor = bodyEnd + MESSAGE_CLOSE.length
    }
  }
  return system === undefined ? { entries } : { system, entries }
}
