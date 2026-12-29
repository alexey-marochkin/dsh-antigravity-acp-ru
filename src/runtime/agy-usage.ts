/**
 * 官方 `agy` CLI 只读额度与模型清单查询（`usage --json`、`models`）。
 */
import { asRecord, errorMessage } from '../core/guards.js'
import type { CliModelEntry } from '../shared/model-families.js'
import { foldCliModelFamilies, parseAgyModels } from '../shared/model-families.js'
import type { QuotaBucket, QuotaGroup, QuotaSnapshot } from '../shared/rpc-contract.js'
import { classifyAgyAccountRefusal, refusalToQuotaError } from './account-refusal.js'
import type { CliRun, CliRunRequest, CliRunResult } from './cli-runner.js'
import { AGY_CLI_TIMEOUT_MS, AgyCliError, CLI_AUTH_FAILURE_RE } from './cli-runner.js'
import { redactSensitiveText } from './redact.js'

/** 官方 `agy usage --json` 在 Enterprise LLM Gateway 模式下明确返回的退出信息（exit 2）。 */
const CLI_GATEWAY_USAGE_UNSUPPORTED_RE = /usage is not available with an Enterprise LLM Gateway/i

/** Одного «Eligibility check failed» недостаточно: возможны и другие причины отказа. */
export function isRegionUnavailable(text: string): boolean {
  return /Your current account is not eligible for Antigravity,?\s+because it is not currently available in your location\b/i.test(
    text,
  )
}

class RegionUnavailableError extends Error {
  readonly code = 'region-unavailable'
  constructor() {
    super('rpc.quota.regionUnavailable')
  }
}

/** Обе команды могут вернуть отказ в stdout, stderr или исключении исполнителя.
 * В каталог передаём только устойчивый код, без текста ответа и данных профиля. */
async function runQuery(run: CliRun, request: CliRunRequest): Promise<CliRunResult> {
  let result: CliRunResult
  try {
    result = await run(request)
  } catch (error) {
    if (isRegionUnavailable(errorMessage(error))) throw new RegionUnavailableError()
    throw error
  }
  if (isRegionUnavailable(result.stderr) || isRegionUnavailable(result.stdout)) {
    throw new RegionUnavailableError()
  }
  return result
}

/** Host 侧额度快照缓存有效期（CLI 单次冷启约 6–7s，2 分钟缓存 + SWR 兼顾实时性与流畅度）。 */
export const QUOTA_CACHE_MS = 120_000

/** `agy 1.5.30+` 在额度 bucket 上新增的稳定 `id` 字段（兼容 `QuotaBucket`）。 */
export interface AgyUsageBucket extends QuotaBucket {
  id?: string
}

export interface AgyUsageGroup extends Omit<QuotaGroup, 'buckets'> {
  buckets: AgyUsageBucket[]
}

/** `agy 1.5.30+` 在 `command.data` 上新增的顶层 `description` 说明（兼容 `QuotaSnapshot`）。 */
export interface AgyUsageSnapshot extends Omit<QuotaSnapshot, 'groups'> {
  description?: string
  groups: AgyUsageGroup[]
}

function firstString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out.length > 0 ? out : undefined
}

export async function fetchAgyModels(
  run: CliRun,
  cliPath: string,
  homeDir?: string,
  signal?: AbortSignal,
): Promise<CliModelEntry[]> {
  const result = await runQuery(run, {
    argv: [cliPath, 'models'],
    timeoutMs: AGY_CLI_TIMEOUT_MS,
    ...(homeDir ? { homeDir } : {}),
    ...(signal ? { signal } : {}),
  })
  if (result.exitCode !== 0) {
    const refusal = classifyAgyAccountRefusal(result.stderr) ?? classifyAgyAccountRefusal(result.stdout)
    if (refusal) {
      throw new AgyCliError('cli-failed', refusal.message)
    }
    throw new AgyCliError(
      'cli-failed',
      `agy models 退出码 ${result.exitCode}：${redactSensitiveText(result.stderr).slice(-300)}`,
    )
  }
  const models = parseAgyModels(result.stdout)
  if (models.length === 0) {
    throw new AgyCliError('cli-bad-output', 'agy models 输出里没有模型')
  }
  return foldCliModelFamilies(models)
}

export function parseAgyUsage(value: unknown, updatedAt = new Date().toISOString()): AgyUsageSnapshot {
  const root = asRecord(value) ?? {}
  const command = asRecord(root.command) ?? {}
  const data = asRecord(command.data) ?? {}
  if (root.status !== 'SUCCESS' || command.name !== 'usage') {
    throw new AgyCliError('cli-bad-output', 'agy /usage 未返回成功的本地额度报告')
  }
  const plan = firstString(data.plan_name)
  const description = firstString(data.description)
  if (!Array.isArray(data.groups)) throw new AgyCliError('cli-bad-output', 'agy usage 缺少有效的额度组列表')
  const rawGroups = data.groups
  const groups: AgyUsageGroup[] = rawGroups.map((item) => {
    const g = asRecord(item) ?? {}
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : []
    const buckets: AgyUsageBucket[] = rawBuckets.map((entry) => {
      const b = asRecord(entry) ?? {}
      const bucketId = firstString(b.id)
      const fraction =
        typeof b.remaining_fraction === 'number' &&
        Number.isFinite(b.remaining_fraction) &&
        b.remaining_fraction >= 0 &&
        b.remaining_fraction <= 1
          ? b.remaining_fraction
          : undefined
      const pct = fraction !== undefined ? Math.round(fraction * 10000) / 100 : undefined
      const amount =
        typeof b.remaining_amount === 'number' && Number.isFinite(b.remaining_amount) && b.remaining_amount >= 0
          ? b.remaining_amount
          : undefined
      const desc = firstString(b.description)
      const win = firstString(b.window)
      const reset = firstString(b.reset_time)
      return {
        ...(bucketId ? { id: bucketId } : {}),
        name: firstString(b.name) ?? '',
        ...(desc ? { description: desc } : {}),
        ...(win ? { window: win } : {}),
        ...(fraction !== undefined ? { remainingFraction: fraction } : {}),
        ...(pct !== undefined ? { remainingPct: pct } : {}),
        ...(amount !== undefined ? { remainingAmount: amount } : {}),
        ...(reset ? { resetTime: reset } : {}),
        disabled: b.disabled === true,
      }
    })
    const id = firstString(g.id)
    const desc = firstString(g.description)
    const models = stringArray(g.models)
    return {
      ...(id ? { id } : {}),
      name: firstString(g.name) ?? '',
      ...(desc ? { description: desc } : {}),
      ...(models ? { models } : {}),
      buckets,
    }
  })
  return {
    status: 'ok',
    updatedAt,
    ...(plan ? { plan } : {}),
    ...(description ? { description } : {}),
    groups,
  }
}

export async function fetchAgyUsage(
  run: CliRun,
  cliPath: string,
  homeDir?: string,
  signal?: AbortSignal,
): Promise<AgyUsageSnapshot> {
  const updatedAt = new Date().toISOString()
  try {
    // 统一走官方 `agy usage --json`（agy 1.5.22+）：不创建对话记录、不写 conversations/*.db。
    const result = await runQuery(run, {
      argv: [cliPath, 'usage', '--json'],
      timeoutMs: AGY_CLI_TIMEOUT_MS,
      ...(homeDir ? { homeDir } : {}),
      ...(signal ? { signal } : {}),
    })
    let parsedJson: unknown
    try {
      if (result.stdout.trim()) parsedJson = JSON.parse(result.stdout)
    } catch {
      parsedJson = undefined
    }
    const parsedRecord = asRecord(parsedJson)
    const jsonErrorText = typeof parsedRecord?.error === 'string' ? parsedRecord.error : ''
    if (isRegionUnavailable(jsonErrorText)) throw new RegionUnavailableError()
    const refusal =
      classifyAgyAccountRefusal(jsonErrorText) ??
      classifyAgyAccountRefusal(result.stderr) ??
      classifyAgyAccountRefusal(result.stdout)
    if (refusal) {
      return refusalToQuotaError(refusal, updatedAt)
    }
    if (result.exitCode !== 0) {
      const rawDetail = jsonErrorText || result.stderr.trim() || result.stdout.trim()
      const detail = redactSensitiveText(rawDetail).slice(-500)
      if (CLI_GATEWAY_USAGE_UNSUPPORTED_RE.test(detail)) {
        return {
          status: 'error',
          updatedAt,
          groups: [],
          error: {
            code: 'gateway-unsupported',
            message: 'Enterprise LLM Gateway 账号不支持官方额度查询（额度由网关侧管理）',
            messageKey: 'rpc.quota.gatewayUnsupported',
          },
        }
      }
      const unauth = CLI_AUTH_FAILURE_RE.test(detail)
      return {
        status: 'error',
        updatedAt,
        groups: [],
        error: {
          code: unauth ? 'token-missing' : 'request-failed',
          message: unauth
            ? '当前账号未登录或登录已失效，请重新登录 Antigravity 账号'
            : `agy usage 退出码 ${result.exitCode}${detail ? `：${detail}` : ''}`,
        },
      }
    }
    if (parsedJson === undefined) {
      throw new AgyCliError('cli-bad-output', 'agy usage 输出不是合法 JSON')
    }
    return parseAgyUsage(parsedJson, updatedAt)
  } catch (error) {
    if (error instanceof RegionUnavailableError) {
      return {
        status: 'error',
        updatedAt,
        groups: [],
        error: {
          code: error.code,
          message: 'Google сообщил, что запрос квоты недоступен в текущем регионе.',
          messageKey: error.message,
        },
      }
    }
    const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
    const refusal = classifyAgyAccountRefusal(message)
    if (refusal) {
      return refusalToQuotaError(refusal, updatedAt)
    }
    const isAuthError =
      (error instanceof AgyCliError && error.code === 'auth-required') || CLI_AUTH_FAILURE_RE.test(message)
    return {
      status: 'error',
      updatedAt,
      groups: [],
      error: {
        code:
          error instanceof AgyCliError && error.code === 'cli-bad-output'
            ? 'bad-response'
            : isAuthError
              ? 'token-missing'
              : 'request-failed',
        message,
      },
    }
  }
}
