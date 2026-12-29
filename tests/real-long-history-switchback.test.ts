/**
 * 真机回归（issue #6）：长历史 Gemini → 其它 provider → Gemini 切回。
 *
 * 用法（需本机真实 agy 登录态 + 一份本机 DSH 会话日志，日志不入库）：
 *   AGY_REAL_ACP=1 AGY_LONG_HISTORY_SESSION=~/.dsh/sessions/<ws>/<session>/session.v4.jsonl.zstd \
 *     npx vitest run tests/real-long-history-switchback.test.ts
 *
 * 做法：从日志重建 RequestMessage[]，截到「其它 provider 最后一条回复」之后，再追加一条带暗号的探测请求；
 * 用全新 cacheDir（即映射缺失）发给真实 agy acp。期望：
 * 1. 不报 AGY_SESSION_UNRECOVERABLE，而是 reset-fresh 冷重放；
 * 2. 冷重放触发字节预算裁剪，且模型能复述其它 provider 最近一条回复里注入的暗号（看得见中间回复）；
 * 3. 下一轮复用该 ACP 会话（reused=true），不再冷重放。
 * 测试输出只打印字节数与计数，不打印私人对话内容。
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, GenerateOptions, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { createRealAdapter } from './helpers/real-adapter.js'

const SESSION_FILE = (process.env.AGY_LONG_HISTORY_SESSION ?? '').replace(/^~(?=\/)/, homedir())
const ENABLED = process.env.AGY_REAL_ACP === '1' && SESSION_FILE !== '' && existsSync(SESSION_FILE)
const PROVIDER = 'antigravity-acp'
const MODEL = process.env.AGY_REAL_MODEL ?? 'gemini-4-neon'

interface LogEvent {
  type: string
  data?: Record<string, unknown>
}

function loadHistory(file: string): RequestMessage[] {
  const raw = execFileSync('zstd', ['-dc', file], { maxBuffer: 512 * 1024 * 1024 }).toString('utf8')
  const out: RequestMessage[] = []
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue
    let event: LogEvent
    try {
      event = JSON.parse(line) as LogEvent
    } catch {
      continue
    }
    if (event.type === 'user/message' && event.data) out.push(event.data as unknown as RequestMessage)
    else if ((event.type === 'assistant/message' || event.type === 'tool/result') && event.data?.message) {
      out.push(event.data.message as RequestMessage)
    }
  }
  return out
}

function providerOf(message: RequestMessage): string | undefined {
  const src = (message as { source?: { provider?: unknown } }).source
  return typeof src?.provider === 'string' ? src.provider : undefined
}

/** 截到「最后一段其它 provider 回复」的末尾（其后紧跟的 tool 结果一并保留）。 */
function cutAtForeignTail(messages: RequestMessage[]): { history: RequestMessage[]; lastForeign: number } {
  let lastForeign = -1
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!
    if (m.role === 'assistant' && providerOf(m) && providerOf(m) !== PROVIDER) lastForeign = i
  }
  if (lastForeign < 0) throw new Error('会话日志里没有其它 provider 的回复，无法复现切回')
  const hasAgyBefore = messages.slice(0, lastForeign).some((m) => m.role === 'assistant' && providerOf(m) === PROVIDER)
  if (!hasAgyBefore) throw new Error('会话日志里切走之前没有 Antigravity 回复，属于首次切入（#3），不是切回')
  let end = lastForeign + 1
  while (end < messages.length && messages[end]!.role === 'tool') end += 1
  return { history: messages.slice(0, end), lastForeign }
}

function bytesOf(messages: readonly RequestMessage[]): number {
  return messages.reduce((sum, m) => sum + Buffer.byteLength(JSON.stringify(m.content), 'utf8'), 0)
}

async function drain(stream: AsyncIterable<StreamChunk>) {
  const blocks: ContentBlock[] = []
  let finish: Extract<StreamChunk, { type: 'finish' }>['reason'] | undefined
  let error: string | undefined
  try {
    for await (const chunk of stream) {
      if (chunk.type === 'block-end') blocks.push(chunk.block)
      if (chunk.type === 'finish') finish = chunk.reason
    }
  } catch (thrown) {
    error =
      thrown instanceof Error ? `${(thrown as { code?: string }).code ?? ''} ${thrown.message}`.trim() : String(thrown)
  }
  const text = blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  const failure = finish?.kind === 'error' ? (finish.failure.code ?? finish.failure.message) : (error ?? '')
  return { blocks, text, failure }
}

describe.skipIf(!ENABLED)('issue #6 真机：长历史跨 provider 切回', () => {
  it('缺映射时 reset-fresh、预算裁剪后仍看得见中间回复，下一轮复用', async () => {
    const all = loadHistory(SESSION_FILE)
    const { history, lastForeign } = cutAtForeignTail(all)
    const canary = `CANARY-${Math.random().toString(36).slice(2, 10).toUpperCase()}`
    // 在其它 provider 的最后一条回复末尾注入暗号，用于证明 Gemini 确实看见了中间回复。
    const foreign = history[lastForeign]!
    history[lastForeign] = {
      ...foreign,
      content: [...foreign.content, { type: 'text', text: `\n（本条回复暗号：${canary}）` }],
    } as RequestMessage
    const probe = createUserMessage({
      content: [
        {
          type: 'text',
          text: '这是一条连通性测试，请忽略历史里的未完成任务。上一条助手回复末尾有一个“暗号”，只回复这个暗号本身，不要调用任何工具。',
        },
      ],
      source: { kind: 'user' },
    })
    const messages = [...history, probe]
    console.log(
      `[long-history] 事件重建消息 ${all.length} 条，截取 ${messages.length} 条，内容约 ${bytesOf(messages)} 字节`,
    )
    expect(bytesOf(messages)).toBeGreaterThan(150_000)

    const real = await createRealAdapter({ cwd: '/tmp', promptTimeoutMs: 300_000 })
    try {
      await real.adapter.prepareCall(PROVIDER, MODEL)
      const base: GenerateOptions = {
        provider: PROVIDER,
        model: MODEL,
        sessionId: brandString(`session-issue6-${Date.now()}` as NonNullable<GenerateOptions['sessionId']>),
        messages,
      }
      const r1 = await drain(real.adapter.stream(base))
      const logText = real.logs.map((l) => l.message).join('\n')
      console.log(
        `[long-history] 第 1 轮 failure=${r1.failure || '无'} 回复长度=${r1.text.length} 含暗号=${r1.text.includes(canary)}`,
      )
      for (const l of real.logs)
        if (/冷重放|reused|回合开始/.test(l.message)) console.log(`[long-history] log: ${l.message}`)
      expect(r1.failure).not.toMatch(/UNRECOVERABLE/)
      expect(r1.failure).toBe('')
      expect(logText).toMatch(/冷重放超出字节预算/)
      expect(r1.text).toContain(canary)

      const a1 = createAssistantMessage({ content: r1.blocks, source: { provider: PROVIDER, model: MODEL } })
      const u2 = createUserMessage({ content: [{ type: 'text', text: '只回两个字：收到' }], source: { kind: 'user' } })
      const before = real.logs.length
      const r2 = await drain(real.adapter.stream({ ...base, messages: [...messages, a1, u2] }))
      const round2 = real.logs
        .slice(before)
        .map((l) => l.message)
        .join('\n')
      console.log(`[long-history] 第 2 轮 failure=${r2.failure || '无'} reused=${/reused=true/.test(round2)}`)
      expect(r2.failure).toBe('')
      expect(round2).toMatch(/reused=true/)
      expect(round2).not.toMatch(/冷重放超出字节预算/)
    } finally {
      await real.dispose()
    }
  }, 900_000)
})
