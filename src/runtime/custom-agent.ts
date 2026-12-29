/**
 * 插件托管的最小官方 CustomAgent 配置（agy 1.2.1+ / ACP 1.5+）。
 *
 * 背景（见 docs/claims.md #12、#43、#51、#54）：
 * - 官方 `agy acp` 默认 agent 暂不支持 `_meta.disableBuiltInTools`，会向每轮请求注入约 9,000 tokens
 *   的默认系统提示与 14+ 个内置原生工具（write_file/edit_file/run_command/search_web/swarm 等）；
 * - 通过在插件私有缓存目录下落盘声明 `excludeDefaultComponents: true` 的最小 `agent.md`，
 *   并以官方 `--add-dir <dir> --agent dsh-bridge` 启动 `agy acp`，可零侵入用户工作区地剔除
 *   全部默认提示段与写/执行/搜索/子智能体内置工具，仅保留 `read_file` 用于 Issue #13 场景回读
 *   `agy` 无条件落盘的 MCP 工具图片（`brain/<sessionId>/.system_generated/steps/<N>/media_*`）；
 * - 同时通过同目录 `hooks.json` 挂载官方 `PreToolUse` hook（`matcher: "read_file|view_file|generate_image"`）。
 *   其中原生 `read_file`/`view_file` 由 `MANAGED_READ_GATE_HOOK_SCRIPT` 门控：目标是当前会话自己的
 *   落盘工具图片或原生生成的图片（插件可能放行）时输出 `{"decision":"force_ask"}`，进入 ACP
 *   `session/request_permission` 交插件侧的路径守卫审决；包括 brain 内截断文本输出在内的其余原生读取
 *   直接输出 `{"decision":"deny", "reason": …}` 带内拒绝并指向随会话工具。原因见
 *   `docs/claims.md` #72、#79：被插件拒绝的权限请求会让 `agy` 立即取消整轮，模型没有机会改用其它工具，
 *   而带内拒绝只让这一次调用失败。钩子不会放行任何原本要交插件裁决的请求。
 * - 结合 `agy 1.5.27+` 对“无静态权限资源工具”生效的 `PreToolUse` 修复，额外为 `dsh-bridge`
 *   残余的 3 个内置工具（`manage_task` / `list_resources` / `read_resource`）挂载显式
 *   `{"decision":"deny"}` hook（上游 `CompileToolMatcher` 自动加 `\A(?:...)\z` 全串锚定，
 *   不会误伤 `mcp_dsh-tools_*` 桥工具）。
 */
import { lstatSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { OFFLOADED_MEDIA_REL_PATTERN, SAFE_GENERATED_IMAGE_FILENAME_PATTERN } from '../shared/media-patterns.js'
import { writeAtomicIfChanged } from '../storage/atomic-fs.js'
import { resolveCacheDir } from './binary.js'
import { HISTORY_BATCH_COUNT, HISTORY_HOOK_SCRIPT, HISTORY_TICKET_PREFIX } from './history-hook.js'

export const MANAGED_CUSTOM_AGENT_NAME = 'dsh-bridge'
export const MANAGED_CUSTOM_AGENT_DIRNAME = 'managed-agent'
/**
 * 托管 `PreToolUse` hook 超时上限（秒）。
 * `agy 1.5.25+` 起用户/工作区 `PreToolUse` hook 超时或异常将 fail-open 放行，
 * 放宽至 15 秒可在高负载/冷启动/杀软扫描抖动下避免误放行，正常执行仍为几十毫秒即返回。
 */
export const MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC = 15

export interface ManagedCustomAgentOptions {
  /** 是否在 `dsh-bridge` 中按需暴露原生 `generate_image`（Nano Banana）工具；默认 `false`。 */
  readonly enableNativeImageGeneration?: boolean
  /** Подключать восстановление истории через приватные билеты процесса ACP. */
  readonly enableHistoryInjection?: boolean
}

export function buildManagedCustomAgentMarkdown(options: ManagedCustomAgentOptions = {}): string {
  const tools = options.enableNativeImageGeneration === true ? ['read_file', 'generate_image'] : ['read_file']
  // #32/#33：只声明 Agent 配置。正文会被 agy 解析成系统提示段；会话说明原文统一由
  // transcript.ts 的 TOOL_POLICY_TEXT 发送，工具权限仍由白名单、Hook 和 ACP 审批控制。
  return [
    '---',
    `name: ${MANAGED_CUSTOM_AGENT_NAME}`,
    'description: Minimal DeepSeek Harness bridge agent with default prompt sections excluded and native tools strictly gated by PreToolUse hook',
    'mainAgent: true',
    'subagent: false',
    'excludeDefaultComponents: true',
    'inheritCustomizations: false',
    'inheritMcp: false',
    'tools:',
    ...tools.map((tool) => `  - ${tool}`),
    'hooks:',
    '  - ../../hooks.json',
    '---',
    '',
  ].join('\n')
}

export const MANAGED_CUSTOM_AGENT_MARKDOWN = buildManagedCustomAgentMarkdown()

/** 门控钩子带内拒绝的原生读文件工具（`view_file` 是 `read_file` 的调用别名）。 */
export const MANAGED_READ_GATE_TOOLS = ['read_file', 'view_file'] as const
/** 门控钩子读取目标路径的参数名，与 `src/session/media-path-guard.ts` 的字段表一致（由测试钉死，避免 runtime → session 依赖）。 */
export const MANAGED_READ_GATE_PATH_FIELDS = [
  'Path',
  'path',
  'file_path',
  'filePath',
  'AbsolutePath',
  'absolute_path',
] as const
/** 门控钩子等待 stdin 时预留的余量：必须早于 agy 的钩子超时作出决定，否则 agy 会按钩子失败 fail-open 放行。 */
export const MANAGED_READ_GATE_STDIN_MARGIN_MS = 5_000
/** deny 原因里指向的随会话 MCP 服务名，与 `BRIDGE_MCP_SERVER_NAME` 一致（由测试钉死）。 */
export const MANAGED_READ_GATE_BRIDGE_SERVER = 'dsh-tools'

/**
 * 生成落盘为 `hooks/force-ask.mjs` 的门控脚本。脚本在 agy 拉起的独立 node 进程里运行，必须自包含
 * （只用 Node 内置模块），下面几个事实在生成时内联，不靠运行时导入：
 * - `MANAGED_READ_GATE_TOOLS` / `MANAGED_READ_GATE_PATH_FIELDS`：拒绝范围与路径参数名；
 * - `MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC`：agy 的钩子超时，stdin 看门狗必须早于它；
 * - `MANAGED_READ_GATE_BRIDGE_SERVER`：deny 原因里指向的随会话工具。
 *
 * 脚本对 `agy` 载荷的读取保持宽容：认不出 `toolCall` 或路径参数时回落 `force_ask`（插件仍会按原逻辑拒绝）；
 * 认不出会话 id 时，任何 `brain/<id>/` 内符合两种图片白名单形状的路径都交插件裁决，其余路径照样 `deny`。
 */
export function buildManagedReadGateHookScript(): string {
  return String.raw`// dsh-bridge PreToolUse gate for native read_file / view_file (written by dsh-bundle-antigravity-acp).
//
// A native read that reaches session/request_permission and is refused by the DSH plugin ends the WHOLE
// turn: agy cancels the cascade as soon as a confirmation is denied, so the model never gets to redo the
// read with a session tool. An in-band deny only fails that one call and hands the model a reason it can act on.
//
// Verdicts:
// - the target has one of the two image shapes the plugin may allow inside the current conversation's own
//   brain/<conversationId>/ directory -> force_ask: the plugin stays the only authority;
// - any other native read -> deny, in-band, pointing at the session tool;
// - anything that cannot be decided (unreadable stdin, unknown payload shape, internal error) -> force_ask,
//   which is exactly what this hook did before.
//
// agy fails OPEN when a workspace hook crashes or times out, so this script always prints exactly one JSON
// decision and always exits 0. No code path here can print "allow". The script never touches the file system:
// a blocking stat or realpath on a stalled mount would outlast the hook timeout, and agy would then fail open.
import { isAbsolute, resolve } from 'node:path'

const ASK = '{"decision":"force_ask"}\n'
const NATIVE_READ_TOOLS = new Set(${JSON.stringify(MANAGED_READ_GATE_TOOLS)})
const PATH_FIELDS = ${JSON.stringify(MANAGED_READ_GATE_PATH_FIELDS)}
const ID_FIELDS = ['conversationId', 'sessionId', 'session_id']
const WIN_DRIVE_RE = /^[A-Za-z]:\//
const WIN_DRIVE_OR_ABS_RE = /^(?:[A-Za-z]:\/|\/)/
const CONTROL_CHARS_RE = /[\x00-\x1f]/
const OFFLOADED_MEDIA_REL_RE = new RegExp(${JSON.stringify(OFFLOADED_MEDIA_REL_PATTERN)}, 'i')
const GENERATED_IMAGE_REL_RE = new RegExp(${JSON.stringify(SAFE_GENERATED_IMAGE_FILENAME_PATTERN)}, 'i')
// agy aborts the hook after HOOK_TIMEOUT_MS and then fails open: decide well before that.
const HOOK_TIMEOUT_MS = ${MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC * 1000}
const STDIN_MARGIN_MS = ${MANAGED_READ_GATE_STDIN_MARGIN_MS}
const MAX_STDIN_CHARS = 1000000
// 测试用：把被兜底吞掉的内部异常写到 stderr，生产环境保持静默。
const DEBUG = process.env.DSH_READ_GATE_DEBUG === '1'
const BRIDGE_READ_TOOL = ${JSON.stringify(`mcp_${MANAGED_READ_GATE_BRIDGE_SERVER}_read`)}

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function report(error) {
    if (!DEBUG) return
    try {
        process.stderr.write(String(error && error.stack ? error.stack : error) + '\n')
    } catch {}
}
let emitted = false
function emit(text) {
    if (emitted) return
    emitted = true
    try {
        process.stdout.write(text)
    } catch (error) {
        report(error)
    }
}
function deny(toolName) {
    return JSON.stringify({
        decision: 'deny',
        reason:
            'The native tool "' + toolName + '" is disabled in the DeepSeek Harness integration. '
            + 'Only this native call is refused; the file itself is not off limits. '
            + 'Redo the same read with the session tool "read" of the ${MANAGED_READ_GATE_BRIDGE_SERVER} MCP server '
            + '(tool name ' + BRIDGE_READ_TOOL + ', or ' + BRIDGE_READ_TOOL.replace('_read', '_<hash>_read')
            + '; use the matching read_image tool for pictures), then carry on with the task.',
    }) + '\n'
}
function stripFileUrl(raw) {
    if (!/^file:\/\//i.test(raw)) return raw
    let out = raw.replace(/^file:\/\//i, '')
    if (/^localhost\//i.test(out)) out = out.slice('localhost'.length)
    // 查询与片段不属于路径：先切掉再解码，解码失败按判不定处理。
    out = out.split(/[?#]/)[0]
    // file:///C:/… 去掉协议后剩 /C:/…，盘符前多出的那个斜杠不是路径的一部分。
    out = out.replace(/^\/([A-Za-z]:\/)/, '$1')
    try {
        return decodeURIComponent(out)
    } catch {
        return undefined
    }
}
function posixOf(pathText) {
    return pathText.replace(/\\/g, '/')
}
function normalizeLexicalPosix(pathText) {
    const posix = posixOf(pathText)
    const prefix = posix.startsWith('//') ? '//' : posix.startsWith('/') ? '/' : ''
    const rest = prefix ? posix.slice(prefix.length) : posix
    const segments = rest.split('/').filter((segment) => segment !== '' && segment !== '.')
    return prefix + segments.join('/')
}
/** Windows 盘符路径不区分大小写，其余原样比较。 */
function pathKey(pathText) {
    return WIN_DRIVE_RE.test(pathText)
        ? (value) => value.toLowerCase()
        : (value) => value
}
/** 路径里所有 brain/<id>/ 段的 id，按出现顺序；id 后面必须还有路径段。按段扫描而不是用正则：相邻的 brain/x/brain/y/ 共用斜杠，正则会漏掉内层。 */
function brainDirIdsOf(pathText) {
    const key = pathKey(pathText)
    const segments = normalizeLexicalPosix(pathText).split('/')
    const ids = []
    for (let i = 0; i + 2 < segments.length; i += 1) {
        if (key(segments[i]) === 'brain' && segments[i + 1] !== '') ids.push(key(segments[i + 1]))
    }
    return ids
}
/** 拒绝含 .. 路径段的穿越拼法（与 media-path-guard.ts 的 hasUnsafePathSyntax 保持一致）。 */
function hasDotDotSegment(pathText) {
    return posixOf(pathText).split('/').some((segment) => segment === '..')
}
function normalizeComparable(pathText, cwd) {
    const posix = normalizeLexicalPosix(pathText)
    const isWin = WIN_DRIVE_RE.test(posix)
    let candidate = posix
    if (!isWin && !isAbsolute(pathText) && typeof cwd === 'string' && cwd !== '') {
        candidate = posixOf(resolve(cwd, pathText))
    } else if (WIN_DRIVE_OR_ABS_RE.test(posix)) {
        candidate = posix.replace(/\/+/g, '/')
    }
    if (candidate.length > 1) candidate = candidate.replace(/\/+$/, '')
    return isWin ? candidate.toLowerCase() : candidate
}
/** 载荷里的会话 id：显式字段优先（它们就是 brain 目录的名字）；都没有时才取 transcriptPath 里离文件最近的那个 brain/<id>/ 段。 */
function conversationIdsOf(input) {
    const ids = new Set()
    for (const field of ID_FIELDS) {
        const value = input[field]
        if (typeof value === 'string' && value.trim() !== '') ids.add(value.trim())
    }
    if (ids.size > 0) return [...ids]
    const envConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID
    if (typeof envConversationId === 'string' && envConversationId.trim() !== '') {
        ids.add(envConversationId.trim())
        return [...ids]
    }
    const transcriptPath = input.transcriptPath
    if (typeof transcriptPath === 'string') {
        const nested = brainDirIdsOf(transcriptPath)
        if (nested.length > 0) ids.add(nested[nested.length - 1])
    }
    return [...ids]
}
function isPluginReadableImageTail(tail) {
    return OFFLOADED_MEDIA_REL_RE.test(tail)
        || (GENERATED_IMAGE_REL_RE.test(tail) && !tail.includes('..'))
}
/**
 * 目标是否符合插件可能放行的两类会话图片路径。只看路径字符串：
 * - 任何含控制字符或 .. 段的路径直接返回 false（带内 deny，与 media-path-guard.ts 契约一致）；
 * - 载荷提供权威 artifactDirectoryPath（hooks.proto）时优先按精确目录前缀匹配，消除工作区伪造 brain/<id>/ 误命中；
 * - 否则按原样与按 cwd 规范化两种拼法扫描 brain/<id>/ 段。ids 为空时任意会话目录都算，交插件按会话锁裁决；
 * - brain 内 output.txt、transcript.jsonl 等非白名单文件不进入必然被拒的权限请求。
 */
function isPluginReadableImage(pathText, ids, cwd, artifactDir) {
    if (CONTROL_CHARS_RE.test(pathText) || hasDotDotSegment(pathText)) return false
    if (typeof artifactDir === 'string' && artifactDir.trim() !== '') {
        const trimmedDir = artifactDir.trim()
        if (!CONTROL_CHARS_RE.test(trimmedDir) && !hasDotDotSegment(trimmedDir)) {
            const dirKey = normalizeComparable(trimmedDir, undefined)
            const targetKey = normalizeComparable(pathText, cwd)
            const isWin = WIN_DRIVE_RE.test(posixOf(trimmedDir))
            const comparableTarget = isWin ? targetKey.toLowerCase() : targetKey
            const comparableDir = isWin ? dirKey.toLowerCase() : dirKey
            return comparableTarget.startsWith(comparableDir + '/')
                && isPluginReadableImageTail(comparableTarget.slice(comparableDir.length + 1))
        }
    }
    const candidates = [normalizeLexicalPosix(pathText)]
    const base = isAbsolute(pathText)
        ? pathText
        : typeof cwd === 'string' && cwd !== ''
          ? resolve(cwd, pathText)
          : undefined
    if (base !== undefined) candidates.push(posixOf(resolve(base)))
    const key = pathKey(pathText)
    const known = ids.map((id) => key(id))
    for (const candidate of candidates) {
        const segments = candidate.split('/')
        for (let i = 0; i + 2 < segments.length; i += 1) {
            if (key(segments[i]) !== 'brain' || segments[i + 1] === '') continue
            if (ids.length > 0 && !known.includes(key(segments[i + 1]))) continue
            if (isPluginReadableImageTail(segments.slice(i + 2).join('/'))) return true
        }
    }
    return false
}
/** 纯函数：agy 传给钩子的 JSON 文本 -> 要输出的决策文本。判不定的情形一律回落 force_ask。 */
function decide(raw) {
    let input
    try {
        input = JSON.parse(raw.replace(/^\uFEFF/, ''))
    } catch {
        return ASK
    }
    if (!isRecord(input)) return ASK
    const call = input.toolCall
    if (!isRecord(call)) return ASK
    const toolName = typeof call.name === 'string' ? call.name : ''
    // 只有读文件工具在这里拒绝；同一 matcher 里的其它工具（generate_image）与认不出名字的情形交插件裁决。
    if (!NATIVE_READ_TOOLS.has(toolName)) return ASK
    const args = call.args
    if (!isRecord(args)) return ASK
    const paths = PATH_FIELDS.map((field) => args[field]).filter((value) => typeof value === 'string' && value.trim() !== '')
    // 判不出要读哪个路径：不猜，交插件按原逻辑裁决（它会拒绝）。
    if (paths.length === 0) return ASK
    const ids = conversationIdsOf(input)
    const cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : undefined
    const artifactDir = typeof input.artifactDirectoryPath === 'string' && input.artifactDirectoryPath.trim() !== ''
        ? input.artifactDirectoryPath.trim()
        : undefined
    for (const rawPath of paths) {
        const stripped = stripFileUrl(rawPath.trim())
        if (stripped === undefined || !isPluginReadableImage(stripped, ids, cwd, artifactDir)) return deny(toolName)
    }
    return ASK
}
function decideSafe(raw) {
    try {
        return decide(raw)
    } catch (error) {
        report(error)
        return ASK
    }
}

let watchdog
let settled = false
function settle(verdict) {
    if (settled) return
    settled = true
    emit(verdict)
    try {
        clearTimeout(watchdog)
        // stdin 迟迟不关（没有 EOF）时主动放开，否则进程退不出去；已 EOF 时调用无副作用。
        process.stdin.destroy()
    } catch {}
}

let raw = ''
try {
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
        if (raw.length < MAX_STDIN_CHARS) raw += chunk
    })
    process.stdin.on('end', () => settle(decideSafe(raw)))
    process.stdin.on('error', () => settle(ASK))
    // 从 node 进程启动算起留出余量：拖过 agy 的钩子超时会被 agy 判为钩子失败并放行；
    // node 启动本身已经吃掉预算时不再等 stdin，立即回落。
    watchdog = setTimeout(
        () => settle(ASK),
        Math.max(0, HOOK_TIMEOUT_MS - STDIN_MARGIN_MS - process.uptime() * 1000),
    )
} catch (error) {
    report(error)
    settle(ASK)
}
`
}

/** 落盘为 `<cacheDir>/managed-agent/.agents/hooks/force-ask.mjs` 的门控脚本（见 `buildManagedReadGateHookScript`）。 */
export const MANAGED_READ_GATE_HOOK_SCRIPT = buildManagedReadGateHookScript()

export const MANAGED_DENY_NATIVE_HOOK_SCRIPT =
  'process.stdout.write(\'{"decision":"deny","reason":"Native agy tool is disabled in DSH; use DSH session tools instead."}\\n\')\n'

/**
 * 按目标平台安全引用可执行文件路径用于 hooks.json 的 Shell 命令：
 * - POSIX（非 win32）：单引号包裹并把内部 `'` 转义为 `'\''`，彻底阻断 `$`/反引号/`\`/空格展开；
 * - Windows（win32）：双引号包裹且不把普通路径分隔符 `\` 或 UNC `\\server\share\node.exe` 翻倍，
 *   仅去除控制字符并按 Windows 规则转义引号前及尾部的反斜杠。
 */
export function quoteShellExecutable(execPath: string, platform: NodeJS.Platform = process.platform): string {
  const sanitized = execPath.replace(/[\0\r\n]/g, '')
  if (platform === 'win32') {
    const escaped = sanitized.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
    return `"${escaped}"`
  }
  return `'${sanitized.replace(/'/g, "'\\''")}'`
}

// В отсутствие билетов достаточно ответа shell. Аргументы команд не зависят от содержимого события.
function buildHistoryHooks(quotedNode: string, platform: NodeJS.Platform) {
  const mask = `${HISTORY_TICKET_PREFIX}*.json`
  const hook = (stage: number | 'final') => ({
    type: 'command',
    command:
      platform === 'win32'
        ? `if not defined DSH_ACP_HISTORY_DIR (echo {}) else if exist "%DSH_ACP_HISTORY_DIR%\\${mask}" ` +
          `(set "ELECTRON_RUN_AS_NODE=1" && ${quotedNode} ".\\hooks\\history.mjs" ${stage}) else (echo {})`
        : `if [ -n "$DSH_ACP_HISTORY_DIR" ]; then for ticket in "$DSH_ACP_HISTORY_DIR"/${mask}; do ` +
          `[ -e "$ticket" ] || [ -L "$ticket" ] || continue; ` +
          `ELECTRON_RUN_AS_NODE=1 exec ${quotedNode} './hooks/history.mjs' ${stage}; ` +
          `done; fi; echo '{}'`,
    timeout: MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC,
  })
  // В отличие от PreToolUse эти события получают команды напрямую, без групп с matcher.
  return {
    SessionStart: Array.from({ length: HISTORY_BATCH_COUNT }, (_, index) => hook(index)),
    PreInvocation: [hook('final')],
  }
}

export function buildManagedHooksJson(
  nodeExecutable: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  options: ManagedCustomAgentOptions = {},
): string {
  const quotedNode = quoteShellExecutable(nodeExecutable, platform)
  const payload = {
    'dsh-read-gate': {
      PreToolUse: [
        {
          matcher: 'read_file|view_file|generate_image',
          hooks: [
            {
              type: 'command',
              command: `${quotedNode} ./hooks/force-ask.mjs`,
              timeout: MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC,
            },
          ],
        },
        {
          matcher: 'manage_task|list_resources|read_resource',
          hooks: [
            {
              type: 'command',
              command: `${quotedNode} ./hooks/deny-native.mjs`,
              timeout: MANAGED_PRE_TOOL_HOOK_TIMEOUT_SEC,
            },
          ],
        },
      ],
    },
    ...(options.enableHistoryInjection === true ? { 'dsh-history': buildHistoryHooks(quotedNode, platform) } : {}),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

// Внешние хуки agy могут пропускаться при ошибке. Проверяем локальные файлы до выдачи билета,
// даже если управляемый процесс был запущен задолго до восстановления.
export function historyHooksIntact(root: string): boolean {
  const dir = join(root, '.agents')
  const hooks = join(dir, 'hooks')
  const matches = (file: string, expected: string) => {
    const stat = lstatSync(file)
    return (
      stat.isFile() &&
      stat.nlink === 1 &&
      stat.size === Buffer.byteLength(expected) &&
      readFileSync(file, 'utf8') === expected
    )
  }
  try {
    return (
      [root, dir, hooks].every((path) => lstatSync(path).isDirectory()) &&
      matches(join(dir, 'hooks.json'), buildManagedHooksJson(undefined, undefined, { enableHistoryInjection: true })) &&
      matches(join(hooks, 'history.mjs'), HISTORY_HOOK_SCRIPT)
    )
  } catch {
    return false
  }
}

export interface ManagedCustomAgentProfile {
  /** 传给 `agy acp --add-dir` 的插件托管根目录（绝不落盘到用户项目目录）。 */
  readonly rootDir: string
  /** 传给 `agy acp --agent` 的自定义 Agent 名称。 */
  readonly agentName: string
  /** 实际落盘的 `agent.md` 绝对路径。 */
  readonly agentFile: string
  /** 实际落盘的 `hooks.json` 绝对路径。 */
  readonly hooksFile: string
  /** 实际落盘的 `force-ask.mjs` 绝对路径。 */
  readonly hookScriptFile: string
  /** 实际落盘的 `deny-native.mjs` 绝对路径。 */
  readonly denyHookScriptFile: string
}

/**
 * 幂等准备插件托管的最小 `agent.md` 与 `PreToolUse` 门控钩子（`force-ask.mjs` / `deny-native.mjs`）：
 * - 位于 `<cacheDir>/managed-agent/.agents/` 下（目录权限 0700）；
 * - 若内容已一致则跳过写入，避免多余磁盘 I/O 与 mtime 抖动。
 */
export async function ensureManagedCustomAgent(
  cacheDir: string = resolveCacheDir(),
  nodeExecutable: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
  options: ManagedCustomAgentOptions = {},
): Promise<ManagedCustomAgentProfile> {
  const rootDir = join(cacheDir, MANAGED_CUSTOM_AGENT_DIRNAME)
  const dotAgentsDir = join(rootDir, '.agents')
  const agentDir = join(dotAgentsDir, 'agents', MANAGED_CUSTOM_AGENT_NAME)
  const hooksDir = join(dotAgentsDir, 'hooks')
  const agentFile = join(agentDir, 'agent.md')
  const hooksFile = join(dotAgentsDir, 'hooks.json')
  const hookScriptFile = join(hooksDir, 'force-ask.mjs')
  const denyHookScriptFile = join(hooksDir, 'deny-native.mjs')

  await mkdir(agentDir, { recursive: true, mode: 0o700 })
  await mkdir(hooksDir, { recursive: true, mode: 0o700 })
  await writeAtomicIfChanged(hookScriptFile, MANAGED_READ_GATE_HOOK_SCRIPT, 0o600)
  await writeAtomicIfChanged(denyHookScriptFile, MANAGED_DENY_NATIVE_HOOK_SCRIPT, 0o600)
  if (options.enableHistoryInjection === true) {
    await writeAtomicIfChanged(join(hooksDir, 'history.mjs'), HISTORY_HOOK_SCRIPT, 0o600)
  }
  await writeAtomicIfChanged(hooksFile, buildManagedHooksJson(nodeExecutable, platform, options), 0o600)
  await writeAtomicIfChanged(agentFile, buildManagedCustomAgentMarkdown(options), 0o600)

  return {
    rootDir,
    agentName: MANAGED_CUSTOM_AGENT_NAME,
    agentFile,
    hooksFile,
    hookScriptFile,
    denyHookScriptFile,
  }
}
