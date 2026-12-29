/**
 * 托管 `read_file|view_file|generate_image` PreToolUse 门控钩子（落盘为 `hooks/force-ask.mjs`）的回归。
 *
 * 背景（docs/claims.md #72、#79）：被插件拒绝的 `session/request_permission` 会让 agy 立即取消整轮，模型没有
 * 机会改用随会话工具；带内 deny 只让这一次调用失败。钩子因此把「插件绝不可能放行」的原生读取直接 deny，
 * 包括会话 brain 目录内被截断工具输出的 output.txt；只有当前会话的落盘/生成图片、`generate_image`、
 * 判不出 `toolCall` 或路径参数的载荷仍 force_ask 交插件裁决。
 *
 * 用例把生成的脚本写到临时目录、用真实的 node 子进程跑：断言决策、只输出一个 JSON 对象、退出码 0，
 * 以及任何输入都不会得到 allow。脚本会把内部异常兜底成 force_ask，所以每个用例都打开
 * `DSH_READ_GATE_DEBUG=1` 并断言 stderr 为空——没有哪条判定是靠兜底蒙对的。
 * stdin 不关闭时必须在 agy 的钩子超时之前回落 force_ask（拖过超时会被 agy 判为钩子失败并 fail-open 放行）。
 * 脚本只看路径字符串、不做任何文件系统访问：同步 stat/realpath 在挂起的挂载上会拖过钩子超时。
 * 最后钉死脚本内联的事实与权威常量一致。
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { BRIDGE_MCP_SERVER_NAME } from '../src/bridge/mcp-types.js'
import {
  ensureManagedCustomAgent,
  MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC,
  MANAGED_READ_GATE_BRIDGE_SERVER,
  MANAGED_READ_GATE_HOOK_SCRIPT,
  MANAGED_READ_GATE_PATH_FIELDS,
  MANAGED_READ_GATE_STDIN_MARGIN_MS,
  MANAGED_READ_GATE_TOOLS,
} from '../src/runtime/custom-agent.js'
import { MEDIA_PATH_FIELDS, NATIVE_MEDIA_READ_TOOLS } from '../src/session/media-path-guard.js'
import { OFFLOADED_MEDIA_REL_PATTERN, SAFE_GENERATED_IMAGE_FILENAME_PATTERN } from '../src/shared/media-patterns.js'
import { linkTestDirectory, linkTestFile } from './helpers/link-test-file.js'

const CONVERSATION = '23878ef7-247a-4a99-a3eb-dd8b049c2793'
const OTHER_CONVERSATION = 'd4032a34-52d4-43e1-ac73-391924fb8f33'
const UNKNOWN_CONVERSATION = '00000000-0000-4000-8000-000000000000'
const BRAIN_HOME = '/home/u/.gemini/antigravity-cli/brain'
const HOOK_TIMEOUT_MS = MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC * 1000
const DECIDE_BUDGET_MS = HOOK_TIMEOUT_MS - MANAGED_READ_GATE_STDIN_MARGIN_MS
const SPAWNING_TEST_TIMEOUT_MS = 60_000
// Для file:/// и подстановок /steps/ в синтетических путях нужны прямые слеши и на Windows.
const OWN_MEDIA = posix.join(BRAIN_HOME, CONVERSATION, '.system_generated', 'steps', '3', 'media_0.png')
const OWN_OUTPUT = posix.join(BRAIN_HOME, CONVERSATION, '.system_generated', 'steps', '6', 'output.txt')
const HOOK_ENV: NodeJS.ProcessEnv = { ...process.env, DSH_READ_GATE_DEBUG: '1' }
delete HOOK_ENV.ANTIGRAVITY_CONVERSATION_ID

const tempDirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const hookDir = tempDir('agy-read-gate-hook-')
const scriptFile = join(hookDir, 'force-ask.mjs')
writeFileSync(scriptFile, MANAGED_READ_GATE_HOOK_SCRIPT)
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 真实落盘的目录：一个字面路径里没有 brain 字样的别名，以及 brain 目录内一个指向目录外的软链接。 */
const realRoot = tempDir('agy-read-gate-real-')
const realMediaDir = join(realRoot, 'brain', CONVERSATION, '.system_generated', 'steps', '3')
mkdirSync(realMediaDir, { recursive: true })
writeFileSync(join(realMediaDir, 'media_0.png'), 'not-really-a-png')
const outsideFile = join(tempDir('agy-read-gate-out-'), 'escape.png')
writeFileSync(outsideFile, 'outside')
const escapeBrain = join(realRoot, 'escape', 'brain')
mkdirSync(escapeBrain, { recursive: true })
const escapingLink = linkTestFile(outsideFile, join(escapeBrain, CONVERSATION))
const aliasRoot = tempDir('agy-read-gate-alias-')
linkTestDirectory(join(realRoot, 'brain', CONVERSATION), join(aliasRoot, 'shots'))
const aliasMedia = join(aliasRoot, 'shots', '.system_generated', 'steps', '3', 'media_0.png')

interface HookRun {
  decision: string | undefined
  reason: string | undefined
  exitCode: number | null
  stdout: string
  stderr: string
  singleObject: boolean
  ms: number
}

function runHook(input: string, extraEnv?: Record<string, string>): HookRun {
  const started = Date.now()
  const result = spawnSync(process.execPath, [scriptFile], {
    input,
    encoding: 'utf8',
    timeout: 60_000,
    env: extraEnv ? { ...HOOK_ENV, ...extraEnv } : HOOK_ENV,
  })
  const ms = Date.now() - started
  let parsed: unknown
  let singleObject = false
  try {
    parsed = JSON.parse(result.stdout ?? '')
    singleObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    singleObject = false
  }
  const record = singleObject ? (parsed as { decision?: string; reason?: string }) : undefined
  return {
    decision: record?.decision,
    reason: record?.reason,
    exitCode: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    singleObject,
    ms,
  }
}

/** agy 传给 PreToolUse 钩子的载荷形状（公共字段 + toolCall），字段名取自 agy 1.5.32/1.6.1 的真实载荷。 */
function payload(toolCall: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    conversationId: CONVERSATION,
    cwd: '/home/u/proj',
    hookEventName: 'PreToolUse',
    workspacePaths: ['/home/u/proj'],
    transcriptPath: join(BRAIN_HOME, CONVERSATION, '.system_generated', 'logs', 'transcript.jsonl'),
    stepIdx: 4,
    toolCall,
    ...extra,
  })
}

const call = (name: unknown, args: unknown) => ({ id: 'toolu_01', name, args })
const ownBrain = (...segments: string[]) => join(BRAIN_HOME, CONVERSATION, ...segments)
const otherBrain = (...segments: string[]) => join(BRAIN_HOME, OTHER_CONVERSATION, ...segments)

function expectWellFormed(run: HookRun, label: string, decision: 'deny' | 'force_ask'): void {
  expect(run.decision, label).toBe(decision)
  expect(run.singleObject && run.exitCode === 0, `${label}: exactly one JSON object and exit 0`).toBe(true)
  expect(run.stderr, `${label}: no swallowed internal error`).toBe('')
  expect(run.ms, `${label}: decides well before the agy hook timeout`).toBeLessThan(DECIDE_BUDGET_MS)
}

const denyCases: Array<[string, string, string]> = [
  ['read_file on a workspace file', payload(call('read_file', { Path: '/home/u/proj/src/a.ts' })), 'read_file'],
  ['view_file with file_path', payload(call('view_file', { file_path: '/home/u/proj/src/a.ts' })), 'view_file'],
  [
    'read_file with a file:// workspace URL',
    payload(call('read_file', { Path: 'file:///home/u/proj/src/a.ts' })),
    'read_file',
  ],
  ['a relative path outside every brain directory', payload(call('read_file', { Path: 'src/a.ts' })), 'read_file'],
  [
    'another conversation’s offloaded media',
    payload(call('read_file', { Path: otherBrain('.system_generated', 'steps', '3', 'media_0.png') })),
    'read_file',
  ],
  [
    'a brain directory that is neither the explicit conversationId nor the transcriptPath session',
    payload(call('read_file', { Path: join(BRAIN_HOME, UNKNOWN_CONVERSATION, 'media_0.png') })),
    'read_file',
  ],
  ['a path containing a control character', payload(call('read_file', { Path: `${OWN_MEDIA}\u0007` })), 'read_file'],
  [
    'two path fields where only one is inside the conversation brain directory',
    payload(call('read_file', { Path: OWN_MEDIA, path: '/home/u/proj/a.ts' })),
    'read_file',
  ],
  ['a workspace file after a UTF-8 BOM', `﻿${payload(call('read_file', { Path: '/home/u/proj/a.ts' }))}`, 'read_file'],
  [
    'a workspace file when the payload carries no conversation id at all: nothing changes for paths outside brain directories',
    payload(call('read_file', { Path: '/home/u/proj/a.ts' }), { conversationId: undefined, transcriptPath: undefined }),
    'read_file',
  ],
  [
    'a file URL whose percent-encoding is malformed',
    payload(call('read_file', { Path: 'file:///home/u/proj/%E0%A4%A' })),
    'read_file',
  ],
  [
    'a symlink alias whose literal path has no brain segment: the hook does not follow symlinks',
    payload(call('view_file', { Path: aliasMedia })),
    'view_file',
  ],
  [
    'another conversation’s media when the only session id comes from transcriptPath',
    payload(call('read_file', { Path: otherBrain('media_0.png') }), { conversationId: undefined }),
    'read_file',
  ],
  [
    'a dot-dot traversal escaping the current conversation brain directory',
    payload(call('read_file', { Path: `${join(BRAIN_HOME, CONVERSATION)}/../../../../etc/passwd` })),
    'read_file',
  ],
  [
    'a workspace path containing a fake brain/<conversationId>/ segment when authoritative artifactDirectoryPath is provided',
    payload(call('read_file', { Path: `/home/u/proj/brain/${CONVERSATION}/cat.png` }), {
      artifactDirectoryPath: join(BRAIN_HOME, CONVERSATION),
    }),
    'read_file',
  ],
  [
    'a relative path inside a fake brain/<conversationId>/ subdir when artifactDirectoryPath points to the real brain dir',
    payload(call('read_file', { Path: `brain/${CONVERSATION}/cat.png` }), {
      artifactDirectoryPath: join(BRAIN_HOME, CONVERSATION),
    }),
    'read_file',
  ],
  [
    'the agy-offloaded text output from the 2026-12-23 Opus incident: must not enter the permission dead end',
    payload(call('read_file', { Path: OWN_OUTPUT })),
    'read_file',
  ],
  [
    'the same offloaded output as a file:// URL',
    payload(call('read_file', { Path: `file://${OWN_OUTPUT}` })),
    'read_file',
  ],
  [
    'the same offloaded output when authoritative artifactDirectoryPath is present',
    payload(call('read_file', { Path: OWN_OUTPUT }), { artifactDirectoryPath: join(BRAIN_HOME, CONVERSATION) }),
    'read_file',
  ],
  [
    'a transcript inside the current conversation brain directory: the plugin can never allow it',
    payload(call('read_file', { Path: ownBrain('.system_generated', 'logs', 'transcript.jsonl') })),
    'read_file',
  ],
  [
    'a non-media image-named file outside the two native-image whitelist shapes',
    payload(call('read_file', { Path: ownBrain('.system_generated', 'logs', 'frame.png') })),
    'read_file',
  ],
  [
    'a workspace path that merely contains a brain-like directory and is not a readable native image',
    payload(call('read_file', { Path: `/home/u/proj/brain/${CONVERSATION}/notes.md` })),
    'read_file',
  ],
]

const askCases: Array<[string, string]> = [
  ['empty stdin', ''],
  ['stdin that is not JSON', 'not json at all'],
  ['a JSON array at the root', '[]'],
  ['a payload without toolCall', '{}'],
  ['toolCall without args', '{"toolCall":{"name":"read_file"}}'],
  ['args whose keys are not path fields', payload(call('read_file', { target: '/home/u/proj/a.ts' }))],
  [
    'generate_image, which shares the same matcher',
    payload(call('generate_image', { Prompt: 'a cat', ImageName: 'cat' })),
  ],
  [
    'generate_image even when it carries a path-like argument: never denied here',
    payload(call('generate_image', { Prompt: 'a cat', ImageName: 'cat', Path: '/home/u/proj/a.ts' })),
  ],
  ['toolCall without a name', payload(call(undefined, { Path: '/home/u/proj/a.ts' }))],
  ['offloaded media of the current conversation', payload(call('read_file', { Path: OWN_MEDIA }))],
  [
    'offloaded media of the current conversation as a file:// URL',
    payload(call('read_file', { Path: `file://${OWN_MEDIA}` })),
  ],
  [
    'offloaded media as a file:// URL with a query or fragment appended',
    payload(call('read_file', { Path: `file://${OWN_MEDIA}?download=1#frag` })),
  ],
  [
    'an image generated by the current conversation',
    payload(call('read_file', { Path: ownBrain('cat_1734500000.png') })),
  ],
  [
    'a symlink inside the conversation brain directory that points outside it: the plugin’s realpath check refuses it',
    payload(call('read_file', { Path: escapingLink })),
  ],
  [
    'a relative path resolved against cwd inside the current conversation brain directory',
    payload(call('read_file', { Path: 'media_0.png' }), { cwd: realMediaDir }),
  ],
  [
    'a Windows file URL whose drive letter and session id differ only by case',
    payload(call('read_file', { Path: `file:///C:/u/brain/${CONVERSATION.toUpperCase()}/cat.png` })),
  ],
  [
    'a brain directory when the payload carries no conversation id at all',
    payload(call('read_file', { Path: otherBrain('media_0.png') }), {
      conversationId: undefined,
      transcriptPath: undefined,
    }),
  ],
  [
    'the session id taken from the brain/<id>/ segment nearest the transcript file when no explicit id exists',
    payload(call('read_file', { Path: OWN_MEDIA }), {
      conversationId: undefined,
      transcriptPath: join(
        '/x/brain',
        OTHER_CONVERSATION,
        'brain',
        CONVERSATION,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
    }),
  ],
  [
    'own offloaded media matched via authoritative artifactDirectoryPath',
    payload(call('read_file', { Path: OWN_MEDIA }), {
      artifactDirectoryPath: join(BRAIN_HOME, CONVERSATION),
    }),
  ],
  [
    'own offloaded media containing single-dot path segments',
    payload(call('read_file', { Path: OWN_MEDIA.replace('/steps/', '/steps/./') })),
  ],
  [
    'own offloaded media containing duplicate slashes without artifactDirectoryPath',
    payload(call('read_file', { Path: OWN_MEDIA.replace('/steps/', '//steps//') })),
  ],
  [
    'Windows generated image path containing duplicate backslashes without artifactDirectoryPath',
    payload(call('read_file', { Path: `C:\\u\\brain\\${CONVERSATION}\\\\cat.png` })),
  ],
  [
    'own generated image containing a single-dot path segment with authoritative artifactDirectoryPath',
    payload(call('read_file', { Path: `${join(BRAIN_HOME, CONVERSATION)}/./cat.png` }), {
      artifactDirectoryPath: join(BRAIN_HOME, CONVERSATION),
    }),
  ],
  [
    'a Windows file URL matched case-insensitively via authoritative artifactDirectoryPath',
    payload(call('read_file', { Path: `file:///C:/u/brain/${CONVERSATION.toUpperCase()}/cat.png` }), {
      artifactDirectoryPath: `c:\\u\\brain\\${CONVERSATION}`,
    }),
  ],
]

describe('managed read gate hook (hooks/force-ask.mjs)', () => {
  it(
    'denies native reads the plugin cannot allow, including offloaded text, and names the session tool',
    () => {
      for (const [label, input, tool] of denyCases) {
        const run = runHook(input)
        expectWellFormed(run, label, 'deny')
        expect(run.reason, label).toContain(`The native tool "${tool}"`)
        expect(run.reason, label).toContain(`mcp_${BRIDGE_MCP_SERVER_NAME}_read`)
      }
    },
    SPAWNING_TEST_TIMEOUT_MS,
  )

  it('uses ANTIGRAVITY_CONVERSATION_ID env fallback when explicit payload IDs are absent', () => {
    const input = payload(call('read_file', { Path: otherBrain('media_0.png') }), {
      conversationId: undefined,
      transcriptPath: undefined,
    })
    const denied = runHook(input, { ANTIGRAVITY_CONVERSATION_ID: CONVERSATION })
    expectWellFormed(denied, 'env conversation id rejects other session', 'deny')
    const asked = runHook(input, { ANTIGRAVITY_CONVERSATION_ID: OTHER_CONVERSATION })
    expectWellFormed(asked, 'env conversation id keeps own session as force_ask', 'force_ask')
  })

  it(
    'keeps force_ask for everything the plugin may still allow and for payloads it cannot judge',
    () => {
      for (const [label, input] of askCases) {
        const run = runHook(input)
        expectWellFormed(run, label, 'force_ask')
        expect(run.stdout, label).toBe('{"decision":"force_ask"}\n')
      }
    },
    SPAWNING_TEST_TIMEOUT_MS,
  )

  it(
    'falls back to force_ask before the agy hook timeout when stdin never closes',
    async () => {
      const started = Date.now()
      const child = spawn(process.execPath, [scriptFile], { stdio: ['pipe', 'pipe', 'pipe'], env: HOOK_ENV })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      const outcome = await new Promise<{ code: number | null; ms: number }>((resolve) => {
        const killer = setTimeout(() => {
          child.kill('SIGKILL')
          resolve({ code: null, ms: Date.now() - started })
        }, HOOK_TIMEOUT_MS + 3_000)
        child.once('exit', (code) => {
          clearTimeout(killer)
          resolve({ code, ms: Date.now() - started })
        })
      })
      expect(stderr).toBe('')
      expect(JSON.parse(stdout)).toEqual({ decision: 'force_ask' })
      expect(outcome.code).toBe(0)
      expect(outcome.ms).toBeLessThan(HOOK_TIMEOUT_MS)
    },
    HOOK_TIMEOUT_MS + 10_000,
  )

  it('inlines the same vocabulary as media-path-guard and the real bridge server name, and stays off the file system', () => {
    expect([...MANAGED_READ_GATE_TOOLS]).toEqual([...NATIVE_MEDIA_READ_TOOLS])
    expect(MANAGED_READ_GATE_PATH_FIELDS).toEqual(MEDIA_PATH_FIELDS)
    expect(MANAGED_READ_GATE_HOOK_SCRIPT).toContain(`new Set(${JSON.stringify(MANAGED_READ_GATE_TOOLS)})`)
    expect(MANAGED_READ_GATE_HOOK_SCRIPT).toContain(JSON.stringify(MANAGED_READ_GATE_PATH_FIELDS))
    expect(MANAGED_READ_GATE_HOOK_SCRIPT).toContain(JSON.stringify(OFFLOADED_MEDIA_REL_PATTERN))
    expect(MANAGED_READ_GATE_HOOK_SCRIPT).toContain(JSON.stringify(SAFE_GENERATED_IMAGE_FILENAME_PATTERN))
    expect(MANAGED_READ_GATE_HOOK_SCRIPT).toContain(`const HOOK_TIMEOUT_MS = ${HOOK_TIMEOUT_MS}`)
    expect(MANAGED_READ_GATE_HOOK_SCRIPT).toContain(`mcp_${BRIDGE_MCP_SERVER_NAME}_read`)
    expect(MANAGED_READ_GATE_BRIDGE_SERVER).toBe(BRIDGE_MCP_SERVER_NAME)
    // 只导入 node:path：同步文件系统调用在挂起的挂载上会拖过 agy 的钩子超时，而超时是 fail-open。
    expect([...MANAGED_READ_GATE_HOOK_SCRIPT.matchAll(/^import .* from '(node:[a-z]+)'/gm)].map((m) => m[1])).toEqual([
      'node:path',
    ])
    // 脚本里只会写出 deny 与 force_ask 两种决策。
    expect(MANAGED_READ_GATE_HOOK_SCRIPT).toContain('{"decision":"force_ask"}')
    expect(MANAGED_READ_GATE_HOOK_SCRIPT).not.toMatch(/decision["']?\s*[:=]\s*["']allow/)
  })

  it('ensureManagedCustomAgent writes the gate byte-for-byte and keeps the hooks.json routing unchanged', async () => {
    const cacheDir = tempDir('agy-read-gate-cache-')
    const managed = await ensureManagedCustomAgent(cacheDir, '/usr/bin/node', 'linux')
    expect(readFileSync(managed.hookScriptFile, 'utf8')).toBe(MANAGED_READ_GATE_HOOK_SCRIPT)
    const hooks = JSON.parse(readFileSync(managed.hooksFile, 'utf8')) as {
      'dsh-read-gate': {
        PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string; timeout: number }> }>
      }
    }
    const [readGate, denyNative] = hooks['dsh-read-gate'].PreToolUse
    expect(readGate?.matcher.split('|')).toEqual(['read_file', 'view_file', 'generate_image'])
    expect(readGate?.hooks[0]?.command).toBe(`'/usr/bin/node' ./hooks/force-ask.mjs`)
    expect(readGate?.hooks[0]?.timeout).toBe(MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC)
    expect(denyNative?.hooks[0]?.command).toBe(`'/usr/bin/node' ./hooks/deny-native.mjs`)
  })
})
