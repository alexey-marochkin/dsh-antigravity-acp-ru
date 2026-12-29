/**
 * 共享强类型 Session 测试 Builders 与夹具（供 `session-continuity`、`session-turns`、`session-model-recovery` 共用）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { ContentBlock, GenerateOptions as LlmGenerateOptions } from '@deepseek-ai/dsh-llm'
import type { AgentLink } from '../../src/protocol/agent-link.js'
import type { AntigravityAcpAdapter } from '../../src/session/adapter.js'
import type { SessionMapEntry } from '../../src/session/session-store.js'
import { createFileSessionStore } from '../../src/session/session-store.js'

export type GenerateOptions = LlmGenerateOptions<string>

export function createTempDirTracker() {
  const dirs: string[] = []
  return {
    create(prefix = 'agy-test-'): string {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
    track(dir: string): string {
      dirs.push(dir)
      return dir
    },
    cleanup(): void {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

export async function seedSessionMap(dir: string, entries: Record<string, SessionMapEntry>): Promise<void> {
  const store = createFileSessionStore(dir)
  for (const [key, value] of Object.entries(entries)) store.set(key, value)
  await store.close()
}

export function configOptionsFor(
  modelId: string,
  effort: 'low' | 'medium' | 'high' | 'xhigh',
  efforts: Array<{ value: string; name: string }> = [
    { value: 'low', name: 'Low' },
    { value: 'medium', name: 'Medium' },
    { value: 'high', name: 'High' },
  ],
): SessionConfigOption[] {
  return [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: modelId,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
        { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      ],
    },
    {
      type: 'select',
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      currentValue: effort,
      options: efforts,
    },
  ]
}

export async function collectAdapterStream(
  adapter: AntigravityAcpAdapter,
  options: GenerateOptions,
): Promise<{ blocks: ContentBlock[]; text: string; finishKind: string }> {
  const blocks: ContentBlock[] = []
  let text = ''
  let finishKind = ''
  for await (const chunk of adapter.stream(options)) {
    if (chunk.type === 'block-end') {
      blocks.push(chunk.block)
      if (chunk.block.type === 'text') text += chunk.block.text
    }
    if (chunk.type === 'finish') finishKind = chunk.reason.kind
  }
  return { blocks, text, finishKind }
}

/** 创建带合理默认值的 `AgentLink` 强类型测试桩，消除测试中大段重复样板。 */
export function createMockAgentLink(overrides: Record<string, unknown> = {}): AgentLink {
  const base = {
    closed: false,
    initializeResponse: { agentCapabilities: { promptCapabilities: { image: false } } },
    supportsSystemPromptAppend: () => false,
    supportsResumeSession: () => true,
    supportsForkSession: () => false,
    newSession: async () => ({ sessionId: 'acp-mock-1', configOptions: configOptionsFor('gemini-4-neon', 'medium') }),
    resumeSession: async (p: { sessionId: string }) => ({
      sessionId: p.sessionId,
      configOptions: configOptionsFor('gemini-4-neon', 'medium'),
    }),
    forkSession: async () => ({ sessionId: 'acp-fork-1', configOptions: configOptionsFor('gemini-4-neon', 'medium') }),
    setConfigOption: async () => ({ configOptions: configOptionsFor('gemini-4-neon', 'medium') }),
    setMode: async () => ({}),
    closeSession: async () => undefined,
    cancel: async () => undefined,
    prompt: async () => ({ stopReason: 'end_turn' as const }),
    close: async () => undefined,
  }
  return Object.assign(base, overrides) as unknown as AgentLink
}
