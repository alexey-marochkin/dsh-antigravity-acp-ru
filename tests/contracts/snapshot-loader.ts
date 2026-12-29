/**
 * 真实 `agy` 契约快照加载器、SHA-256 防篡改校验器与受真实契约约束的测试构造/校验守卫。
 *
 * 所有规则均由代码机械强制执行：
 * - 任何手工篡改 `agy-contract-snapshot.json` 的行为都会触发 `ContractIntegrityError`；
 * - 任何猜出来的 CLI flag、环境变量、L1/L3 错层字段或未在二进制中证实的 OTel 属性
 *   都会触发 `ContractViolationError`。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRecord } from '../../src/core/guards.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const CONTRACT_SNAPSHOT_PATH = resolve(HERE, 'fixtures', 'agy-contract-snapshot.json')

export class ContractIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContractIntegrityError'
  }
}

export class ContractViolationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContractViolationError'
  }
}

export interface RealUsageBucketWire {
  id: string
  name: string
  description?: string
  window: string
  remaining_fraction: number
  reset_time?: string
}

export interface RealUsageGroupWire {
  name: string
  description?: string
  buckets: RealUsageBucketWire[]
}

export interface RealUsageEnvelopeWire {
  conversation_id: string
  status: string
  response: string
  duration_seconds: number
  num_turns: number
  usage: {
    input_tokens: number
    output_tokens: number
    thinking_tokens: number
    cache_read_tokens: number
    total_tokens: number
  }
  command: {
    name: string
    data: {
      description?: string
      groups: RealUsageGroupWire[]
    }
  }
}

export interface AgyContractSnapshot {
  readonly schemaVersion: 1
  readonly agyVersion: string
  readonly binarySha256: string
  readonly cli: {
    readonly rootFlags: readonly string[]
    readonly subcommands: readonly string[]
    readonly effortValues: readonly string[]
    readonly modeValues: readonly string[]
    readonly subcommandFlags: Readonly<Record<string, readonly string[]>>
    readonly conversationsSubcommands: readonly string[]
  }
  readonly envVarsVerifiedInBinary: readonly string[]
  readonly otelAttributesVerifiedInBinary: readonly string[]
  readonly protocolTokensVerifiedInBinary: readonly string[]
  readonly settingsConfigKeys: readonly string[]
  readonly l3Envelope: {
    readonly keys: readonly string[]
    readonly usageKeys: readonly string[]
    readonly slashDataKeys: Readonly<Record<string, readonly string[]>>
    readonly samples: {
      readonly usage: RealUsageEnvelopeWire
      readonly model: Record<string, unknown>
    }
  }
  readonly l4Stream: {
    readonly eventTypes: readonly string[]
    readonly permissionMode: string
    readonly initTools: readonly string[]
  }
  readonly l5ToolParams: {
    readonly aspectRatios: readonly string[]
    readonly verifiedFields: Readonly<Record<string, { readonly occurrences: number; readonly requiredInAny: boolean }>>
  }
  readonly reflectJsonTags: Readonly<Record<string, readonly string[]>>
  readonly acp: {
    readonly initializeResponse: Record<string, unknown>
  }
}

export interface SignedAgyContractEnvelope {
  readonly generatedBy: string
  readonly capturedAt: string
  readonly contentSha256: string
  readonly snapshot: AgyContractSnapshot
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const entries = Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value)
}

export function computeSnapshotSha256(snapshot: unknown): string {
  return createHash('sha256').update(canonicalJson(snapshot), 'utf8').digest('hex')
}

export function loadVerifiedContractEnvelope(path = CONTRACT_SNAPSHOT_PATH): SignedAgyContractEnvelope {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as SignedAgyContractEnvelope
  if (!isRecord(raw) || typeof raw.contentSha256 !== 'string' || !isRecord(raw.snapshot)) {
    throw new ContractIntegrityError(`契约快照结构损坏: ${path}`)
  }
  const actual = computeSnapshotSha256(raw.snapshot)
  if (actual !== raw.contentSha256) {
    throw new ContractIntegrityError(
      `契约快照 SHA-256 校验失败（疑似被手工篡改）：expected=${raw.contentSha256} actual=${actual}。请勿手改快照，应运行 npm run contract:sync。`,
    )
  }
  return raw
}

export function loadVerifiedContractSnapshot(path = CONTRACT_SNAPSHOT_PATH): AgyContractSnapshot {
  return loadVerifiedContractEnvelope(path).snapshot
}

/** 从帮助文本中解析合法 `--flag` / `-x` 列表（与同步脚本保持一致，供真机活体门禁复用）。 */
export function parseHelpFlagsFromText(helpText: string): string[] {
  const flags = new Set<string>()
  for (const line of helpText.split(/\r?\n/)) {
    const match = /^\s+(--?[a-zA-Z0-9][a-zA-Z0-9_-]*)\b/.exec(line)
    if (match?.[1]) flags.add(match[1])
  }
  return [...flags].sort()
}

/** 仅接受标志名与允许集合比对；遇到 `--` 立即停止扫描。 */
function assertFlagsInSet(args: readonly string[], allowed: ReadonlySet<string>, commandLabel: string): void {
  for (const token of args) {
    if (token === '--') break
    if (!token.startsWith('-') || token === '-') continue
    const eqIndex = token.indexOf('=')
    const flagName = eqIndex === -1 ? token : token.slice(0, eqIndex)
    if (!allowed.has(flagName)) {
      throw new ContractViolationError(
        `未在真实 agy 契约中声明的 CLI flag: "${flagName}" (command="${commandLabel}", argv=${JSON.stringify(args)})`,
      )
    }
  }
}

/**
 * 机械校验一条 `agy` 命令调用（不含或含可执行文件首项均可）：
 * 1. 子命令必须存在于真实 `help.txt`；
 * 2. 若为 `conversations <subcmd>`，二级子命令必须存在于真实 `help-conversations.txt`；
 * 3. 所有 `--flag` / `-f` 必须存在于该子命令真实 `--help` 声明的 flag 集合内。
 */
export function assertValidCliInvocation(
  argv: readonly string[],
  snapshot: AgyContractSnapshot,
  liveFlagsOverride?: Readonly<Record<string, readonly string[]>>,
): void {
  if (argv.length === 0) {
    throw new ContractViolationError('空的 CLI argv')
  }
  const rest = argv[0]?.startsWith('-') || snapshot.cli.subcommands.includes(argv[0] ?? '') ? argv : argv.slice(1)
  if (rest.length === 0) {
    throw new ContractViolationError(`缺少子命令或参数: ${JSON.stringify(argv)}`)
  }
  const first = rest[0]!
  if (first.startsWith('-')) {
    assertFlagsInSet(rest, new Set(snapshot.cli.rootFlags), 'agy')
    return
  }
  if (!snapshot.cli.subcommands.includes(first)) {
    throw new ContractViolationError(`未在真实 agy 契约中声明的子命令: "${first}" (argv=${JSON.stringify(argv)})`)
  }

  let commandKey = first
  let flagArgs = rest.slice(1)
  if (first === 'conversations') {
    const sub = rest[1]
    if (!sub || !snapshot.cli.conversationsSubcommands.includes(sub)) {
      throw new ContractViolationError(
        `未在真实 agy conversations 契约中声明的二级子命令: "${String(sub)}" (argv=${JSON.stringify(argv)})`,
      )
    }
    commandKey = `conversations ${sub}`
    flagArgs = rest.slice(2)
  }

  const allowedFlags = liveFlagsOverride?.[commandKey] ?? snapshot.cli.subcommandFlags[commandKey]
  if (!allowedFlags) {
    throw new ContractViolationError(`契约快照尚未采集子命令 "${commandKey}" 的真实 flags，禁止未经实证调用。`)
  }
  assertFlagsInSet(flagArgs, new Set(allowedFlags), `agy ${commandKey}`)
}

/**
 * 机械校验所有由本仓库构造的 `AGY_*` / `ANTIGRAVITY_*` 环境变量键（含 `undefined` 墓碑键）
 * 均真实存在于 `agy` 二进制字符串表中。
 */
export function assertValidAgyEnvKeys(
  env: Readonly<Record<string, string | undefined>>,
  snapshot: AgyContractSnapshot,
  allowedLocalOnlyKeys: readonly string[] = ['AGY_CLI_BIN'],
): void {
  const verified = new Set([...snapshot.envVarsVerifiedInBinary, ...allowedLocalOnlyKeys])
  const unknown: string[] = []
  for (const key of Object.keys(env)) {
    if (!key.startsWith('AGY_') && !key.startsWith('ANTIGRAVITY_')) continue
    if (!verified.has(key)) unknown.push(key)
  }
  if (unknown.length > 0) {
    throw new ContractViolationError(
      `发现未在真实 agy ${snapshot.agyVersion} 二进制中证实的环境变量键: ${unknown.join(', ')}`,
    )
  }
}

/** 从真实采集样本提取每层合法键集合（零硬编码猜想）。 */
function realUsageKeySets(snapshot: AgyContractSnapshot) {
  const sample = snapshot.l3Envelope.samples.usage
  const rootKeys = new Set(snapshot.l3Envelope.keys)
  const dataKeys = new Set(snapshot.l3Envelope.slashDataKeys['/usage'] ?? Object.keys(sample.command.data))
  const groupKeys = new Set<string>()
  const bucketKeys = new Set<string>()
  for (const group of sample.command.data.groups) {
    for (const k of Object.keys(group)) groupKeys.add(k)
    for (const bucket of group.buckets) {
      for (const k of Object.keys(bucket)) bucketKeys.add(k)
    }
  }
  return { rootKeys, dataKeys, groupKeys, bucketKeys }
}

/**
 * 严格校验 L3 `agy usage --json` 载荷必须完全符合真实采集样本的键契约，
 * 机械拦截把 L1 proto 字段（如 `bucket_id`/`display_name`/`refresh_window_label`/`plan_name`/`group_id`）
 * 错写进 L3 mock 的行为。
 */
export function assertRealUsagePayloadShape(payload: unknown, snapshot: AgyContractSnapshot): void {
  const { rootKeys, dataKeys, groupKeys, bucketKeys } = realUsageKeySets(snapshot)
  if (!isRecord(payload)) throw new ContractViolationError('usage 载荷必须是 JSON 对象')
  for (const key of Object.keys(payload)) {
    if (!rootKeys.has(key)) {
      throw new ContractViolationError(`L3 usage 信封包含非真实契约键: "${key}"`)
    }
  }
  const command = payload.command
  if (!isRecord(command) || command.name !== 'usage' || !isRecord(command.data)) {
    throw new ContractViolationError('L3 usage 载荷缺少 command={name:"usage", data:{...}}')
  }
  for (const key of Object.keys(command.data)) {
    if (!dataKeys.has(key)) {
      throw new ContractViolationError(`L3 usage command.data 包含非真实契约键: "${key}"`)
    }
  }
  const groups = command.data.groups
  if (!Array.isArray(groups)) {
    throw new ContractViolationError('L3 usage command.data.groups 必须是数组')
  }
  for (const group of groups) {
    if (!isRecord(group)) throw new ContractViolationError('L3 usage group 必须是对象')
    for (const key of Object.keys(group)) {
      if (!groupKeys.has(key)) {
        throw new ContractViolationError(`L3 usage group 包含非真实契约键: "${key}"`)
      }
    }
    if (!Array.isArray(group.buckets)) throw new ContractViolationError('L3 usage group.buckets 必须是数组')
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) throw new ContractViolationError('L3 usage bucket 必须是对象')
      for (const key of Object.keys(bucket)) {
        if (!bucketKeys.has(key)) {
          throw new ContractViolationError(`L3 usage bucket 包含非真实契约键: "${key}"`)
        }
      }
    }
  }
}

/**
 * 受真实样本约束的 L3 `agy usage --json` 构造器：
 * 从真实 `slash-usage.json` 深拷贝，并立刻对合并结果跑严格形状校验，防止单测捏造字段。
 */
export function createStrictUsageEnvelope(
  snapshot: AgyContractSnapshot,
  patch?: {
    status?: string
    description?: string
    groups?: RealUsageGroupWire[]
  },
): RealUsageEnvelopeWire {
  const cloned = structuredClone(snapshot.l3Envelope.samples.usage)
  if (patch?.status !== undefined) cloned.status = patch.status
  if (patch?.description !== undefined) cloned.command.data.description = patch.description
  if (patch?.groups !== undefined) cloned.command.data.groups = structuredClone(patch.groups)
  assertRealUsagePayloadShape(cloned, snapshot)
  return cloned
}

/**
 * 机械校验 OTLP usage span 属性键均真实存在于 `agy` 二进制中，
 * 拦截自造 `gen_ai.*` / `antigravity.*` 属性名。
 */
export function assertRealOtlpUsageSpanAttributes(
  attributes: readonly { readonly key: string; readonly value: Record<string, unknown> }[],
  snapshot: AgyContractSnapshot,
): void {
  const allowed = new Set(snapshot.otelAttributesVerifiedInBinary)
  for (const attr of attributes) {
    if (!allowed.has(attr.key)) {
      throw new ContractViolationError(
        `OTLP usage span 包含未在真实 agy ${snapshot.agyVersion} 二进制中证实的属性键: "${attr.key}"`,
      )
    }
  }
}

export function createStrictOtlpUsagePayload(
  snapshot: AgyContractSnapshot,
  spans: ReadonlyArray<{
    readonly name?: string
    readonly startTimeUnixNano?: string
    readonly attributes: readonly { readonly key: string; readonly value: Record<string, unknown> }[]
  }>,
) {
  for (const span of spans) {
    assertRealOtlpUsageSpanAttributes(span.attributes, snapshot)
  }
  return {
    resourceSpans: [
      {
        scopeSpans: [
          {
            spans: spans.map((span) => ({
              name: span.name ?? 'chat gemini-4-neon',
              ...(span.startTimeUnixNano ? { startTimeUnixNano: span.startTimeUnixNano } : {}),
              attributes: span.attributes,
            })),
          },
        ],
      },
    ],
  }
}

/** 返回契约快照中 `agy acp` `initialize` 响应的深拷贝（供单测复用真实能力形状）。 */
export function cloneRealAcpInitializeResponse(snapshot: AgyContractSnapshot): Record<string, unknown> {
  return structuredClone(snapshot.acp.initializeResponse)
}

export function getSnapshotFixturePath(): string {
  return join(HERE, 'fixtures', 'agy-contract-snapshot.json')
}
