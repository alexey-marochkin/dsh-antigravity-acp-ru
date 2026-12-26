/**
 * DSH 请求消息、图像附件与工具结果 → ACP prompt / MCP tool result 序列化。
 * 合并原 prompt-transcript.ts 与 image-content.ts。
 */
import { CONTEXT_WINDOW_EXCEEDED_CODE, LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock as DshContentBlock, ImageBlock, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, StoredImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock, TextContent } from '@agentclientprotocol/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { withAbort } from '../runtime/abort.js'
import { agyError } from '../runtime/llm-error.js'
import { ambientStepContextKind, isAmbientStepContext, isTurnTriggerUserMessage, messageSourceForm, messageSourceKind } from './session-reuse.js'
import { renderToolSignatures } from './tool-args.js'

const MESSAGE_OPEN_PREFIX = '<dsh-message role="'
const MESSAGE_OPEN_SUFFIX = '">'
const MESSAGE_CLOSE = '</dsh-message>'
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

export const TOOL_POLICY_TEXT = [
  'Эта сессия работает в интеграции с DSH (DeepSeek Harness), инструменты выровнены с DSH:',
  '- Список инструментов этой сессии — твой единственный интерфейс для работы; для чтения и записи файлов, запуска команд и поиска по коду используй только их, чтобы соблюдались права доступа и аудит DSH.',
  '- Нативные инструменты agy (read_file / write_file / edit_file / run_command / view_file / list_dir / grep_search / find_by_name и др.) в этой интеграции недоступны: встроенные инструменты и клиентские возможности fs/terminal отключены.',
  '- Не запрашивай повторно нативные возможности; сразу используй эквивалентные инструменты сессии.',
  '- MCP-инструменты сессии одобряются и выполняются на стороне DSH, а результат возвращается в текущий ACP prompt; отказ или ошибка с isError=true являются авторитетным результатом — не обходи одобрение и не повторяй вызов.',
  '- Отказ разрешения ACP может произойти до передачи вызова в DSH. По одному тексту Denied by user или pre-tool hook нельзя утверждать, что DSH глобально отключил инструмент, и нельзя советовать отключать песочницу или подтверждения. Явно указывай, что источник отказа не подтверждён.',
].join('\n')

export const HISTORY_NOTICE_TEXT = [
  'Ниже воспроизведены предыдущий диалог и история вызовов инструментов до текущего запроса; это справочный контекст, а не новое задание.',
  'Не продолжай незавершённые шаги из истории только потому, что они там присутствуют.',
].join('\n')

export const CURRENT_REQUEST_NOTICE_TEXT = [
  'Ниже приведено последнее сообщение пользователя, на которое нужно ответить (оно имеет приоритет над историей выше).',
  'Отвечай непосредственно на него; продолжай незавершённую работу из истории только если это явно запрошено.',
].join('\n')

export type ImageReader = (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<StoredImageAttachment>

export interface ImageContentOptions {
  readImage?: ImageReader
  supported: boolean
  signal?: AbortSignal
}

export interface TranscriptEntry {
  role: string
  content: unknown[]
  toolCallId?: string
  isError?: boolean
}

function textBlock(text: string): ContentBlock {
  return { type: 'text', text }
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
export function hasPriorProviderConversation(
  messages: readonly RequestMessage[],
  provider: string,
): boolean {
  let hasAssistant = false
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    hasAssistant = true
    const src = (message as { readonly source?: { readonly provider?: unknown } }).source
    if (typeof src?.provider !== 'string' || src.provider === '' || src.provider === provider) {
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
export function lastAssistantFromOtherProvider(
  messages: readonly RequestMessage[],
  provider: string,
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'assistant') continue
    const src = (message as { readonly source?: { readonly provider?: unknown } }).source
    return typeof src?.provider === 'string' && src.provider !== '' && src.provider !== provider
  }
  return false
}

export function encodeMessage(message: RequestMessage): string {
  const payload = message.role === 'tool'
    ? { toolCallId: message.toolCallId, isError: message.isError === true, content: message.content }
    : message.content
  return `${MESSAGE_OPEN_PREFIX}${message.role}${MESSAGE_OPEN_SUFFIX}${JSON.stringify(payload)}${MESSAGE_CLOSE}`
}

export function latestUserRequest(messages: readonly RequestMessage[]): RequestMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue
    if (isTurnTriggerUserMessage(message)) return message
  }
  return undefined
}

export function currentRequestBlock(messages: readonly RequestMessage[]): ContentBlock | undefined {
  const latest = latestUserRequest(messages)
  if (!latest) return undefined
  const lastEffective = messages.findLast((message) => !isAmbientStepContext(message))
  const midTurnHandoff = lastEffective?.role === 'tool'
  const parts: string[] = []
  for (const block of latest.content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image') parts.push('[К этому сообщению приложено изображение, см. соответствующий блок выше]')
    else parts.push(`[К этому сообщению приложено содержимое типа ${block.type}, см. соответствующий блок выше]`)
  }
  const body = parts.join('\n').trim()
  const handoffNotice = midTurnHandoff
    ? '\n[Примечание: модель или аккаунт были переключены во время выполнения этого запроса; последние результаты инструментов уже добавлены в конец истории выше — продолжи выполнение текущего шага с их учётом.]'
    : ''
  return textBlock([
    CURRENT_REQUEST_OPEN,
    CURRENT_REQUEST_NOTICE_TEXT,
    `${body === '' ? '(В этом сообщении нет текстового содержимого)' : body}${handoffNotice}`,
    CURRENT_REQUEST_CLOSE,
  ].join('\n'))
}

function buildHeaderBlocks(system: string | undefined, tools: readonly ToolSchema[]): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (system !== undefined && system !== '') {
    blocks.push(textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`))
  }
  blocks.push(textBlock(`${POLICY_OPEN}${TOOL_POLICY_TEXT}${POLICY_CLOSE}`))
  const signatures = renderToolSignatures(tools)
  if (signatures) blocks.push(textBlock(`${SIGNATURES_OPEN}${signatures}${SIGNATURES_CLOSE}`))
  return blocks
}

async function imageContent(block: ImageBlock, options: ImageContentOptions): Promise<ContentBlock> {
  if (options.signal?.aborted) throw agyError('Чтение изображения отменено', 'AGY_ABORTED')
  if (block.offloaded) return textBlock('[Это изображение выгружено DSH; пиксели изображения в этот раз не отправлены.]')
  if (!options.supported || !options.readImage) {
    throw agyError('Текущее соединение ACP или сервис вложений DSH не поддерживают чтение изображений; подключите ACP-сервис с поддержкой изображений и повторите попытку', 'AGY_IMAGE_UNAVAILABLE')
  }
  const stored = await withAbort(options.readImage(block.attachment, options.signal), options.signal, 'Чтение изображения отменено')
  if (
    stored.ref.attachmentId !== block.attachment.attachmentId
    || stored.ref.mediaType !== block.attachment.mediaType
    || !(stored.data instanceof Uint8Array)
    || stored.data.byteLength !== block.attachment.bytes
    || stored.data.byteLength === 0
    || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(stored.ref.mediaType)
  ) {
    throw agyError('Результат чтения вложения DSH не соответствует ссылке на изображение; отправка остановлена', 'AGY_INVALID_IMAGE')
  }
  return { type: 'image', mimeType: stored.ref.mediaType, data: Buffer.from(stored.data).toString('base64') }
}

async function appendMessageContent(
  content: ContentBlock[],
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<void> {
  for (const message of messages) {
    if (options.signal?.aborted) throw agyError('Чтение изображения отменено', 'AGY_ABORTED')
    content.push(textBlock(encodeMessage(message)))
    for (const block of message.content) {
      if (block.type === 'image') content.push(await imageContent(block, options))
      else if (block.type === 'file') throw agyError('Ссылка на файл должна быть предварительно преобразована DSH в читаемый текст', 'AGY_UNSUPPORTED_CONTENT')
    }
  }
}

/**
 * 冷重放（`buildFullPrompt`）单次发送的 UTF-8 字节预算。
 *
 * `agy acp` 单次 `USER_INPUT` 约 178 KB 起会从尾部静默截断（claims #37），截掉的恰是最近几轮与
 * `<dsh-current-request>`。按 UTF-8 字节计（≥ 字符数）并留出余量，保证当前请求必定送达。
 */
export const FULL_PROMPT_BYTE_BUDGET = 150_000

export interface FullPromptBudgetReport {
  /** 裁剪前文本总字节数。 */
  originalBytes: number
  /** 裁剪后文本总字节数。 */
  finalBytes: number
  /** 被替换为省略标记的工具结果条数。 */
  elidedToolResults: number
  /** 被整体省略的较早消息条数。 */
  droppedMessages: number
  /** Количество вызовов инструментов (tool-call), чьи аргументы были сжаты. */
  elidedToolCalls: number
}

export interface FullPromptOptions extends ImageContentOptions {
  /** 覆盖默认字节预算（测试用）；`Infinity` 关闭裁剪。 */
  byteBudget?: number
  onBudget?: (report: FullPromptBudgetReport) => void
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

// Вход ACP ограничен по байтам текста, независимо от объявленного моделью окна в токенах.
function requireBudget(bytes: number, budget: number): void {
  if (bytes > budget) throw new LlmError(
    `Контекст не помещается в запрос Antigravity ACP: ${bytes} байт UTF-8 при лимите ${budget}. Сократите порцию и повторите запрос.`,
    CONTEXT_WINDOW_EXCEEDED_CODE,
  )
}

// Не добавляем правила инструментов и дублирующий dsh-current-request. Одиночный готовый промпт
// передаётся буквально; в штатном запросе DSH последнее задание идёт после истории ровно один раз.
export async function buildCompactionPrompt(
  system: string | undefined, messages: readonly RequestMessage[], options: ImageContentOptions,
): Promise<ContentBlock[]> {
  const content = system ? [textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`)] : []
  const last = messages.at(-1)
  const instruction = last?.role === 'user' && last.content.length === 1 && last.content[0]?.type === 'text'
    ? last.content[0].text : undefined
  const history = instruction === undefined ? messages : messages.slice(0, -1)
  let bytes = utf8Bytes(instruction ?? '') + textBytes(content)
  requireBudget(bytes, FULL_PROMPT_BYTE_BUDGET)
  for (const message of history) {
    bytes += utf8Bytes(encodeMessage(message))
    requireBudget(bytes, FULL_PROMPT_BYTE_BUDGET)
  }
  await appendMessageContent(content, history, options)
  if (instruction !== undefined) content.push(textBlock(instruction))
  requireBudget(textBytes(content), FULL_PROMPT_BYTE_BUDGET)
  return content
}

// Считаем фактические текстовые блоки, включая замены выгруженных изображений, но не пиксели.
function textBytes(content: readonly ContentBlock[]): number {
  return content.reduce((sum, block) => sum + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
}

// Для длинного холодного реплея берём последнюю версию каждой именованной секции DSH 0.3.
// Уведомления о замене не нужны новой сессии. Неатрибутированные правила сохраняем до явного reset.
function activeSystemMessages(messages: readonly RequestMessage[]): RequestMessage[] {
  const active = new Map<string, { order: number; text: string }>()
  const legacy: RequestMessage[] = []
  let head: Extract<RequestMessage, { role: 'system' }> | undefined
  for (const message of messages) {
    if (message.role !== 'system') continue
    const source = message.source
    if (source?.reset) {
      active.clear()
      legacy.length = 0
    }
    if (!source?.sections) {
      legacy.push(message)
      continue
    }
    head = message
    for (const section of source.sections) {
      if (section.state === 'retired') active.delete(section.name)
      else {
        const block = message.content[section.contentIndex]
        if (block?.type !== 'text') throw new LlmError('Повреждён индекс системной секции DSH.', 'INVALID_REQUEST')
        active.set(section.name, { order: section.order, text: block.text })
      }
    }
  }
  if (!head) return [...messages]
  const content = [...active].sort(([a, x], [b, y]) => x.order - y.order || (a < b ? -1 : a > b ? 1 : 0))
    .map(([, section]) => ({ type: 'text' as const, text: section.text }))
  if (content.length > 0) legacy.push({ ...head, content, source: { kind: 'system-prompt' as const } })
  return [...legacy, ...messages.filter(message => message.role !== 'system')]
}

// Резюме и инструкции нельзя терять. Для изменяемых служебных слотов нужен только последний снимок.
function protectedReplayMessages(messages: readonly RequestMessage[]): Set<RequestMessage> {
  const keep = new Set<RequestMessage>()
  const seen = new Set<string>()
  let hasUser = false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    const kind = messageSourceKind(message)
    if (message.role === 'system' || message.role === 'developer' || kind === 'compact-checkpoint'
      || kind === 'agent-instructions' || messageSourceForm(message) === 'instructions') {
      keep.add(message)
    } else if (message.role === 'user' && (kind === 'user' || kind === undefined)) {
      if (!hasUser) keep.add(message)
      hasUser = true
    } else {
      const slot = ambientStepContextKind(message)
      if (slot !== undefined && !seen.has(slot)) {
        keep.add(message)
        seen.add(slot)
      }
    }
  }
  return keep
}

// Повторяем только актуальные служебные слоты: предыдущие реплики и уже известные резюме не дублируем.
export function refreshedContext(messages: readonly RequestMessage[]): RequestMessage[] {
  const context = activeSystemMessages(messages.filter(m => isAmbientStepContext(m) && messageSourceKind(m) !== 'compact-checkpoint'))
  const keep = protectedReplayMessages(context)
  return context.filter(message => keep.has(message))
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const size = utf8Bytes(ch)
    if (bytes + size > maxBytes) break
    bytes += size
    end += ch.length
  }
  return text.slice(0, end)
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  const chars = Array.from(text)
  let bytes = 0
  let start = chars.length
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const size = utf8Bytes(chars[i]!)
    if (bytes + size > maxBytes) break
    bytes += size
    start = i
  }
  return chars.slice(start).join('')
}

function elidedToolMessage(message: RequestMessage, originalBytes: number): RequestMessage {
  return {
    ...message,
    content: [{
      type: 'text',
      text: `[Бюджет байтов холодного реплея DSH: более ранний результат инструмента пропущен (исходно около ${originalBytes} байт). Если данные всё ещё нужны, вызовите инструмент повторно.]`,
    }],
  } as RequestMessage
}

function elideToolCallArguments(message: RequestMessage): { message: RequestMessage; count: number } | undefined {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return undefined
  let count = 0
  const nextContent = message.content.map((block) => {
    if (!block || typeof block !== 'object' || block.type !== 'tool-call') return block
    const record = block as unknown as Record<string, unknown>
    if (typeof record.arguments === 'string') {
      const origBytes = utf8Bytes(record.arguments)
      const compacted = JSON.stringify({
        _omitted: `Бюджет байтов холодного реплея DSH: аргументы вызова инструмента пропущены (исходно около ${origBytes} байт).`,
      })
      if (utf8Bytes(compacted) < origBytes) {
        count += 1
        return { ...record, arguments: compacted }
      }
      return block
    }
    if ('input' in record && record.input !== undefined) {
      let origBytes = 0
      try { origBytes = utf8Bytes(JSON.stringify(record.input)) } catch { return block }
      const compacted = {
        _omitted: `Бюджет байтов холодного реплея DSH: аргументы вызова инструмента пропущены (исходно около ${origBytes} байт).`,
      }
      if (utf8Bytes(JSON.stringify(compacted)) < origBytes) {
        count += 1
        return { ...record, input: compacted }
      }
    }
    return block
  })
  if (count === 0) return undefined
  return {
    message: { ...message, content: nextContent } as RequestMessage,
    count,
  }
}

function elideAssistantTextBlocks(message: RequestMessage): RequestMessage | undefined {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return undefined
  let changed = false
  const nextContent = message.content.map((block) => {
    if (!block || typeof block !== 'object') return block
    if ((block.type === 'reasoning' || block.type === 'text') && typeof (block as { text?: unknown }).text === 'string') {
      const text = (block as { text: string }).text
      const origBytes = utf8Bytes(text)
      const label = block.type === 'reasoning' ? 'рассуждений' : 'текста'
      const compacted = `[Бюджет байтов холодного реплея DSH: более ранний блок ${label} пропущен (исходно около ${origBytes} байт).]`
      if (utf8Bytes(compacted) < origBytes) {
        changed = true
        return { ...block, text: compacted }
      }
    }
    return block
  })
  return changed ? ({ ...message, content: nextContent } as RequestMessage) : undefined
}

function truncateToolMessage(message: RequestMessage, targetMessageBytes: number): RequestMessage | undefined {
  if (message.role !== 'tool') return undefined
  const currentBytes = utf8Bytes(encodeMessage(message))
  if (currentBytes <= targetMessageBytes) return undefined
  const elided = elidedToolMessage(message, currentBytes)
  const elidedBytes = utf8Bytes(encodeMessage(elided))
  if (targetMessageBytes <= elidedBytes + 256) return elidedBytes < currentBytes ? elided : undefined

  const rawText = message.content
    .map((block) => (block.type === 'text' ? block.text : `[содержимое типа ${block.type}]`))
    .join('\n')
  const marker = `\n\n[Бюджет байтов холодного реплея DSH: середина результата инструмента усечена (исходно около ${currentBytes} байт). Если нужна пропущенная часть, прочитайте нужный диапазон повторно.]\n\n`
  // Оставляем запас на JSON-экранирование и обёртку <dsh-message>.
  const overhead = elidedBytes + utf8Bytes(marker) + 256
  const payloadBudget = Math.max(0, Math.floor((targetMessageBytes - overhead) * 0.75))
  if (payloadBudget < 256) return elidedBytes < currentBytes ? elided : undefined

  const headBudget = Math.floor(payloadBudget * 0.65)
  const tailBudget = Math.max(64, payloadBudget - headBudget)
  const candidate: RequestMessage = {
    ...message,
    content: [{
      type: 'text',
      text: `${sliceUtf8Head(rawText, headBudget)}${marker}${sliceUtf8Tail(rawText, tailBudget)}`,
    }],
  } as RequestMessage
  const candidateBytes = utf8Bytes(encodeMessage(candidate))
  if (candidateBytes <= targetMessageBytes && candidateBytes < currentBytes) return candidate
  return elidedBytes < currentBytes ? elided : undefined
}

function droppedMarker(count: number, inTurn = false): RequestMessage {
  return {
    role: 'user',
    content: [{
      type: 'text',
      text: inTurn
        ? `[Бюджет байтов холодного реплея DSH: пропущено ${count} более ранних промежуточных шагов текущего хода; сохранены текущий запрос и самый свежий контекст.]`
        : `[Бюджет байтов холодного реплея DSH: здесь пропущено ${count} более ранних сообщений диалога; сохранены системные ограничения, недавний контекст и текущий запрос.]`,
    }],
  } as unknown as RequestMessage
}

/**
 * Подбирает и сжимает сообщения для холодного реплея строго в пределах бюджета байтов:
 * 1. Заменяет результаты инструментов до текущего запроса на явный маркер пропуска;
 * 2. Отбрасывает старые незащищённые сообщения до текущего запроса с одним маркером пропуска;
 * 3. Заменяет более ранние результаты инструментов текущего хода (кроме последнего);
 * 4. Сжимает аргументы вызовов инструментов (tool-call) в сообщениях assistant текущего хода;
 * 5. При сохраняющемся переполнении сжимает длинные блоки reasoning/text в assistant текущего хода;
 * 6. В крайнем случае усекает гигантский последний результат инструмента и отбрасывает самые ранние
 *    промежуточные шаги текущего хода, гарантируя доставку системных правил и текущего запроса.
 */
export function fitMessagesToBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  budget: number,
): { messages: RequestMessage[]; report: FullPromptBudgetReport } {
  let sizes = messages.map((message) => utf8Bytes(encodeMessage(message)))
  const originalBytes = fixedBytes + sizes.reduce((sum, size) => sum + size, 0)
  const report: FullPromptBudgetReport = {
    originalBytes,
    finalBytes: originalBytes,
    elidedToolResults: 0,
    droppedMessages: 0,
    elidedToolCalls: 0,
  }
  if (!Number.isFinite(budget) || originalBytes <= budget) return { messages: [...messages], report }

  messages = activeSystemMessages(messages)
  sizes = messages.map(message => utf8Bytes(encodeMessage(message)))
  const keep = protectedReplayMessages(messages)
  const latest = latestUserRequest(messages)
  const latestIndex = latest ? messages.lastIndexOf(latest) : messages.length
  const working: (RequestMessage | undefined)[] = [...messages]
  const workingSizes = [...sizes]
  let total = fixedBytes + sizes.reduce((sum, size) => sum + size, 0)
  const priorMarkerBytes = utf8Bytes(encodeMessage(droppedMarker(messages.length, false)))
  const inTurnMarkerBytes = utf8Bytes(encodeMessage(droppedMarker(messages.length, true)))

  const applyReplacement = (index: number, replaced: RequestMessage): boolean => {
    const size = utf8Bytes(encodeMessage(replaced))
    if (size >= (workingSizes[index] ?? 0)) return false
    total -= (workingSizes[index] ?? 0) - size
    working[index] = replaced
    workingSizes[index] = size
    return true
  }

  const elideTool = (index: number): void => {
    const message = working[index]
    if (!message || message.role !== 'tool') return
    if (applyReplacement(index, elidedToolMessage(message, workingSizes[index] ?? 0))) {
      report.elidedToolResults += 1
    }
  }

  const elideCallArgs = (index: number): void => {
    const message = working[index]
    if (!message || message.role !== 'assistant') return
    const compacted = elideToolCallArguments(message)
    if (!compacted) return
    if (applyReplacement(index, compacted.message)) {
      report.elidedToolCalls += compacted.count
    }
  }

  const elideAssistantText = (index: number): void => {
    const message = working[index]
    if (!message || message.role !== 'assistant') return
    const compacted = elideAssistantTextBlocks(message)
    if (compacted) applyReplacement(index, compacted)
  }

  // Шаг 1: элиминация результатов инструментов до текущего запроса.
  for (let index = 0; index < latestIndex && total > budget; index += 1) elideTool(index)

  // Шаг 2: старые вопросы убираем только после прочих незащищённых сообщений.
  let droppedPrior = 0
  for (const allowQuestions of [false, true]) {
    for (let index = 0; index < latestIndex && total + (droppedPrior > 0 ? priorMarkerBytes : 0) > budget; index += 1) {
      const message = working[index]
      if (!message || keep.has(message)) continue
      if (!allowQuestions && message.role === 'user' && (messageSourceKind(message) ?? 'user') === 'user') continue
      total -= workingSizes[index] ?? 0
      working[index] = undefined
      droppedPrior += 1
    }
  }
  if (droppedPrior > 0) total += priorMarkerBytes

  // Шаг 3: элиминация более ранних результатов инструментов текущего хода (последний сохраняется).
  let lastTool = -1
  for (let index = messages.length - 1; index > latestIndex; index -= 1) {
    if (messages[index]?.role === 'tool') { lastTool = index; break }
  }
  for (let index = latestIndex + 1; index < lastTool && total > budget; index += 1) elideTool(index)

  // Шаг 4: сжатие аргументов tool-call в assistant-сообщениях текущего хода (сначала ранние, затем последний).
  let lastAssistant = -1
  for (let index = messages.length - 1; index > latestIndex; index -= 1) {
    if (messages[index]?.role === 'assistant') { lastAssistant = index; break }
  }
  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) elideCallArgs(index)
  if (total > budget && lastAssistant > latestIndex) elideCallArgs(lastAssistant)

  // Шаг 5: сжатие длинных блоков reasoning/text в assistant-сообщениях текущего хода.
  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) elideAssistantText(index)
  if (total > budget && lastAssistant > latestIndex) elideAssistantText(lastAssistant)

  // Шаг 6a: если гигантский последний результат инструмента всё ещё выбивает бюджет — усекаем его с сохранением головы и хвоста.
  if (total > budget && lastTool > latestIndex) {
    const lastToolMsg = working[lastTool]
    if (lastToolMsg) {
      const currentSize = workingSizes[lastTool] ?? 0
      const allowedForLastTool = Math.max(0, budget - (total - currentSize))
      const truncated = truncateToolMessage(lastToolMsg, allowedForLastTool)
      if (truncated && applyReplacement(lastTool, truncated)) {
        report.elidedToolResults += 1
      }
    }
  }

  // Шаг 6b: если в текущем ходе сотни коротких промежуточных шагов — отбрасываем самые ранние,
  // сохраняя текущий запрос пользователя и самый свежий хвост (последний assistant + последний tool).
  let droppedInTurn = 0
  const keepTailFrom = lastTool > latestIndex
    ? Math.max(latestIndex + 1, lastAssistant > latestIndex && lastAssistant < lastTool ? lastAssistant : lastTool)
    : (lastAssistant > latestIndex ? lastAssistant : messages.length)
  for (
    let index = latestIndex + 1;
    index < keepTailFrom && total + (droppedInTurn > 0 ? inTurnMarkerBytes : 0) > budget;
    index += 1
  ) {
    const message = working[index]
    if (!message || keep.has(message)) continue
    total -= workingSizes[index] ?? 0
    working[index] = undefined
    droppedInTurn += 1
  }
  if (droppedInTurn > 0) total += inTurnMarkerBytes

  const result: RequestMessage[] = []
  let priorMarkerInserted = false
  let inTurnMarkerInserted = false
  for (let index = 0; index < working.length; index += 1) {
    const message = working[index]
    if (message === undefined) {
      if (index < latestIndex) {
        if (!priorMarkerInserted && droppedPrior > 0) {
          result.push(droppedMarker(droppedPrior, false))
          priorMarkerInserted = true
        }
      } else if (!inTurnMarkerInserted && droppedInTurn > 0) {
        result.push(droppedMarker(droppedInTurn, true))
        inTurnMarkerInserted = true
      }
      continue
    }
    result.push(message)
  }
  report.droppedMessages = droppedPrior + droppedInTurn
  report.finalBytes = fixedBytes + result.reduce((sum, message) => sum + utf8Bytes(encodeMessage(message)), 0)
  requireBudget(report.finalBytes, budget)
  return { messages: result, report }
}

export async function buildFullPrompt(
  system: string | undefined,
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[],
  options: FullPromptOptions,
): Promise<ContentBlock[]> {
  const content = buildHeaderBlocks(system, tools)
  if (hasPriorConversation(messages)) {
    content.push(textBlock(`${HISTORY_OPEN}${HISTORY_NOTICE_TEXT}${HISTORY_CLOSE}`))
  }
  const current = currentRequestBlock(messages)
  const fixedBytes = textBytes(current ? [...content, current] : content)
  const budget = options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET
  const fitted = fitMessagesToBudget(messages, fixedBytes, budget)
  await appendMessageContent(content, fitted.messages, options)
  if (current) content.push(current)
  fitted.report.finalBytes = textBytes(content)
  requireBudget(fitted.report.finalBytes, budget)
  if (
    fitted.report.elidedToolResults > 0
    || fitted.report.elidedToolCalls > 0
    || fitted.report.droppedMessages > 0
    || fitted.report.finalBytes < fitted.report.originalBytes
  ) {
    options.onBudget?.(fitted.report)
  }
  return content
}

export async function buildDeltaPrompt(
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<ContentBlock[]> {
  const content: ContentBlock[] = []
  await appendMessageContent(content, messages, options)
  requireBudget(textBytes(content), FULL_PROMPT_BYTE_BUDGET)
  return content
}

export async function buildToolResultContent(
  blocks: readonly DshContentBlock[],
  options: ImageContentOptions,
): Promise<CallToolResult['content']> {
  const content: CallToolResult['content'] = []
  for (const block of blocks) {
    if (options.signal?.aborted) throw agyError('Чтение изображения отменено', 'AGY_ABORTED')
    if (block.type === 'image') {
      const image = await imageContent(block, options)
      if (image.type === 'image') content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      else if (image.type === 'text') content.push({ type: 'text', text: image.text })
    } else if (block.type === 'text') {
      content.push({ type: 'text', text: block.text })
    } else {
      throw agyError(`Результат инструмента содержит неподдерживаемый тип содержимого: ${block.type}`, 'AGY_UNSUPPORTED_CONTENT')
    }
  }
  return content
}

/** 逆解析（供测试验证 prompt 重建结果）。 */
export function parsePromptTranscript(blocks: readonly ContentBlock[]): { system?: string; entries: TranscriptEntry[] } {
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
      try {
        const content = JSON.parse(body) as unknown
        if (Array.isArray(content)) {
          entries.push({ role, content })
        } else if (role === 'tool' && content !== null && typeof content === 'object') {
          const payload = content as Record<string, unknown>
          if (Array.isArray(payload.content) && typeof payload.toolCallId === 'string' && typeof payload.isError === 'boolean') {
            entries.push({ role, content: payload.content, toolCallId: payload.toolCallId, isError: payload.isError })
          }
        }
      } catch { /* пропуск блоков, не относящихся к формату этого модуля */ }
      cursor = bodyEnd + MESSAGE_CLOSE.length
    }
  }
  return system === undefined ? { entries } : { system, entries }
}
