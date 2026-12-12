/**
 * Host 与 Web Client 共享的 Typert RPC 契约（无 Node 依赖）。
 *
 * 1.0 破坏性重命名：统一命名空间 `remote.antigravity`，按领域拆出明确方法，
 * 不再把账号管理、CLI 安装、模型查询全部塞进 `agyQuota/account`。
 */
import type { InvocationDescriptor, TypertCodec, TypertSchema } from '@deepseek-ai/dsh-typert-protocol'

export const PACKAGE_NAME = '@devos-dsh/dsh-antigravity-acp-ru'
export const REMOTE_SERVICE_NAME = 'antigravity'
export const PROVIDER_ID = 'antigravity-acp'
export const SETTINGS_ENTRY_ID = 'llm-antigravity-acp'
/** Официальная страница загрузки Google Antigravity по умолчанию. */
export const DEFAULT_CLI_DOWNLOAD_URL = 'https://antigravity.google/download/'

export type AcpBackendOption = 'auto' | 'standalone' | 'cli'
export type ResolvedAcpBackend = 'standalone' | 'cli' | 'none'

export function normalizeAcpBackend(raw: unknown): AcpBackendOption {
  return raw === 'standalone' || raw === 'cli' ? raw : 'auto'
}

export const QUOTA_PILL_PLACEMENTS = ['input-right', 'composer-dock'] as const
export type QuotaPillPlacement = (typeof QUOTA_PILL_PLACEMENTS)[number]

export function normalizeQuotaPillPlacement(raw: unknown): QuotaPillPlacement {
  return raw === 'composer-dock' ? 'composer-dock' : 'input-right'
}

export const QUOTA_PILL_STYLES = ['bars', 'inline', 'compact'] as const
export type QuotaPillStyle = (typeof QUOTA_PILL_STYLES)[number]

export function normalizeQuotaPillStyle(raw: unknown): QuotaPillStyle {
  return raw === 'inline' || raw === 'compact' ? raw : 'bars'
}

export interface SettingsNamespaceLike {
  ns?: string
  patchId?: string
  plugin?: string
  name?: string
  revision?: number
  value?: Record<string, unknown>
}

/** 兼容精确 `llm-antigravity-acp`、带前缀 `include:llm-antigravity-acp` 及元信息匹配。 */
export function matchSettingsNamespace<T extends SettingsNamespaceLike>(
  namespaces: readonly T[] | undefined,
): T | undefined {
  if (!namespaces?.length) return undefined
  return (
    namespaces.find((item) => item?.ns === SETTINGS_ENTRY_ID)
    ?? namespaces.find((item) => typeof item?.ns === 'string' && item.ns.endsWith(`:${SETTINGS_ENTRY_ID}`))
    ?? namespaces.find((item) => item?.patchId === SETTINGS_ENTRY_ID || item?.plugin === PACKAGE_NAME || item?.name === PACKAGE_NAME)
  )
}

/* ── 共享 DTO 类型 ─────────────────────────────────────────────────── */

export type QuotaErrorCode =
  | 'token-missing'
  | 'token-expired'
  | 'refresh-unavailable'
  | 'refresh-failed'
  | 'transient'
  | 'invalid_grant'
  | 'storage'
  | 'request-failed'
  | 'bad-response'

export interface QuotaBucket {
  name: string
  description?: string
  window?: string
  remainingFraction?: number
  remainingPct?: number
  resetTime?: string
  disabled: boolean
}

export interface QuotaGroup {
  id?: string
  name: string
  description?: string
  models?: string[]
  buckets: QuotaBucket[]
}

export type CreditsErrorCode =
  | 'cli-disabled'
  | 'cli-unavailable'
  | 'no-credit-info'
  | 'unsupported'
  | 'request-failed'
  | 'bad-response'

export interface CreditsSnapshot {
  status: 'ok' | 'unavailable' | 'error'
  updatedAt: string
  remainingCredits?: number
  planName?: string
  error?: { code: CreditsErrorCode; message: string }
}

export interface QuotaSnapshot {
  status: 'ok' | 'error'
  updatedAt: string
  plan?: string
  groups: QuotaGroup[]
  requestedModel?: string
  credits?: CreditsSnapshot
  error?: { code: QuotaErrorCode; message: string }
}

export interface AccountView {
  id: string
  alias: string
  email?: string
  system: boolean
  active: boolean
  ready: boolean
  createdAt: number
  lastUsedAt?: number
}

export type AccountAuthPhase = 'idle' | 'preparing' | 'waiting' | 'exchanging' | 'done' | 'failed' | 'cancelled'

export interface AccountAuthView {
  phase: AccountAuthPhase
  mode?: 'add' | 'relogin'
  message?: string
  authUrl?: string
  manualCallback?: boolean
  diagnosticLog?: string[]
  accountId?: string
  startedAt?: number
}

export interface AccountsResult {
  accounts: AccountView[]
  activeAccountId: string
  auth: AccountAuthView
  cliInstalled: boolean
  cliAutoInstallAvailable?: boolean
  cliDownloadUrl?: string
  runtimeAvailable?: boolean
  resolvedBackend?: ResolvedAcpBackend
  terminalLoginAvailable?: boolean
  noBrowserLoginAvailable?: boolean
  message?: string
}

export interface ModelRowView {
  id: string
  name: string
  inputModalities?: readonly string[]
}

export interface ModelsResult {
  status: 'ok' | 'error'
  models: ModelRowView[]
  message?: string
}

export interface InstallCliResult {
  installed: boolean
  message: string
}

/* ── 请求类型 ──────────────────────────────────────────────────────── */

export interface ReadQuotaRequest {
  force?: boolean
  model?: string
  accountId?: string
}

export interface ListModelsRequest {
  force?: boolean
}

export interface StartLoginRequest {
  mode: 'add' | 'relogin'
  terminal?: boolean
  noBrowser?: boolean
  id?: string
  alias?: string
}

export interface ImportRefreshTokenRequest {
  mode?: 'add' | 'relogin'
  id?: string
  alias?: string
  refreshToken: string
}

export interface SubmitCallbackRequest {
  callbackUrl: string
}

export interface AccountIdRequest {
  id: string
}

/* ── 运行时严格校验（Host 与 Client 共用，杜绝漂移） ──────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strictCodec(typeSymbol: string, parse: (value: unknown) => unknown): TypertCodec {
  const schema: TypertSchema = { parse }
  return { mode: 'strict', typeSymbol, create: () => schema }
}

export function parseReadQuotaRequest(value: unknown): ReadQuotaRequest | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError('Invalid ReadQuotaRequest')
  const { force, model, accountId } = value
  if (force !== undefined && typeof force !== 'boolean') throw new TypeError('Invalid ReadQuotaRequest.force')
  if (model !== undefined && (typeof model !== 'string' || !model.trim())) throw new TypeError('Invalid ReadQuotaRequest.model')
  if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) throw new TypeError('Invalid ReadQuotaRequest.accountId')
  return {
    ...(force === undefined ? {} : { force }),
    ...(model === undefined ? {} : { model: model.trim() }),
    ...(accountId === undefined ? {} : { accountId: accountId.trim() }),
  }
}

export function parseQuotaSnapshot(value: unknown): QuotaSnapshot {
  if (!isRecord(value)) throw new TypeError('Invalid QuotaSnapshot')
  if (value.status !== 'ok' && value.status !== 'error') throw new TypeError('Invalid QuotaSnapshot.status')
  if (typeof value.updatedAt !== 'string') throw new TypeError('Invalid QuotaSnapshot.updatedAt')
  if (!Array.isArray(value.groups)) throw new TypeError('Invalid QuotaSnapshot.groups')
  return value as unknown as QuotaSnapshot
}

export function parseListModelsRequest(value: unknown): ListModelsRequest | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError('Invalid ListModelsRequest')
  if (value.force !== undefined && typeof value.force !== 'boolean') throw new TypeError('Invalid ListModelsRequest.force')
  return value.force === undefined ? {} : { force: value.force }
}

export function parseModelsResult(value: unknown): ModelsResult {
  if (!isRecord(value)) throw new TypeError('Invalid ModelsResult')
  if (value.status !== 'ok' && value.status !== 'error') throw new TypeError('Invalid ModelsResult.status')
  if (!Array.isArray(value.models)) throw new TypeError('Invalid ModelsResult.models')
  return value as unknown as ModelsResult
}

export function parseStartLoginRequest(value: unknown): StartLoginRequest {
  if (!isRecord(value)) throw new TypeError('Invalid StartLoginRequest')
  if (value.mode !== 'add' && value.mode !== 'relogin') throw new TypeError('Invalid StartLoginRequest.mode')
  const { id, alias, terminal, noBrowser } = value
  if (terminal !== undefined && typeof terminal !== 'boolean') throw new TypeError('Invalid StartLoginRequest.terminal')
  if (noBrowser !== undefined && typeof noBrowser !== 'boolean') throw new TypeError('Invalid StartLoginRequest.noBrowser')
  if (terminal && noBrowser) throw new TypeError('Cannot combine terminal and noBrowser login')
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) throw new TypeError('Invalid StartLoginRequest.id')
  if (alias !== undefined && typeof alias !== 'string') throw new TypeError('Invalid StartLoginRequest.alias')
  if (value.mode === 'relogin' && !id) throw new TypeError('StartLoginRequest.id is required for relogin')
  return {
    mode: value.mode,
    ...(terminal === undefined ? {} : { terminal }),
    ...(noBrowser === undefined ? {} : { noBrowser }),
    ...(id === undefined ? {} : { id: id.trim() }),
    ...(alias === undefined ? {} : { alias: alias.slice(0, 80) }),
  }
}

export function parseImportRefreshTokenRequest(value: unknown): ImportRefreshTokenRequest {
  if (!isRecord(value)) throw new TypeError('Invalid ImportRefreshTokenRequest')
  const mode = value.mode === undefined ? 'add' : value.mode
  if (mode !== 'add' && mode !== 'relogin') throw new TypeError('Invalid ImportRefreshTokenRequest.mode')
  const { id, alias, refreshToken } = value
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) throw new TypeError('Invalid ImportRefreshTokenRequest.id')
  if (alias !== undefined && typeof alias !== 'string') throw new TypeError('Invalid ImportRefreshTokenRequest.alias')
  if (mode === 'relogin' && !id) throw new TypeError('ImportRefreshTokenRequest.id is required for relogin')
  if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
    throw new TypeError('Invalid ImportRefreshTokenRequest.refreshToken')
  }
  return {
    mode,
    ...(id === undefined ? {} : { id: id.trim() }),
    ...(alias === undefined ? {} : { alias: alias.slice(0, 80) }),
    refreshToken: refreshToken.slice(0, 8192),
  }
}

export function parseSubmitCallbackRequest(value: unknown): SubmitCallbackRequest {
  if (!isRecord(value) || typeof value.callbackUrl !== 'string') throw new TypeError('Invalid SubmitCallbackRequest')
  return { callbackUrl: value.callbackUrl.slice(0, 4096) }
}

export function parseAccountIdRequest(value: unknown): AccountIdRequest {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim()) throw new TypeError('Invalid AccountIdRequest')
  return { id: value.id.trim() }
}

export function parseAccountsResult(value: unknown): AccountsResult {
  if (!isRecord(value)) throw new TypeError('Invalid AccountsResult')
  if (!Array.isArray(value.accounts)) throw new TypeError('Invalid AccountsResult.accounts')
  if (typeof value.activeAccountId !== 'string') throw new TypeError('Invalid AccountsResult.activeAccountId')
  if (!isRecord(value.auth) || typeof value.auth.phase !== 'string') throw new TypeError('Invalid AccountsResult.auth')
  if (value.auth.diagnosticLog !== undefined && (!Array.isArray(value.auth.diagnosticLog) || value.auth.diagnosticLog.length > 64 || !value.auth.diagnosticLog.every(line => typeof line === 'string' && line.length <= 512))) throw new TypeError('Invalid AccountsResult.auth.diagnosticLog')
  if (value.auth.manualCallback !== undefined && typeof value.auth.manualCallback !== 'boolean') throw new TypeError('Invalid AccountsResult.auth.manualCallback')
  if (value.terminalLoginAvailable !== undefined && typeof value.terminalLoginAvailable !== 'boolean') throw new TypeError('Invalid AccountsResult.terminalLoginAvailable')
  if (value.noBrowserLoginAvailable !== undefined && typeof value.noBrowserLoginAvailable !== 'boolean') throw new TypeError('Invalid AccountsResult.noBrowserLoginAvailable')
  if (value.cliAutoInstallAvailable !== undefined && typeof value.cliAutoInstallAvailable !== 'boolean') throw new TypeError('Invalid AccountsResult.cliAutoInstallAvailable')
  if (value.cliDownloadUrl !== undefined && typeof value.cliDownloadUrl !== 'string') throw new TypeError('Invalid AccountsResult.cliDownloadUrl')
  if (value.runtimeAvailable !== undefined && typeof value.runtimeAvailable !== 'boolean') throw new TypeError('Invalid AccountsResult.runtimeAvailable')
  if (
    value.resolvedBackend !== undefined
    && value.resolvedBackend !== 'standalone'
    && value.resolvedBackend !== 'cli'
    && value.resolvedBackend !== 'none'
  ) {
    throw new TypeError('Invalid AccountsResult.resolvedBackend')
  }
  if (typeof value.cliInstalled !== 'boolean') throw new TypeError('Invalid AccountsResult.cliInstalled')
  return value as unknown as AccountsResult
}

export function parseInstallCliResult(value: unknown): InstallCliResult {
  if (!isRecord(value) || typeof value.installed !== 'boolean' || typeof value.message !== 'string') {
    throw new TypeError('Invalid InstallCliResult')
  }
  return value as unknown as InstallCliResult
}

/* ── 共享 Typert Invocation 描述符 ──────────────────────────────────── */

const accountsResultCodec = strictCodec(`${PACKAGE_NAME}#AccountsResult`, parseAccountsResult)

/**
 * 构造直接 RPC 描述符。
 *
 * 注意：DSH `dsh-api-gateway` 客户端严格按 `values.length === descriptor.parameters.length`
 * 校验入参个数（`acceptsUndefined: true` 只允许显式传 `undefined`，不放行少传参数）。
 * 因此无参方法（`listAccounts` / `cancelAccountLogin` / `installCli`）必须声明 `parameters: []`。
 */
function directMethod(
  method: string,
  reqCodec: TypertCodec | undefined,
  resCodec: TypertCodec,
  acceptsUndefined = false,
): InvocationDescriptor {
  return {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/${method}`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method,
    invocation: { kind: 'direct' },
    parameters: reqCodec
      ? [{ name: 'request', wire: 'request', source: 'json', ...(acceptsUndefined ? { acceptsUndefined: true as const } : {}), codec: reqCodec }]
      : [],
    result: resCodec,
  }
}

export const ANTIGRAVITY_REMOTE_INVOCATIONS: readonly InvocationDescriptor[] = [
  directMethod(
    'readQuota',
    strictCodec(`${PACKAGE_NAME}#ReadQuotaRequest`, parseReadQuotaRequest),
    strictCodec(`${PACKAGE_NAME}#QuotaSnapshot`, parseQuotaSnapshot),
    true,
  ),
  directMethod(
    'listModels',
    strictCodec(`${PACKAGE_NAME}#ListModelsRequest`, parseListModelsRequest),
    strictCodec(`${PACKAGE_NAME}#ModelsResult`, parseModelsResult),
    true,
  ),
  directMethod('listAccounts', undefined, accountsResultCodec),
  directMethod(
    'startAccountLogin',
    strictCodec(`${PACKAGE_NAME}#StartLoginRequest`, parseStartLoginRequest),
    accountsResultCodec,
  ),
  directMethod(
    'importAccountRefreshToken',
    strictCodec(`${PACKAGE_NAME}#ImportRefreshTokenRequest`, parseImportRefreshTokenRequest),
    accountsResultCodec,
  ),
  directMethod(
    'submitAccountCallback',
    strictCodec(`${PACKAGE_NAME}#SubmitCallbackRequest`, parseSubmitCallbackRequest),
    accountsResultCodec,
  ),
  directMethod('cancelAccountLogin', undefined, accountsResultCodec),
  directMethod(
    'activateAccount',
    strictCodec(`${PACKAGE_NAME}#AccountIdRequest`, parseAccountIdRequest),
    accountsResultCodec,
  ),
  directMethod(
    'removeAccount',
    strictCodec(`${PACKAGE_NAME}#AccountIdRequest`, parseAccountIdRequest),
    accountsResultCodec,
  ),
  directMethod(
    'installCli',
    undefined,
    strictCodec(`${PACKAGE_NAME}#InstallCliResult`, parseInstallCliResult),
  ),
]
