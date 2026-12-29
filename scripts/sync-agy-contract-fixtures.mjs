#!/usr/bin/env node
/**
 * 从本机反编译目录（`/root/re/agy/current`）与本机真实 `agy` 二进制（零网络 / 零 token）
 * 自动采集并生成带 SHA-256 完整性签名的真实契约快照：
 *   `tests/contracts/fixtures/agy-contract-snapshot.json`
 *
 * 严禁手工编辑快照 JSON；上游升级后请重新运行 `npm run contract:sync`。
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RE_DIR = process.env.AGY_RE_DIR?.trim() || '/root/re/agy/current'
const AGY_BIN = process.env.AGY_CLI_BIN?.trim() || '/root/.local/bin/agy'
const OUTPUT_PATH = join(REPO_ROOT, 'tests', 'contracts', 'fixtures', 'agy-contract-snapshot.json')

/** 递归规范化键顺序，保证 SHA-256 完整性签名跨平台、跨运行完全稳定。 */
export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

export function computeContentSha256(snapshot) {
  return createHash('sha256').update(canonicalJson(snapshot), 'utf8').digest('hex')
}

/** 从 `agy ... --help` 输出提取所有 `--flag` / `-x` 标志名。 */
export function parseHelpFlags(helpText) {
  const flags = new Set()
  for (const line of helpText.split(/\r?\n/)) {
    const match = /^\s+(--?[a-zA-Z0-9][a-zA-Z0-9_-]*)\b/.exec(line)
    if (match?.[1]) flags.add(match[1])
  }
  return [...flags].sort()
}

/** 从 `Usage of agy` / `Available subcommands:` 段提取子命令名。 */
export function parseHelpSubcommands(helpText) {
  const commands = new Set()
  let inSection = false
  for (const line of helpText.split(/\r?\n/)) {
    if (/^Available subcommands:/i.test(line.trim())) {
      inSection = true
      continue
    }
    if (!inSection) continue
    if (!line.trim()) {
      if (commands.size > 0) break
      continue
    }
    const match = /^\s{2,}([a-zA-Z0-9][a-zA-Z0-9_-]*)\s{2,}/.exec(line)
    if (match?.[1]) commands.add(match[1])
  }
  return [...commands].sort()
}

/** 从 `--effort (...)` 说明行提取枚举值。 */
function parseEffortValues(helpText) {
  const match = /--effort\b[^(]*\(([a-z0-9|_-]+)\)/i.exec(helpText)
  if (!match?.[1]) return []
  return match[1]
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 从 `--mode (...)` 说明行提取枚举值。 */
function parseModeValues(helpText) {
  const match = /--mode\b[^(]*\(([^)]+)\)/i.exec(helpText)
  if (!match?.[1]) return []
  return match[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function runAgyHelp(args) {
  const res = spawnSync(AGY_BIN, args, {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '/tmp',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP: 'true',
    },
  })
  if (res.error) throw res.error
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim()
  if (!combined) {
    throw new Error(`agy ${args.join(' ')} 未产生任何输出 (exit=${String(res.status)})`)
  }
  return combined
}

/** 零 token / 零网络执行 `agy acp` `initialize` 握手，采集真实协议响应。 */
function probeAcpInitialize() {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(AGY_BIN, ['acp', '--disable-telemetry', '--include-default-customizations=false'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '/tmp',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP: 'true',
      },
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    const rl = readline.createInterface({ input: child.stdout })
    const timer = setTimeout(() => {
      rl.close()
      child.kill('SIGKILL')
      rejectPromise(new Error(`agy acp initialize timed out: ${stderr.slice(-300)}`))
    }, 15_000)
    rl.on('line', (line) => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return
      }
      if (msg?.id !== 1) return
      clearTimeout(timer)
      rl.close()
      child.kill('SIGTERM')
      if (msg.error) {
        rejectPromise(new Error(`agy acp initialize error: ${JSON.stringify(msg.error)}`))
        return
      }
      resolvePromise(msg.result)
    })
    child.once('error', (err) => {
      clearTimeout(timer)
      rl.close()
      rejectPromise(err)
    })
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'dsh-contract-sync', version: '0.0.0' },
        },
      })}\n`,
    )
  })
}

/** 扫描真实二进制，确认一批候选字符串确实存在于 `agy` 二进制中（去伪存真）。 */
function verifyBinaryStrings(binaryBuffer, candidates) {
  const present = []
  for (const token of [...new Set(candidates)].sort()) {
    if (binaryBuffer.includes(Buffer.from(token, 'utf8'))) {
      present.push(token)
    }
  }
  return present
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

/**
 * 读取 `/root/re/agy/current/live/slash-model.json`；
 * 若自动反编译管线采集该文件时遭遇瞬时认证超时导致输出非合法 `SUCCESS` JSON，
 * 自动调用本机真实 `agy -p /model --output-format json`（零 token slash 命令）实时补采。
 */
function loadRealSlashModelSample(filePath) {
  const tryParseSuccess = (text) => {
    const trimmed = text.trim()
    if (!trimmed) return undefined
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed?.status === 'SUCCESS' && parsed?.command?.name === 'model' && parsed?.command?.data) {
        return parsed
      }
    } catch {
      // 某些异常捕获会在 JSON 前混入交互提示文本，继续走实时补采
    }
    return undefined
  }

  const fromRe = tryParseSuccess(readFileSync(filePath, 'utf8'))
  if (fromRe) return fromRe

  const res = spawnSync(AGY_BIN, ['-p', '/model', '--output-format', 'json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '/tmp',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP: 'true',
    },
  })
  if (res.error) throw res.error
  const fromLive = tryParseSuccess(res.stdout ?? '')
  if (!fromLive) {
    throw new Error(
      `${filePath} 采集异常且实时补采 agy -p /model --output-format json 失败 (exit=${String(res.status)}): ${(res.stderr ?? res.stdout ?? '').trim().slice(-300)}`,
    )
  }
  return fromLive
}

function extractAspectRatiosFromToolParams(toolParams) {
  const ratios = new Set()
  for (const entry of toolParams) {
    if (entry?.field !== 'AspectRatio' || typeof entry.tag !== 'string') continue
    for (const match of entry.tag.matchAll(/enum=([0-9]+:[0-9]+)/g)) {
      if (match[1]) ratios.add(match[1])
    }
  }
  return [...ratios]
}

function extractToolParamFields(toolParams, fieldNames) {
  const result = {}
  for (const fieldName of [...fieldNames].sort()) {
    const matches = toolParams.filter((entry) => entry?.field === fieldName)
    if (matches.length > 0) {
      result[fieldName] = {
        occurrences: matches.length,
        requiredInAny: matches.some((m) => m.required === true),
      }
    }
  }
  return result
}

function extractReflectJsonTags(goReflectStructs, names) {
  const out = {}
  for (const name of [...names].sort()) {
    const tags = new Set()
    for (const item of goReflectStructs) {
      if (item?.name !== name || typeof item.tag !== 'string') continue
      const match = /json:"([^",]+)/.exec(item.tag)
      if (match?.[1]) tags.add(match[1])
    }
    if (tags.size > 0) out[name] = [...tags].sort()
  }
  return out
}

async function main() {
  if (!existsSync(RE_DIR)) {
    throw new Error(`未找到反编译目录 ${RE_DIR}（可通过 AGY_RE_DIR 指定）`)
  }
  if (!existsSync(AGY_BIN)) {
    throw new Error(`未找到真实 agy 二进制 ${AGY_BIN}（可通过 AGY_CLI_BIN 指定）`)
  }

  const manifest = readJson(join(RE_DIR, 'manifest.json'))
  const contractSummary = readJson(join(RE_DIR, 'live', 'contract-summary.json'))
  const slashUsage = readJson(join(RE_DIR, 'live', 'slash-usage.json'))
  const slashModel = loadRealSlashModelSample(join(RE_DIR, 'live', 'slash-model.json'))
  const slashConfig = readJson(join(RE_DIR, 'live', 'slash-config.json'))
  const toolParamsFull = readJson(join(RE_DIR, 'tool-params-full.json'))
  const goReflectStructs = readJson(join(RE_DIR, 'go-reflect-structs.json'))

  const helpRoot = readFileSync(join(RE_DIR, 'live', 'help.txt'), 'utf8')
  const helpAcp = readFileSync(join(RE_DIR, 'live', 'help-acp.txt'), 'utf8')
  const helpUsage = readFileSync(join(RE_DIR, 'live', 'help-usage.txt'), 'utf8')
  const helpModels = readFileSync(join(RE_DIR, 'live', 'help-models.txt'), 'utf8')
  const helpConversations = readFileSync(join(RE_DIR, 'live', 'help-conversations.txt'), 'utf8')

  const helpConversationsList = runAgyHelp(['conversations', 'list', '--help'])
  const helpConversationsClean = runAgyHelp(['conversations', 'clean', '--help'])
  const helpConversationsCompact = runAgyHelp(['conversations', 'compact', '--help'])
  const helpLogin = runAgyHelp(['login', '--help'])
  const liveVersion = runAgyHelp(['--version']).trim()

  if (manifest.version && liveVersion && manifest.version !== liveVersion) {
    throw new Error(
      `本机 agy 二进制版本 (${liveVersion}) 与 ${RE_DIR}/manifest.json (${manifest.version}) 不一致，请先同步反编译目录。`,
    )
  }

  const acpInitialize = await probeAcpInitialize()
  const binaryBuffer = readFileSync(AGY_BIN)
  const actualBinarySha256 = createHash('sha256').update(binaryBuffer).digest('hex')
  if (manifest.sha256 && manifest.sha256 !== actualBinarySha256) {
    throw new Error(`本机 agy SHA-256 (${actualBinarySha256}) 与 ${RE_DIR}/manifest.json (${manifest.sha256}) 不一致。`)
  }

  // 从 env-vars.txt 的前缀加上本仓库关心的 AGY_/ANTIGRAVITY_ 环境变量清单，统一以真实二进制字节存在性为准。
  const candidateEnvVars = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
    'AGY_CLI_DISABLE_AUTO_UPDATE',
    'AGY_CLI_AUTO_COMPACT_OVERRIDE',
    'ANTIGRAVITY_DISABLE_EMBEDDED_RIPGREP',
    'ANTIGRAVITY_OTEL_ENABLED',
    'ANTIGRAVITY_OTEL_TRACES_EXPORTER',
    'ANTIGRAVITY_OTEL_LOGS_EXPORTER',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_INSECURE',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_COMPRESSION',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_PROTOCOL',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_INSECURE',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_HEADERS',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_TIMEOUT',
    'ANTIGRAVITY_OTEL_EXPORTER_OTLP_TRACES_COMPRESSION',
    'ANTIGRAVITY_OTEL_RESOURCE_ATTRIBUTES',
    'ANTIGRAVITY_OTEL_SERVICE_NAME',
  ]

  const candidateOtelAttributes = [
    'event.name',
    'antigravity.gen_ai.usage',
    'gen_ai.conversation.id',
    'antigravity.execution_id',
    'antigravity.generator.index',
    'gen_ai.response.id',
    'gen_ai.usage.input_tokens',
    'gen_ai.usage.output_tokens',
    'gen_ai.usage.cache_read.input_tokens',
    'gen_ai.usage.cache_creation.input_tokens',
    'antigravity.usage.thinking_output_tokens',
  ]

  const candidateProtocolTokens = [
    'eagerMcpServers',
    'systemPrompt',
    'autoReview',
    'antigravity/alwaysLoad',
    'disableBuiltInTools',
    'excludeDefaultComponents',
    'inheritCustomizations',
    'inheritMcp',
    'force_ask',
    'PreToolUse',
    'antigravity-cli',
    'Signed in as',
    'Saved conversations:',
    'No saved conversations found',
    'OAuth: authenticated successfully as ',
    'applyAuthResult: email=',
    'oauth-token',
    'turnUsage',
  ]

  // 仅保留脱敏后的键集合与无隐私协议样本，绝不写入本机路径或个人凭据。
  const configKeys = Object.keys(slashConfig?.command?.data?.config ?? {}).sort()

  const snapshot = {
    schemaVersion: 1,
    agyVersion: manifest.version,
    binarySha256: actualBinarySha256,
    cli: {
      rootFlags: parseHelpFlags(helpRoot),
      subcommands: parseHelpSubcommands(helpRoot),
      effortValues: parseEffortValues(helpRoot),
      modeValues: parseModeValues(helpRoot),
      subcommandFlags: {
        acp: parseHelpFlags(helpAcp),
        usage: parseHelpFlags(helpUsage),
        models: parseHelpFlags(helpModels),
        login: parseHelpFlags(helpLogin),
        'conversations list': parseHelpFlags(helpConversationsList),
        'conversations clean': parseHelpFlags(helpConversationsClean),
        'conversations compact': parseHelpFlags(helpConversationsCompact),
      },
      conversationsSubcommands: parseHelpSubcommands(helpConversations),
    },
    envVarsVerifiedInBinary: verifyBinaryStrings(binaryBuffer, candidateEnvVars),
    otelAttributesVerifiedInBinary: verifyBinaryStrings(binaryBuffer, candidateOtelAttributes),
    protocolTokensVerifiedInBinary: verifyBinaryStrings(binaryBuffer, candidateProtocolTokens),
    settingsConfigKeys: configKeys,
    l3Envelope: {
      keys: [...(contractSummary?.envelope?.keys ?? [])].sort(),
      usageKeys: [...(contractSummary?.envelope?.usage_keys ?? [])].sort(),
      slashDataKeys: Object.fromEntries(
        Object.entries(contractSummary?.slash ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([cmd, spec]) => {
            const keys =
              Array.isArray(spec?.keys) && spec.keys.length > 0
                ? spec.keys
                : cmd === '/model' && slashModel?.command?.data && typeof slashModel.command.data === 'object'
                  ? Object.keys(slashModel.command.data)
                  : []
            return [cmd, [...keys].sort()]
          }),
      ),
      samples: {
        usage: slashUsage,
        model: slashModel,
      },
    },
    l4Stream: {
      eventTypes: [...(contractSummary?.stream_event_types ?? [])].sort(),
      permissionMode: contractSummary?.stream_permission_mode ?? '',
      initTools: [...(contractSummary?.stream_init_tools ?? [])].sort(),
    },
    l5ToolParams: {
      aspectRatios: extractAspectRatiosFromToolParams(toolParamsFull),
      verifiedFields: extractToolParamFields(toolParamsFull, [
        'Path',
        'StartLine',
        'EndLine',
        'AbsolutePath',
        'Prompt',
        'ImageName',
        'AspectRatio',
        'ImagePaths',
      ]),
    },
    reflectJsonTags: extractReflectJsonTags(goReflectStructs, ['AutoReview', 'Decision', 'Mode', 'Trigger']),
    acp: {
      initializeResponse: acpInitialize,
    },
  }

  const envelope = {
    generatedBy: 'scripts/sync-agy-contract-fixtures.mjs',
    capturedAt: new Date().toISOString(),
    contentSha256: computeContentSha256(snapshot),
    snapshot,
  }

  mkdirSync(dirname(OUTPUT_PATH), { recursive: true })
  writeFileSync(OUTPUT_PATH, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8')
  console.log(`Synced real agy ${snapshot.agyVersion} contract snapshot -> ${OUTPUT_PATH}`)
  console.log(`contentSha256: ${envelope.contentSha256}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
