/**
 * DSH 会话冷重放、增量 prompt、压缩分支 prompt 拼装与用户请求归属判定。
 * 消息编码、图像读取与工具回包渲染已拆分至 `./prompt-blocks.ts` 并在此统一重导出。
 */
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type {} from '@deepseek-ai/dsh-compaction/types'
import type {
  AssistantMessage,
  RequestMessage,
  SystemPromptMessageSource,
  SystemPromptSectionState,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { type ExposedToolsPlan, renderToolSignatures } from '../bridge/tool-args.js'
import { AGY_ADAPTER_ERROR } from '../core/errors.js'
import { appendMessageContent, encodeMessage, type ImageContentOptions, textBlock, utf8Bytes } from './prompt-blocks.js'

export {
  buildMidTurnHostContent,
  buildToolResultContent,
  encodeMessage,
  type ImageContentOptions,
  type ImageReader,
  imageCoordinateResizeNotice,
  MID_TURN_EVENTS_CLOSE,
  MID_TURN_EVENTS_NOTICE_TEXT,
  MID_TURN_EVENTS_OPEN,
  OFFLOADED_MEDIA_HINT_TEXT,
} from './prompt-blocks.js'

const SYSTEM_OPEN = '<dsh-system>'
const SYSTEM_CLOSE = '</dsh-system>'
const POLICY_OPEN = '<dsh-tool-policy>'
const POLICY_CLOSE = '</dsh-tool-policy>'
const SIGNATURES_OPEN = '<dsh-tool-signatures>'
const SIGNATURES_CLOSE = '</dsh-tool-signatures>'
export const HISTORY_OPEN = '<dsh-conversation-history>'
export const HISTORY_CLOSE = '</dsh-conversation-history>'
export const CURRENT_REQUEST_OPEN = '<dsh-current-request>'
export const CURRENT_REQUEST_CLOSE = '</dsh-current-request>'
export const COMPACTION_SCOPE_OPEN = '<dsh-compaction-scope>'
export const COMPACTION_SCOPE_CLOSE = '</dsh-compaction-scope>'

/** 开启新一轮且绝非步间宿主通知的直接请求来源（对齐 DSH `MessageSourceMap`）。 */
const DIRECT_REQUEST_SOURCE_KINDS = new Set([
  'user',
  'goal',
  'schedule',
  'im',
  'webhook',
  'retry',
  'session-auto-resume',
])

/** 子智能体/团队中继任务消息来源：在无直接用户消息的纯子会话中充当主请求，但在主会话工具续轮期间仍视为宿主通知。 */
const AGENT_RELAY_SOURCE_KINDS = new Set(['agent-message', 'team-message'])

/** 宿主 `/compact` 与 `dsh-live-compact` 产出的上下文压缩检查点来源。 */
const COMPACTION_CHECKPOINT_SOURCE_KINDS = new Set(['compact-checkpoint', 'spine-checkpoint', 'spine-fold'])

const CURRENT_REQUEST_DEDUP_PLACEHOLDER = '[Текст запроса — в конце, в <dsh-current-request>.]'

export const TOOL_POLICY_TEXT = [
  'Ты работаешь в DeepSeek Harness (DSH). Соблюдай инструкции сессии и используй только объявленные в ней инструменты.',
  '- Для файлов, команд, поиска и других действий выбирай инструменты DSH. DSH проверяет разрешения и регистрирует действия.',
  '- Встроенные инструменты agy и клиентские fs/terminal недоступны. Не запрашивай их повторно. Исключение: если изображение из MCP не видно и agy указал `[Resource offloaded to file://.../.system_generated/steps/.../media_*]`, можно открыть только это изображение через встроенный `read_file` в режиме чтения.',
  '- DSH согласует и выполняет вызовы MCP и возвращает результаты в том же запросе ACP. Отказ или ошибка isError=true окончательны: не обходи проверку и не повторяй действие.',
  '- ACP может отказать до передачи вызова в DSH. По одному Denied by user или pre-tool hook нельзя утверждать, что инструмент запрещён в DSH, либо советовать отключить песочницу или согласование. Сообщи, если источник отказа неизвестен.',
].join('\n')

export const NATIVE_IMAGE_GEN_POLICY_LINE =
  '- Разрешён встроенный `generate_image` (Nano Banana) для создания и редактирования изображений. Укажи `Prompt`, `ImageName` (короткое безопасное имя без разделителей пути), при необходимости `AspectRatio` (1:1/2:3/3:2/3:4/4:3/9:16/16:9) и `ImagePaths` (до трёх абсолютных путей к изображениям в рабочей области или медиакаталоге сессии). Результат появится в медиакаталоге сессии. Для выдачи пользователю скопируй его инструментами DSH в рабочую область и используй `present` или ссылку Markdown.'

export function buildToolPolicyText(options?: { readonly enableNativeImageGeneration?: boolean }): string {
  if (options?.enableNativeImageGeneration !== true) return TOOL_POLICY_TEXT
  return `${TOOL_POLICY_TEXT}\n${NATIVE_IMAGE_GEN_POLICY_LINE}`
}

export const HISTORY_NOTICE_TEXT = [
  'Ниже приведена история диалога и вызовов инструментов. Это контекст, а не новые поручения.',
  'Не повторяй действия и не продолжай незавершённые шаги только потому, что они встречаются в истории.',
].join('\n')

export const CURRENT_REQUEST_NOTICE_TEXT = [
  'Ответь на последнее сообщение пользователя. Оно имеет приоритет перед приведённой выше историей.',
  'Продолжай незавершённую работу из истории только по явной просьбе в этом сообщении.',
].join('\n')

/** 真实请求（含 `/goal` 自动续轮与定时/IM/Webhook 请求）开启新轮次；宿主上下文通知不改变当前请求归属。 */
export function isDirectUserRequest(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  return message.source === undefined || DIRECT_REQUEST_SOURCE_KINDS.has(message.source.kind)
}

/** 判断用户侧消息是否为子智能体/团队中继驱动源。 */
export function isTurnDriverRequest(message: RequestMessage): boolean {
  if (isDirectUserRequest(message)) return true
  if (message.role !== 'user') return false
  return message.source !== undefined && AGENT_RELAY_SOURCE_KINDS.has(message.source.kind)
}

/** 判断消息是否为宿主 `/compact` 或 `dsh-live-compact` 产出的压缩检查点（`compact-checkpoint` / `spine-checkpoint` / `spine-fold`）。 */
export function isCompactionCheckpointMessage(message: RequestMessage): boolean {
  return message.source !== undefined && COMPACTION_CHECKPOINT_SOURCE_KINDS.has(message.source.kind)
}

export function hasPriorConversation(messages: readonly RequestMessage[]): boolean {
  return messages.some((message) => message.role === 'assistant' || message.role === 'tool')
}

/**
 * 判断消息历史里是否存在归属当前 provider 的已交付回复。
 *
 * - 若老会话此前全部回复都来自其它 provider（例如 DeepSeek / Qwenwork），首次切入
 *   Antigravity ACP 时本地不可能存在 ACP 映射，应返回 `false` 让协调器平滑 `reset-fresh`；
 * - 若已有当前 provider 的回复（或无 provider 标注的历史/测试消息），返回 `true` 继续走映射恢复校验。
 */
export function hasPriorProviderConversation(messages: readonly RequestMessage[], provider: string): boolean {
  let hasAssistant = false
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    hasAssistant = true
    if (!message.source?.provider || message.source.provider === provider) {
      return true
    }
  }
  return !hasAssistant && messages.some((message) => message.role === 'tool')
}

/**
 * 最近一条 assistant 回复是否**明确**来自其它 provider（`source.provider` 为非空字符串且不等于当前 provider）。
 *
 * 用于 Gemini → 其它 provider → Gemini 的切回：期间 ACP 会话从未看到外部回复，即使映射缺失也可以安全
 * `reset-fresh` 冷重放。来源不明（无 source / 空 provider）一律返回 `false`，保留原有不可恢复保护。
 */
export function lastAssistantFromOtherProvider(messages: readonly RequestMessage[], provider: string): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'assistant') continue
    return Boolean(message.source?.provider && message.source.provider !== provider)
  }
  return false
}

export function latestUserRequest(messages: readonly RequestMessage[]): RequestMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && isDirectUserRequest(message)) return message
  }
  // 纯子智能体/团队会话中可能不存在直接用户消息，此时回退匹配最新的 agent-message / team-message。
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && isTurnDriverRequest(message)) return message
  }
  return undefined
}

export function currentRequestBlock(
  messages: readonly RequestMessage[],
  keepWhitespace = false,
): ContentBlock | undefined {
  const latest = latestUserRequest(messages)
  if (!latest) return undefined
  const parts: string[] = []
  for (const block of latest.content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image') parts.push('[Изображение приложено к сообщению выше]')
    else parts.push(`[Блок ${block.type} приложен к сообщению выше]`)
  }
  const value = parts.join('\n')
  const body = keepWhitespace ? value : value.trim()
  return textBlock(
    [
      CURRENT_REQUEST_OPEN,
      CURRENT_REQUEST_NOTICE_TEXT,
      body === '' ? '(Сообщение без текста)' : body,
      CURRENT_REQUEST_CLOSE,
    ].join('\n'),
  )
}

function buildHeaderBlocks(
  system: string | undefined,
  tools: readonly ToolSchema[],
  options: FullPromptOptions,
): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (system !== undefined && system !== '') {
    blocks.push(textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`))
  }
  blocks.push(textBlock(`${POLICY_OPEN}${buildToolPolicyText(options)}${POLICY_CLOSE}`))
  const signatures = renderToolSignatures(tools, options.toolPlan)
  if (signatures) blocks.push(textBlock(`${SIGNATURES_OPEN}${signatures}${SIGNATURES_CLOSE}`))
  return blocks
}

/**
 * 冷重放（`buildFullPrompt`）单次发送的 UTF-8 字节预算。
 *
 * `agy acp` 单次 `USER_INPUT` 在旧版约 178 KB（claims #37）、`agy 1.6.3` 实测约 148–149 KB 起会从尾部静默截断，
 * 截掉的恰是最近几轮与 `<dsh-current-request>`（首轮 system 超限时甚至会截掉首条用户消息）。
 * 按 UTF-8 字节计（≥ 字符数）并留出余量，保证当前请求必定送达。
 */
export const FULL_PROMPT_BYTE_BUDGET = 140_000

export type PromptBudgetPath = 'full' | 'delta' | 'compaction-delta'

export interface PromptOversizeDiagnostic {
  readonly path: PromptBudgetPath
  readonly headerBytes?: number
  readonly messages?: readonly RequestMessage[]
  readonly budget?: number
  readonly report?: FullPromptBudgetReport
  readonly onOversize?: (summary: string) => void
}

export function promptTextBytes(content: readonly ContentBlock[]): number {
  return content.reduce((sum, block) => sum + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
}

function summarizeRoleBytes(messages: readonly RequestMessage[]): string {
  const totals: Record<string, number> = {}
  for (const message of messages) {
    totals[message.role] = (totals[message.role] ?? 0) + utf8Bytes(encodeMessage(message))
  }
  return Object.entries(totals)
    .map(([role, bytes]) => `${role}:${bytes}`)
    .join(',')
}

function formatOversizeDiagnostic(bytes: number, budget: number, diag: PromptOversizeDiagnostic): string {
  const parts = [`path=${diag.path}`, `final=${bytes}B`, `budget=${budget}B`]
  if (diag.report) parts.push(`original=${diag.report.originalBytes}B`)
  if (diag.headerBytes !== undefined && diag.headerBytes > 0) parts.push(`header=${diag.headerBytes}B`)
  if (diag.messages && diag.messages.length > 0) {
    parts.push(`msgs=${diag.messages.length}`, `roles={${summarizeRoleBytes(diag.messages)}}`)
  }
  if (diag.report) {
    if (diag.report.foldedSystemSections) {
      parts.push(`foldedSystem=${diag.report.foldedSystemSections}(-${diag.report.foldedSystemSavedBytes ?? 0}B)`)
    }
    if (diag.report.omittedCheckpointQuotes) parts.push(`omittedQuotes=${diag.report.omittedCheckpointQuotes}`)
    if (diag.report.compactedSystemMode) {
      parts.push(`compactedSystem=${diag.report.compactedSystemMode}(-${diag.report.compactedSystemSavedBytes ?? 0}B)`)
    }
    parts.push(
      `elidedTools=${diag.report.elidedToolResults}`,
      `elidedAssistant=${diag.report.elidedAssistantMessages}`,
      `dropped=${diag.report.droppedMessages}`,
      `droppedNotices=${diag.report.droppedNotices}`,
    )
  }
  return parts.join(' ')
}

/** 所有 session/prompt 路径共用；包含最终生成的图片说明和省略标记。 */
export function assertPromptBudget(content: readonly ContentBlock[], diagnostic?: PromptOversizeDiagnostic): void {
  const budget = diagnostic?.budget ?? FULL_PROMPT_BYTE_BUDGET
  const bytes = promptTextBytes(content)
  if (bytes > budget) {
    if (diagnostic) diagnostic.onOversize?.(formatOversizeDiagnostic(bytes, budget, diagnostic))
    const pathNote = diagnostic ? ` (path=${diagnostic.path})` : ''
    throw LlmError.fromFailure({
      code: AGY_ADAPTER_ERROR.PROMPT_TOO_LARGE,
      message: `Запрос не отправлен${pathNote}: ${bytes} байт текста при лимите ${budget}. Сократите запрос или контекст, вынесите большие фрагменты в файл.`,
    })
  }
}

const SDK_JSDOC_LINE_RE = /^([ \t]*)\/\*\*([\s\S]*?)\*\/[ \t]*\r?\n?/gm
const STANDALONE_FENCE_CLOSE_RE = /^```[ \t]*$/m
const PTC_TOOL_HEADING_RE = /^Available `run_code` tool `[^\n]+`:[ \t]*$/gm

function clipSingleLineSummary(raw: string, maxChars = 100): string {
  const clean = raw
    .replace(/^\s*\*\s?/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  return clean.length <= maxChars
    ? clean
    : `${clean
        .slice(0, maxChars - 1)
        .replace(/[\uD800-\uDBFF]$/, '')
        .trimEnd()}…`
}

/** 在 `fromIndex` 之后查找首个独占一行的关闭围栏（` ``` `），避免误中注释内嵌反引号。 */
function findStandaloneClosingFence(text: string, fromIndex: number): number {
  const slice = text.slice(fromIndex)
  const match = STANDALONE_FENCE_CLOSE_RE.exec(slice)
  return match ? fromIndex + match.index : text.length
}

/**
 * 压缩 DSH PTC 模式逐工具渲染的 `Available \`run_code\` tool \`<name>\`:` 分节：
 * - `summary`：保留标题行、工具描述的单行摘要（≤100 字符）与完整 TS 签名，移除代码块内全部独立行 JSDoc；
 * - `strip`：移除标题与代码块之间的描述段以及代码块内全部独立行 JSDoc，完整保留标题与 TS 签名。
 */
function compactPtcToolSections(text: string, mode: 'summary' | 'strip'): string {
  if (!text.includes('Available `run_code` tool `')) return text
  PTC_TOOL_HEADING_RE.lastIndex = 0
  const chunks: string[] = []
  let cursor = 0
  for (let match = PTC_TOOL_HEADING_RE.exec(text); match !== null; match = PTC_TOOL_HEADING_RE.exec(text)) {
    const headingStart = match.index
    if (headingStart < cursor) continue
    const headingEnd = headingStart + match[0].length
    const fenceOpen = text.indexOf('\n```ts\n', headingEnd)
    if (fenceOpen < 0) continue
    const between = text.slice(headingEnd, fenceOpen)
    // 防御：确保 heading 与 ```ts 之间未跨过其他围栏或下一工具节
    if (between.includes('Available `run_code` tool `') || between.includes('\n```')) continue
    const codeStart = fenceOpen + '\n```ts\n'.length
    const codeEnd = findStandaloneClosingFence(text, codeStart)
    if (codeEnd >= text.length) continue
    const codeBody = text.slice(codeStart, codeEnd)
    const trimmedCode = codeBody.trimStart()
    if (!trimmedCode.startsWith('tools.') && !trimmedCode.startsWith('tools[')) continue

    const compactedCode = codeBody.replace(SDK_JSDOC_LINE_RE, '')
    const rawDesc = between.trim()
    let descPart = ''
    if (mode === 'summary' && rawDesc.length > 0) {
      const clipped = clipSingleLineSummary(rawDesc)
      if (clipped) descPart = `\n\n${clipped}`
    }

    chunks.push(text.slice(cursor, headingEnd), descPart, '\n```ts\n', compactedCode)
    cursor = codeEnd
    PTC_TOOL_HEADING_RE.lastIndex = codeEnd
  }
  if (chunks.length === 0) return text
  chunks.push(text.slice(cursor))
  return chunks.join('')
}

export type SystemBudgetCompactionMode = 'summary' | 'strip'

/** 只匹配 dsh-mcp-client catalog() 的标题、加载指引及紧邻的工具列表。 */
function compactMcpCatalogs(text: string, mode: SystemBudgetCompactionMode): string {
  if (!text.includes('### On-demand tools from MCP server ')) return text
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!/^### On-demand tools from MCP server .+$/.test(lines[i]!) || lines[i + 1] !== '' || lines[i + 3] !== '')
      continue
    if (!/^These tools are not in your tool list\. Before calling one, load it with \S+\.$/.test(lines[i + 2] ?? ''))
      continue
    let j = i + 4
    for (; j < lines.length; j++) {
      const line = lines[j]!
      if (!line.startsWith('- ') || line.length <= 2) break
      const sep = line.indexOf(': ', 2)
      if (sep < 0) continue
      const name = line.slice(2, sep)
      const desc = line.slice(sep + 2)
      if (mode === 'strip') lines[j] = `- ${name}`
      else if (desc.length > 64) lines[j] = `- ${name}: ${clipSingleLineSummary(desc, 64)}`
    }
    i = j - 1
  }
  return lines.join('\n')
}

/** frameSummary 的引用没有可靠的逐消息分隔符。只替换首尾框架内的完整引用，绝不扫描摘要正文。 */
function omitCheckpointQuote(message: RequestMessage): RequestMessage {
  if (message.role !== 'user' || message.source?.kind !== 'compact-checkpoint' || message.content.length < 3)
    return message
  const head = message.content[0]
  const tail = message.content.at(-1)
  const open = '\n\n<compacted-summary>'
  const close = '</compacted-summary>'
  const start = '\n\n<recent-messages>\n'
  const end = '\n</recent-messages>'
  if (head?.type !== 'text' || tail?.type !== 'text' || !head.text.endsWith(open) || !tail.text.startsWith(close))
    return message
  const prefix = head.text.slice(0, -open.length)
  const suffix = tail.text.slice(close.length)
  const at = prefix.indexOf(start)
  const before = at >= 0 && prefix.endsWith(end) && suffix === ''
  const after = at < 0 && suffix.startsWith(start) && suffix.endsWith(end)
  if (!before && !after) return message
  const notice = `${start}[DSH: цитаты недавних сообщений пропущены из-за лимита передачи. Сводка сохранена полностью.]${end}`
  const content = [...message.content]
  if (before) content[0] = { ...head, text: prefix.slice(0, at) + notice + open }
  else content[content.length - 1] = { ...tail, text: close + notice }
  return { ...message, content }
}

function compactSystemMessage(message: RequestMessage, mode: SystemBudgetCompactionMode): RequestMessage {
  if (message.role !== 'system') return message
  let changed = false
  const content = message.content.map((block) => {
    if (block.type !== 'text') return block
    const compacted = compactMcpCatalogs(compactPtcToolSections(block.text, mode), mode)
    if (compacted !== block.text) {
      changed = true
      return { ...block, text: compacted }
    }
    return block
  })
  return changed ? ({ ...message, content } as RequestMessage) : message
}

/**
 * 严格依据 DSH `SystemPromptMessageSource`（`source.kind === 'system-prompt'`）契约，
 * 折叠已被较晚 `system/message` 同名 section 替代/退役或 `reset: true` 覆盖的旧系统段。
 * 绝不按正则猜文案，不触碰非 `system-prompt` 来源的系统消息，不原地修改输入。
 */
function foldSupersededSystemSections(
  working: (RequestMessage | undefined)[],
  workingSizes: number[],
): { foldedSections: number; savedBytes: number } {
  const seenNames = new Set<string>()
  let resetSeen = false
  let foldedSections = 0
  let savedBytes = 0

  for (let i = working.length - 1; i >= 0; i--) {
    const message = working[i]
    if (message?.role !== 'system' || message.source?.kind !== 'system-prompt') continue
    const source = message.source as SystemPromptMessageSource
    const currentSize = workingSizes[i] ?? 0

    if (resetSeen) {
      working[i] = undefined
      workingSizes[i] = 0
      savedBytes += currentSize
      foldedSections += Math.max(1, source.sections?.length ?? 1)
      continue
    }

    const sections = source.sections
    if (sections && sections.length > 0) {
      const dropIndices = new Set<number>()
      const keptSections: SystemPromptSectionState[] = []
      let droppedCount = 0
      for (const section of sections) {
        if (seenNames.has(section.name)) {
          droppedCount += 1
          if (section.state === 'active') dropIndices.add(section.contentIndex)
          if (section.noticeIndex) {
            for (const idx of section.noticeIndex) dropIndices.add(idx)
          }
        } else {
          seenNames.add(section.name)
          keptSections.push(section)
        }
      }

      if (droppedCount > 0) {
        const nextContent: RequestMessage['content'][number][] = []
        const indexMap = new Map<number, number>()
        for (let idx = 0; idx < message.content.length; idx++) {
          if (dropIndices.has(idx)) continue
          indexMap.set(idx, nextContent.length)
          nextContent.push(message.content[idx]!)
        }
        if (nextContent.length === 0) {
          working[i] = undefined
          workingSizes[i] = 0
          savedBytes += currentSize
          foldedSections += droppedCount
        } else {
          const remappedSections: SystemPromptSectionState[] = keptSections.map((section) => {
            const noticeIndex = section.noticeIndex
              ?.map((idx) => indexMap.get(idx))
              .filter((idx): idx is number => idx !== undefined)
            const noticeField = noticeIndex && noticeIndex.length > 0 ? { noticeIndex } : {}
            if (section.state === 'retired') {
              return { name: section.name, state: 'retired', ...noticeField }
            }
            return {
              name: section.name,
              state: 'active',
              order: section.order,
              contentIndex: indexMap.get(section.contentIndex) ?? section.contentIndex,
              ...noticeField,
            }
          })
          const nextMessage = {
            ...message,
            content: nextContent,
            source: { ...source, sections: remappedSections },
          } as RequestMessage
          const nextSize = utf8Bytes(encodeMessage(nextMessage))
          if (nextSize < currentSize) {
            working[i] = nextMessage
            workingSizes[i] = nextSize
            savedBytes += currentSize - nextSize
            foldedSections += droppedCount
          }
        }
      }
    }

    if (source.reset === true) resetSeen = true
  }

  return { foldedSections, savedBytes }
}

function compactSystemMessagesInPlace(
  working: (RequestMessage | undefined)[],
  workingSizes: number[],
  total: number,
  budget: number,
): { mode?: SystemBudgetCompactionMode; savedBytes: number } {
  const trySystemMode = (mode: SystemBudgetCompactionMode) => {
    const nextMessages: (RequestMessage | undefined)[] = [...working]
    const nextSizes = [...workingSizes]
    let saved = 0
    for (let i = 0; i < working.length; i++) {
      const message = working[i]
      if (message?.role !== 'system') continue
      const compacted = compactSystemMessage(message, mode)
      if (compacted === message) continue
      const size = utf8Bytes(encodeMessage(compacted))
      if (size >= (workingSizes[i] ?? 0)) continue
      saved += (workingSizes[i] ?? 0) - size
      nextMessages[i] = compacted
      nextSizes[i] = size
    }
    return { nextMessages, nextSizes, saved }
  }
  const summary = trySystemMode('summary')
  const chosen =
    total - summary.saved <= budget
      ? summary.saved > 0
        ? { mode: 'summary' as const, ...summary }
        : undefined
      : (() => {
          const strip = trySystemMode('strip')
          return strip.saved > 0 ? { mode: 'strip' as const, ...strip } : undefined
        })()
  if (!chosen) return { savedBytes: 0 }
  for (let i = 0; i < working.length; i++) {
    working[i] = chosen.nextMessages[i]
    workingSizes[i] = chosen.nextSizes[i]!
  }
  return { mode: chosen.mode, savedBytes: chosen.saved }
}
interface CurrentRequestDedupResult {
  readonly messages: readonly RequestMessage[]
  readonly originalBytes: number
  readonly savedBytes: number
}

/**
 * 当冷重放总字节数超出预算且末尾已附带 `<dsh-current-request>` 正文块时，
 * 先将历史队列中同一条最新用户请求的文本块替换为简短占位提示（保留图片等非文本块），
 * 避免相同大文本在历史段与末尾当前请求段重复发送而挤占预算、触发不必要裁剪。
 * 始终返回新对象，绝不原地修改调用方的 `messages`。
 */
function dedupeCurrentRequestForBudget(
  messages: readonly RequestMessage[],
  hasCurrentBlock: boolean,
  fixedBytes: number,
  budget: number,
): CurrentRequestDedupResult {
  const originalBytes = fixedBytes + messages.reduce((sum, message) => sum + utf8Bytes(encodeMessage(message)), 0)
  if (!hasCurrentBlock || !Number.isFinite(budget) || originalBytes <= budget) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const latest = latestUserRequest(messages)
  const latestIndex = latest ? messages.lastIndexOf(latest) : -1
  if (!latest || latestIndex < 0) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const hasNonEmptyText = latest.content.some((block) => block.type === 'text' && block.text.trim().length > 0)
  if (!hasNonEmptyText) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const nonTextBlocks = latest.content.filter((block) => block.type !== 'text')
  const replaced = {
    ...latest,
    content: [{ type: 'text', text: CURRENT_REQUEST_DEDUP_PLACEHOLDER }, ...nonTextBlocks],
  } as RequestMessage
  const beforeSize = utf8Bytes(encodeMessage(latest))
  const afterSize = utf8Bytes(encodeMessage(replaced))
  if (afterSize >= beforeSize) {
    return { messages, originalBytes, savedBytes: 0 }
  }
  const next = [...messages]
  next[latestIndex] = replaced
  return { messages: next, originalBytes, savedBytes: beforeSize - afterSize }
}

export interface FullPromptBudgetReport {
  /** 裁剪前文本总字节数。 */
  originalBytes: number
  /** 裁剪后文本总字节数。 */
  finalBytes: number
  /** 被替换为省略标记的工具结果条数。 */
  elidedToolResults: number
  /** 被压缩掉 reasoning/tool-call 参数细节的 assistant 消息条数。 */
  elidedAssistantMessages: number
  /** 被整体省略的较早消息条数。 */
  droppedMessages: number
  /** 被替换为省略标记的宿主上下文通知条数。 */
  droppedNotices: number
  /** 通过历史段当前请求去重节省的 UTF-8 字节数（正文仍在末尾 `<dsh-current-request>` 完整保留）。 */
  dedupedCurrentRequestSavedBytes?: number
  /** 通过 DSH system-prompt 契约折叠的已失效旧系统段数量。 */
  foldedSystemSections?: number
  /** 通过折叠已失效旧系统段节省的 UTF-8 字节数。 */
  foldedSystemSavedBytes?: number
  /** 若触发了 PTC SDK system 注释渐进压缩，记录最终档位。 */
  compactedSystemMode?: SystemBudgetCompactionMode
  /** 通过 PTC SDK system 注释压缩节省的 UTF-8 字节数。 */
  compactedSystemSavedBytes?: number
  omittedCheckpointQuotes?: number
}

export interface FullPromptOptions extends ImageContentOptions {
  toolPlan?: ExposedToolsPlan
  /** 覆盖默认字节预算（测试用）；`Infinity` 关闭裁剪。 */
  byteBudget?: number
  /** 是否已开启 `agy` 原生 Nano Banana（`generate_image`）生图能力。 */
  enableNativeImageGeneration?: boolean
  onBudget?: (report: FullPromptBudgetReport) => void
}

function elidedToolMessage(message: RequestMessage, originalBytes: number): RequestMessage {
  return {
    ...message,
    content: [
      {
        type: 'text',
        text: `[DSH: пропущен прежний результат инструмента (${originalBytes} байт). Это не разрешение на повтор действия.]`,
      },
    ],
  } as RequestMessage
}

/** 遵循 DSH `ContextForm` 契约：规则/记忆召回/目录/中继绝不当作可丢弃的瞬态通知省略。 */
const PROTECTED_CONTEXT_FORMS = new Set(['instructions', 'recall', 'catalog', 'relay'])

export function messageContextForm(message: RequestMessage): string | undefined {
  const src = message.source
  return src && 'form' in src && typeof src.form === 'string' ? src.form : undefined
}

function hasProtectedDeveloperBlocks(message: RequestMessage): boolean {
  return message.content.some((block) => block.type === 'tool-addition' || block.type === 'tool-removal')
}

function isBudgetElidableNotice(message: RequestMessage): boolean {
  if (isCompactionCheckpointMessage(message)) return false
  const form = messageContextForm(message)
  if (form !== undefined && PROTECTED_CONTEXT_FORMS.has(form)) return false
  if (message.role === 'developer') return !hasProtectedDeveloperBlocks(message)
  if (message.role !== 'user') return false
  if (isTurnDriverRequest(message)) return false
  return true
}

function elidedNoticeMessage(message: RequestMessage, originalBytes: number): RequestMessage {
  const nonTextBlocks = message.content.filter((block) => block.type !== 'text')
  return {
    ...message,
    content: [
      {
        type: 'text',
        text: `[DSH: пропущено служебное уведомление (${originalBytes} байт).]`,
      },
      ...nonTextBlocks,
    ],
  } as RequestMessage
}

type AssistantElisionTarget = 'reasoning' | 'tool-args'

/**
 * 按单块级严格长度门控压缩助手消息内部细节（仅当替换后单块严格变短时才替换，绝不误抹短参数）：
 * - `reasoning`：压缩 `@deepseek-ai/dsh-llm` 的 `reasoning` 块；
 * - `tool-args`：压缩较长的 `tool-call.arguments`（如整段 `run_code` 源码），保留 `id`、`name` 与可见回复正文。
 */
function elideAssistantDetails(message: AssistantMessage, target: AssistantElisionTarget): AssistantMessage {
  let changed = false
  const content = message.content.map((block) => {
    if (target === 'reasoning' && block.type === 'reasoning' && block.text.length > 0) {
      const originalBytes = utf8Bytes(block.text)
      const replacement = `[Пропущено прежнее рассуждение (${originalBytes} байт)]`
      if (utf8Bytes(replacement) >= originalBytes) return block
      changed = true
      return { ...block, text: replacement }
    }
    if (target === 'tool-args' && block.type === 'tool-call' && block.arguments.length > 0) {
      const originalBytes = utf8Bytes(block.arguments)
      const replacement = JSON.stringify({
        _dshElided: `Пропущены аргументы прежнего вызова (${originalBytes} байт)`,
      })
      if (utf8Bytes(replacement) >= originalBytes) return block
      changed = true
      return { ...block, arguments: replacement }
    }
    return block
  })
  return changed ? { ...message, content } : message
}

function droppedMarker(count: number): RequestMessage {
  return {
    role: 'user',
    content: [
      {
        type: 'text',
        text: `[DSH: пропущено старых сообщений: ${count}. Сохранены системные ограничения, недавний диалог и текущий запрос.]`,
      },
    ],
  }
}

/**
 * 在字节预算内挑选要重放的消息：
 * 1. 先把「当前请求之前」的工具结果从最旧开始替换为显式省略标记；
 * 2. 仍超出则从最旧开始整条省略当前请求之前的非 system / 非压缩检查点消息，并插入一条省略说明；
 * 3. 仍超出再省略当前请求之后、最后一条 assistant 之前的工具结果；
 * 4. 仍超出先压缩当前请求之后、最后一条 assistant 之前 assistant 消息的 reasoning，再按单块门控压缩其长 tool-call 参数；
 * 5. 仍超出再省略当前请求之后的可省略瞬态宿主通知（先 lastAssistant 之前、再其后，遵循 ContextForm 保护规则/记忆/工具增量）；
 * 6. 极端超限时先压缩最近一条 assistant 的 reasoning，仍超预算才压缩其长 tool-call 参数（保留 id/name/可见正文）。
 * 系统消息、压缩检查点、最新用户请求、中继驱动消息、受保护指令/记忆/工具目录增量、assistant 可见正文与最后一条 assistant 之后的最新工具结果永不省略；短对话原样返回。
 */
export function fitMessagesToBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  budget: number,
): { messages: RequestMessage[]; report: FullPromptBudgetReport } {
  const sizes = messages.map((message) => utf8Bytes(encodeMessage(message)))
  const originalBytes = fixedBytes + sizes.reduce((sum, size) => sum + size, 0)
  const report: FullPromptBudgetReport = {
    originalBytes,
    finalBytes: originalBytes,
    elidedToolResults: 0,
    elidedAssistantMessages: 0,
    droppedMessages: 0,
    droppedNotices: 0,
  }
  if (!Number.isFinite(budget) || originalBytes <= budget) return { messages: [...messages], report }

  const latest = latestUserRequest(messages)
  let latestIndex = latest ? messages.lastIndexOf(latest) : -1
  if (latestIndex < 0) {
    // 会话无显式直接用户请求（例如仅含子智能体/宿主事件驱动的消息）时，回退锚定到最后一条 user 或 assistant，
    // 绝不令 latestIndex = messages.length 导致整段对话被清空。
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const role = messages[index]?.role
      if (role === 'user' || role === 'assistant') {
        latestIndex = index
        break
      }
    }
    if (latestIndex < 0) latestIndex = 0
  }
  const working: (RequestMessage | undefined)[] = [...messages]
  const workingSizes = [...sizes]
  let total = originalBytes
  const markerBytes = utf8Bytes(encodeMessage(droppedMarker(9999)))
  const trimmedAssistants = new Set<number>()

  const elide = (index: number): void => {
    const message = working[index]
    if (message?.role !== 'tool') return
    const replaced = elidedToolMessage(message, workingSizes[index] ?? 0)
    const size = utf8Bytes(encodeMessage(replaced))
    if (size >= (workingSizes[index] ?? 0)) return
    total -= (workingSizes[index] ?? 0) - size
    working[index] = replaced
    workingSizes[index] = size
    report.elidedToolResults += 1
  }
  const trimAssistant = (index: number, target: AssistantElisionTarget): void => {
    const message = working[index]
    if (message?.role !== 'assistant') return
    const replaced = elideAssistantDetails(message, target)
    if (replaced === message) return
    const size = utf8Bytes(encodeMessage(replaced))
    if (size >= (workingSizes[index] ?? 0)) return
    total -= (workingSizes[index] ?? 0) - size
    working[index] = replaced
    workingSizes[index] = size
    if (!trimmedAssistants.has(index)) {
      trimmedAssistants.add(index)
      report.elidedAssistantMessages += 1
    }
  }

  const folded = foldSupersededSystemSections(working, workingSizes)
  if (folded.savedBytes > 0) {
    total -= folded.savedBytes
    report.foldedSystemSections = folded.foldedSections
    report.foldedSystemSavedBytes = folded.savedBytes
  }

  for (let i = 0; i < messages.length && total > budget; i++) {
    const message = working[i]
    if (!message) continue
    const replacement = omitCheckpointQuote(message)
    if (replacement === message) continue
    const size = utf8Bytes(encodeMessage(replacement))
    if (size >= (workingSizes[i] ?? 0)) continue
    total -= (workingSizes[i] ?? 0) - size
    working[i] = replacement
    workingSizes[i] = size
    report.omittedCheckpointQuotes = (report.omittedCheckpointQuotes ?? 0) + 1
  }
  for (let index = 0; index < latestIndex && total > budget; index += 1) elide(index)

  // 先省略可再生的检查点留尾与旧工具结果，仍超预算再渐进压缩 system 中的 PTC/MCP 工具描述，避免无故剥光工具说明。
  if (total > budget) {
    const compacted = compactSystemMessagesInPlace(working, workingSizes, total, budget)
    if (compacted.mode) {
      total -= compacted.savedBytes
      report.compactedSystemMode = compacted.mode
      report.compactedSystemSavedBytes = compacted.savedBytes
    }
  }

  let dropped = 0
  for (let index = 0; index < latestIndex && total + (dropped > 0 ? markerBytes : 0) > budget; index += 1) {
    const message = working[index]
    if (!message || message.role === 'system' || isCompactionCheckpointMessage(message)) continue
    total -= workingSizes[index] ?? 0
    working[index] = undefined
    dropped += 1
  }
  if (dropped > 0) total += markerBytes

  let lastAssistant = latestIndex
  for (let index = messages.length - 1; index > latestIndex; index -= 1) {
    if (messages[index]?.role === 'assistant') {
      lastAssistant = index
      break
    }
  }
  const elideNotice = (index: number): void => {
    const message = working[index]
    if (!message || !isBudgetElidableNotice(message)) return
    const currentSize = workingSizes[index] ?? 0
    const replaced = elidedNoticeMessage(message, currentSize)
    const size = utf8Bytes(encodeMessage(replaced))
    if (size >= currentSize) return
    total -= currentSize - size
    working[index] = replaced
    workingSizes[index] = size
    report.droppedNotices += 1
  }

  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) elide(index)
  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) {
    trimAssistant(index, 'reasoning')
  }
  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) {
    trimAssistant(index, 'tool-args')
  }
  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) elideNotice(index)
  for (let index = lastAssistant + 1; index < messages.length && total > budget; index += 1) elideNotice(index)
  // 极端情况下先只压缩最近一条助手的 reasoning，保住紧随最新工具结果的 tool-call 参数；仍超预算才压缩其长参数。
  if (total > budget && lastAssistant > latestIndex) trimAssistant(lastAssistant, 'reasoning')
  if (total > budget && lastAssistant > latestIndex) trimAssistant(lastAssistant, 'tool-args')

  const result: RequestMessage[] = []
  let markerInserted = false
  for (const message of working) {
    if (message === undefined) {
      if (!markerInserted && dropped > 0) {
        result.push(droppedMarker(dropped))
        markerInserted = true
      }
      continue
    }
    result.push(message)
  }
  report.droppedMessages = dropped
  report.finalBytes = total
  return { messages: result, report }
}

// В отличие от чата, сводка обязана покрывать именно переданный DSH диапазон.
// Готовое задание отправляется один раз; проверяем размер до чтения вложений.
export async function buildSummaryPrompt(
  system: string | undefined,
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<ContentBlock[]> {
  const content = system ? [textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`)] : []
  const last = messages.at(-1)
  const instruction =
    last?.role === 'user' && last.content.length === 1 && last.content[0]?.type === 'text'
      ? last.content[0].text
      : undefined
  const history = instruction === undefined ? messages : messages.slice(0, -1)
  let bytes = promptTextBytes(content) + utf8Bytes(instruction ?? '')
  for (const message of history) {
    bytes += utf8Bytes(encodeMessage(message))
    if (bytes > FULL_PROMPT_BYTE_BUDGET) break
  }
  if (bytes > FULL_PROMPT_BYTE_BUDGET) {
    throw LlmError.fromFailure({
      code: AGY_ADAPTER_ERROR.PROMPT_TOO_LARGE,
      message: `История для резюме не помещается в одну передачу ACP (${FULL_PROMPT_BYTE_BUDGET} байт). Обрезанная история не отправлена.`,
    })
  }
  await appendMessageContent(content, history, options)
  if (instruction !== undefined) content.push(textBlock(instruction))
  assertPromptBudget(content)
  return content
}

// В режиме восстановления запрос выпускается последним и ровно один раз, отдельно от исторических данных.
export function buildRestoredRequest(
  system: string | undefined,
  tail: readonly RequestMessage[],
  tools: readonly ToolSchema[],
  options: FullPromptOptions,
  imageNotices: readonly string[] = [],
): string | undefined {
  if (
    !tail.length ||
    tail.some((message, i) =>
      message.content.some(
        (block) =>
          block.type !== 'text' &&
          !(i > 0 && message.role === 'developer' && (block.type === 'tool-addition' || block.type === 'tool-removal')),
      ),
    )
  )
    return undefined
  const current = currentRequestBlock(tail.slice(0, 1), true)
  if (current?.type !== 'text') return undefined
  const headers = buildHeaderBlocks(system, tools, options)
  return [
    ...headers.map((block) => (block.type === 'text' ? block.text : '')),
    ...imageNotices,
    ...tail.slice(1).map(encodeMessage),
    current.text,
  ].join('\n')
}

export async function buildFullPrompt(
  system: string | undefined,
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[],
  options: FullPromptOptions,
): Promise<ContentBlock[]> {
  const content = buildHeaderBlocks(system, tools, options)
  if (hasPriorConversation(messages)) {
    content.push(textBlock(`${HISTORY_OPEN}${HISTORY_NOTICE_TEXT}${HISTORY_CLOSE}`))
  }
  const current = currentRequestBlock(messages)
  const fixedBytes = promptTextBytes(current ? [...content, current] : content)
  const budget = options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET
  const deduped = dedupeCurrentRequestForBudget(messages, current !== undefined, fixedBytes, budget)
  const fitted = fitMessagesToBudget(deduped.messages, fixedBytes, budget)
  await appendMessageContent(content, fitted.messages, options)
  if (current) content.push(current)
  const report: FullPromptBudgetReport = {
    ...fitted.report,
    finalBytes: promptTextBytes(content),
    originalBytes: deduped.originalBytes,
    ...(deduped.savedBytes > 0 ? { dedupedCurrentRequestSavedBytes: deduped.savedBytes } : {}),
  }
  if (
    report.foldedSystemSections !== undefined ||
    report.omittedCheckpointQuotes !== undefined ||
    report.elidedToolResults > 0 ||
    report.elidedAssistantMessages > 0 ||
    report.droppedMessages > 0 ||
    report.droppedNotices > 0 ||
    report.dedupedCurrentRequestSavedBytes !== undefined ||
    report.compactedSystemMode !== undefined
  ) {
    options.onBudget?.(report)
  }
  return content
}

export interface DeltaPromptOptions extends ImageContentOptions {
  readonly byteBudget?: number
  readonly onBudget?: (report: FullPromptBudgetReport) => void
}

export async function buildDeltaPrompt(
  messages: readonly RequestMessage[],
  options: DeltaPromptOptions,
): Promise<ContentBlock[]> {
  const budget = options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET
  const sizes = messages.map((message) => utf8Bytes(encodeMessage(message)))
  const originalBytes = sizes.reduce((sum, size) => sum + size, 0)
  let selected: readonly RequestMessage[] = messages
  let report: FullPromptBudgetReport | undefined

  if (Number.isFinite(budget) && originalBytes > budget) {
    const working: (RequestMessage | undefined)[] = [...messages]
    const workingSizes = [...sizes]
    let total = originalBytes
    const folded = foldSupersededSystemSections(working, workingSizes)
    total -= folded.savedBytes
    const compacted =
      total > budget ? compactSystemMessagesInPlace(working, workingSizes, total, budget) : { savedBytes: 0 }
    total -= compacted.savedBytes
    if (folded.savedBytes > 0 || compacted.mode !== undefined) {
      selected = working.filter((message): message is RequestMessage => message !== undefined)
      report = {
        originalBytes,
        finalBytes: total,
        elidedToolResults: 0,
        elidedAssistantMessages: 0,
        droppedMessages: 0,
        droppedNotices: 0,
        ...(folded.savedBytes > 0
          ? { foldedSystemSections: folded.foldedSections, foldedSystemSavedBytes: folded.savedBytes }
          : {}),
        ...(compacted.mode
          ? { compactedSystemMode: compacted.mode, compactedSystemSavedBytes: compacted.savedBytes }
          : {}),
      }
    }
  }

  const content: ContentBlock[] = []
  await appendMessageContent(content, selected, options)
  if (report) {
    report.finalBytes = promptTextBytes(content)
    options.onBudget?.(report)
  }
  return content
}

function compactionAnchorPreview(message: RequestMessage): string {
  const parts: string[] = []
  if (message.role === 'tool' && message.toolCallId) {
    parts.push(`[tool-result:${message.toolCallId}]`)
  }
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim().length > 0) parts.push(block.text.trim())
    else if (block.type === 'tool-call') parts.push(`[tool-call:${block.name}]`)
  }
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim()
  if (joined.length <= 160) return joined
  return `${joined.slice(0, 160)}…`
}

export interface CompactionDeltaOptions extends ImageContentOptions {
  /** 已由会话协调器核验，且没有原生 messageId 精确截断时才附带范围提示。 */
  truncatedPrefix: boolean
  /** 步间 `context-overflow` 压缩包含刚执行但尚未交付给 ACP 的工具结果时，随增量一并补发。 */
  extraUndeliveredMessages?: readonly RequestMessage[]
}

/**
 * 为走 `session/fork` 免重放路径的 `purpose === 'compaction'` 构造轻量增量 prompt：
 * - 不重放前面已存在于源 ACP 会话中的 150 KB+ 历史，只发送末尾压缩指令消息；
 * - 若被压缩区间严格短于源会话已发消息数（宿主在压缩范围之外保留了近期尾巴），附带范围边界锚点提示，
 *   避免摘要重复概括已被宿主原样保留的尾部对话。
 */
export async function buildCompactionDeltaPrompt(
  messages: readonly RequestMessage[],
  options: CompactionDeltaOptions,
): Promise<ContentBlock[]> {
  const trailing = messages[messages.length - 1]
  if (!trailing) return []
  const shadowedPrefix = messages.slice(0, -1)
  const content: ContentBlock[] = []

  if (options.truncatedPrefix) {
    let lastShadowed: RequestMessage | undefined
    for (let i = shadowedPrefix.length - 1; i >= 0; i -= 1) {
      const candidate = shadowedPrefix[i]
      if (candidate && candidate.role !== 'system') {
        lastShadowed = candidate
        break
      }
    }
    const anchor = lastShadowed ? compactionAnchorPreview(lastShadowed) : ''
    const scopeLines = [
      'This forked session already contains the full conversation history up to the latest turn.',
      'The host is retaining the most recent tail messages verbatim AFTER the checkpoint, so condense ONLY the earlier span up through the cutoff message below (do not summarize messages after it):',
      ...(anchor ? [`- Cutoff (${lastShadowed!.role}): ${anchor}`] : []),
    ]
    content.push(textBlock(`${COMPACTION_SCOPE_OPEN}\n${scopeLines.join('\n')}\n${COMPACTION_SCOPE_CLOSE}`))
  }

  if (options.extraUndeliveredMessages && options.extraUndeliveredMessages.length > 0) {
    await appendMessageContent(content, options.extraUndeliveredMessages, options)
  }
  await appendMessageContent(content, [trailing], options)
  return content
}
