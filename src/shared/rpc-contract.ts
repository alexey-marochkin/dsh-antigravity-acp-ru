import type { SettingsNamespaceView } from '@deepseek-ai/dsh-settings/types'
/**
 * Host 与 Web Client 共享的单一声明式 Typert RPC 契约（零 Node 依赖）。
 *
 * - 全部 15 个一元方法 + 1 个实时事件流方法（`watchEvents`）从同一张方法表派生；
 * - 所有请求与响应均做深层运行时校验（包括嵌套数组元素与联合枚举），杜绝浅校验强转；
 * - Host 与 Client 共享命名空间匹配辅助与类型推导，消除 4 处手工同步。
 */
import type {
  InvocationDescriptor,
  RemoteResult,
  RemoteStreamHandle,
  TypertCodec,
  TypertSchema,
} from '@deepseek-ai/dsh-typert-protocol'
import { isRecord } from './guards.js'

export const PACKAGE_NAME = '@devos-dsh/dsh-antigravity-acp-ru'
export const REMOTE_SERVICE_NAME = 'antigravity'
export const PROVIDER_ID = 'antigravity-acp'
export const SETTINGS_ENTRY_ID = 'llm-antigravity-acp'

// Выбор относится только к каталогу и квотам. Диалоги всегда идут по протоколу ACP.
export const MODEL_QUOTA_MODES = ['acp', 'cli'] as const
export type ModelQuotaMode = (typeof MODEL_QUOTA_MODES)[number]

// Профили без нового ключа используют прежнее поведение DevOS, независимо от acpBackend.
export function normalizeModelQuotaMode(value: unknown): ModelQuotaMode {
  return value === 'cli' ? 'cli' : 'acp'
}

export const QUOTA_PILL_PLACEMENTS = ['input-right', 'composer-dock'] as const
export type QuotaPillPlacement = (typeof QUOTA_PILL_PLACEMENTS)[number]
export const QUOTA_PILL_STYLES = ['bars', 'inline', 'compact'] as const
export type QuotaPillStyle = (typeof QUOTA_PILL_STYLES)[number]

// В старой конфигурации без размещения плашка была внутри поля ввода.
export function normalizeQuotaPillPlacement(raw: unknown): QuotaPillPlacement {
  return raw === 'composer-dock' ? 'composer-dock' : 'input-right'
}

// Сохраняем вариант из настроек, для неизвестного значения показываем линейки.
export function normalizeQuotaPillStyle(raw: unknown): QuotaPillStyle {
  return raw === 'inline' || raw === 'compact' ? raw : 'bars'
}

/** 兼容精确 `llm-antigravity-acp` 与带前缀 `include:llm-antigravity-acp`。 */
export function isMatchingSettingsNamespaceId(ns: string | undefined, activeNs?: string | null): boolean {
  if (!ns) return true
  if (activeNs && ns === activeNs) return true
  return ns === SETTINGS_ENTRY_ID || ns.endsWith(`:${SETTINGS_ENTRY_ID}`)
}

/** 从设置文档命名空间列表中定位本插件的条目。 */
export function matchSettingsNamespace<T extends Pick<SettingsNamespaceView, 'ns'>>(
  namespaces: readonly T[] | undefined,
): T | undefined {
  if (!namespaces?.length) return undefined
  return (
    namespaces.find((item) => item?.ns === SETTINGS_ENTRY_ID) ??
    namespaces.find((item) => typeof item?.ns === 'string' && item.ns.endsWith(`:${SETTINGS_ENTRY_ID}`))
  )
}

/* ── 共享 DTO 类型 ─────────────────────────────────────────────────── */

export type MessageParams = Record<string, string | number>

export interface LocalizedMessageFields {
  messageKey?: string
  messageParams?: MessageParams
}

export const QUOTA_ERROR_CODES = [
  'cli-missing',
  'account-missing',
  'token-missing',
  'gateway-unsupported',
  'region-unavailable',
  'verification-required',
  'request-failed',
  'bad-response',
] as const

export type QuotaErrorCode = (typeof QUOTA_ERROR_CODES)[number]

export interface QuotaBucket {
  name: string
  description?: string
  window?: string
  remainingFraction?: number
  remainingPct?: number
  remainingAmount?: number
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

export type QuotaSnapshotStatus = 'ok' | 'error' | 'loading'

export interface QuotaSnapshot {
  status: QuotaSnapshotStatus
  updatedAt: string
  accountId?: string
  plan?: string
  groups: QuotaGroup[]
  requestedModel?: string
  /** 缓存已超过 TTL、来自重启前磁盘快照，或正等待后台刷新替换。 */
  stale?: boolean
  /** Host 侧是否正在后台异步刷新（完成后通过 `watchEvents` 推送 `quota-updated`）。 */
  refreshing?: boolean
  error?: {
    code: QuotaErrorCode
    message: string
    messageKey?: string
    messageParams?: MessageParams
    verificationUrl?: string
  }
}

// Если принадлежность квоты больше не подтверждена, устаревшие проценты показывать нельзя.
export function quotaAccessLost(snapshot: QuotaSnapshot): boolean {
  const code = snapshot.error?.code
  return (
    snapshot.status === 'error' &&
    (code === 'token-missing' || code === 'account-missing' || code === 'gateway-unsupported')
  )
}

export const ACCOUNT_AUTH_KINDS = ['oauth', 'gateway'] as const
export type AccountAuthKind = (typeof ACCOUNT_AUTH_KINDS)[number]

export interface HostGatewayView {
  url: string
  host: string
  wireProtocol?: string
  defaultModelId?: string
}

export const ACCOUNT_LOGIN_METHODS = ['browser', 'cli'] as const
export type AccountLoginMethod = (typeof ACCOUNT_LOGIN_METHODS)[number]

export interface AccountView {
  id: string
  alias: string
  email?: string
  authKind?: AccountAuthKind
  gatewayHost?: string
  gatewayUrl?: string
  autoSyncHostConfig?: boolean
  hostSyncOutOfDate?: boolean
  acpQuotaReady?: boolean
  active: boolean
  ready: boolean
  createdAt: number
}

export const ACCOUNT_AUTH_PHASES = [
  'idle',
  'preparing',
  'waiting',
  'exchanging',
  'done',
  'failed',
  'cancelled',
] as const

export type AccountAuthPhase = (typeof ACCOUNT_AUTH_PHASES)[number]

export interface AccountAuthView extends LocalizedMessageFields {
  phase: AccountAuthPhase
  method?: AccountLoginMethod
  message?: string
  authUrl?: string
  accountId?: string
  startedAt?: number
}

export interface AccountsResult extends LocalizedMessageFields {
  accounts: AccountView[]
  activeAccountId: string | null
  auth: AccountAuthView
  cliInstalled: boolean
  hostGateway?: HostGatewayView
  message?: string
}

export interface ModelRowView {
  id: string
  name: string
}

export interface ModelsResult extends LocalizedMessageFields {
  status: 'ok' | 'error'
  models: ModelRowView[]
  reason?: 'no-account'
  message?: string
}

export interface InstallCliResult extends LocalizedMessageFields {
  installed: boolean
  message: string
}

export type StorageMaintenanceAction = 'compact' | 'clean-old'

export interface MaintainStorageRequest {
  action: StorageMaintenanceAction
  expectedAccountId?: string
}

export interface StorageStatsResult extends LocalizedMessageFields {
  status: 'ok' | 'error'
  accountId?: string
  alias?: string
  count: number
  totalSize: string
  backupsSize?: string
  message?: string
}

export const CLI_INSTALL_PHASES = ['manifest', 'downloading', 'verifying', 'writing'] as const

export type CliInstallPhase = (typeof CLI_INSTALL_PHASES)[number]

export interface CliInstallProgress {
  phase: CliInstallPhase
  version?: string
  downloadedBytes?: number
  totalBytes?: number
  percent?: number
  bytesPerSecond?: number
}

export const ANTIGRAVITY_EVENT_KINDS = [
  'accounts-changed',
  'auth-changed',
  'quota-invalidated',
  'quota-updated',
  'models-changed',
  'cli-install-progress',
] as const

export type AntigravityEventKind = (typeof ANTIGRAVITY_EVENT_KINDS)[number]

export interface AntigravityEvent {
  kind: AntigravityEventKind
  accountId?: string
  snapshot?: QuotaSnapshot
  message?: string
  installProgress?: CliInstallProgress
  timestamp: number
}

/* ── 请求类型 ──────────────────────────────────────────────────────── */

export type ReadQuotaMode = 'swr' | 'sync'

export interface ReadQuotaRequest {
  force?: boolean
  model?: string
  accountId?: string
  /** `'swr'` 毫秒级非阻塞返回并后台异步刷新推送；省略或 `'sync'` 保持同步等待语义。 */
  mode?: ReadQuotaMode
}

export interface ListModelsRequest {
  force?: boolean
}

export interface StartLoginRequest {
  mode: 'add' | 'relogin'
  method?: AccountLoginMethod
  id?: string
  alias?: string
}

export interface ImportRefreshTokenRequest {
  mode?: 'add' | 'relogin'
  id?: string
  alias?: string
  refreshToken: string
}

export const IMPORT_GATEWAY_SOURCES = ['host', 'json', 'manual'] as const
export type ImportGatewaySource = (typeof IMPORT_GATEWAY_SOURCES)[number]

export interface ImportGatewayConfigRequest {
  mode?: 'add' | 'relogin'
  id?: string
  alias?: string
  source: ImportGatewaySource
  autoSyncHostConfig?: boolean
  configJson?: string
  url?: string
  apiKey?: string
  wireProtocol?: string
  defaultModelId?: string
}

export interface SetAccountAutoSyncRequest {
  id: string
  enabled: boolean
}

export interface SubmitCallbackRequest {
  callbackUrl: string
}

export interface AccountIdRequest {
  id: string
}

/* ── 严格深层运行时校验（Host 与 Client 共用） ─────────────────────── */

const QUOTA_ERROR_CODE_SET = new Set<string>(QUOTA_ERROR_CODES)
const AUTH_PHASE_SET = new Set<string>(ACCOUNT_AUTH_PHASES)
const AUTH_KIND_SET = new Set<string>(ACCOUNT_AUTH_KINDS)
const LOGIN_METHOD_SET = new Set<string>(ACCOUNT_LOGIN_METHODS)
const IMPORT_GATEWAY_SOURCE_SET = new Set<string>(IMPORT_GATEWAY_SOURCES)
const CLI_INSTALL_PHASE_SET = new Set<string>(CLI_INSTALL_PHASES)
const EVENT_KIND_SET = new Set<string>(ANTIGRAVITY_EVENT_KINDS)

function strictCodec<T>(typeSymbol: string, parse: (value: unknown) => T): TypertCodec<T> {
  const schema: TypertSchema<T> = { parse }
  return { mode: 'strict', typeSymbol, create: () => schema }
}

function assertOptionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new TypeError(`Invalid ${label}`)
  return value
}

function assertOptionalFiniteNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`Invalid ${label}`)
  return value
}

function parseOptionalMessageParams(value: unknown, label: string): MessageParams | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new TypeError(`Invalid ${label}`)
  const out: MessageParams = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item))) {
      out[key] = item
    } else {
      throw new TypeError(`Invalid ${label}.${key}`)
    }
  }
  return out
}

function parseLocalizedFields(value: Record<string, unknown>, label: string): LocalizedMessageFields {
  const messageKey = assertOptionalString(value.messageKey, `${label}.messageKey`)
  const messageParams = parseOptionalMessageParams(value.messageParams, `${label}.messageParams`)
  return {
    ...(messageKey === undefined ? {} : { messageKey }),
    ...(messageParams === undefined ? {} : { messageParams }),
  }
}

function parseQuotaBucket(value: unknown): QuotaBucket {
  if (!isRecord(value)) throw new TypeError('Invalid QuotaBucket')
  if (typeof value.name !== 'string') throw new TypeError('Invalid QuotaBucket.name')
  if (typeof value.disabled !== 'boolean') throw new TypeError('Invalid QuotaBucket.disabled')
  const description = assertOptionalString(value.description, 'QuotaBucket.description')
  const win = assertOptionalString(value.window, 'QuotaBucket.window')
  const remainingFraction = assertOptionalFiniteNumber(value.remainingFraction, 'QuotaBucket.remainingFraction')
  const remainingPct = assertOptionalFiniteNumber(value.remainingPct, 'QuotaBucket.remainingPct')
  const remainingAmount = assertOptionalFiniteNumber(value.remainingAmount, 'QuotaBucket.remainingAmount')
  const resetTime = assertOptionalString(value.resetTime, 'QuotaBucket.resetTime')
  return {
    name: value.name,
    ...(description === undefined ? {} : { description }),
    ...(win === undefined ? {} : { window: win }),
    ...(remainingFraction === undefined ? {} : { remainingFraction }),
    ...(remainingPct === undefined ? {} : { remainingPct }),
    ...(remainingAmount === undefined ? {} : { remainingAmount }),
    ...(resetTime === undefined ? {} : { resetTime }),
    disabled: value.disabled,
  }
}

function parseQuotaGroup(value: unknown): QuotaGroup {
  if (!isRecord(value)) throw new TypeError('Invalid QuotaGroup')
  if (typeof value.name !== 'string') throw new TypeError('Invalid QuotaGroup.name')
  if (!Array.isArray(value.buckets)) throw new TypeError('Invalid QuotaGroup.buckets')
  const id = assertOptionalString(value.id, 'QuotaGroup.id')
  const description = assertOptionalString(value.description, 'QuotaGroup.description')
  let models: string[] | undefined
  if (value.models !== undefined) {
    if (!Array.isArray(value.models) || !value.models.every((m) => typeof m === 'string')) {
      throw new TypeError('Invalid QuotaGroup.models')
    }
    models = value.models
  }
  return {
    ...(id === undefined ? {} : { id }),
    name: value.name,
    ...(description === undefined ? {} : { description }),
    ...(models === undefined ? {} : { models }),
    buckets: value.buckets.map(parseQuotaBucket),
  }
}

export function parseReadQuotaRequest(value: unknown): ReadQuotaRequest | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError('Invalid ReadQuotaRequest')
  const { force, model, accountId, mode } = value
  if (force !== undefined && typeof force !== 'boolean') throw new TypeError('Invalid ReadQuotaRequest.force')
  if (model !== undefined && (typeof model !== 'string' || !model.trim()))
    throw new TypeError('Invalid ReadQuotaRequest.model')
  if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) {
    throw new TypeError('Invalid ReadQuotaRequest.accountId')
  }
  if (mode !== undefined && mode !== 'swr' && mode !== 'sync') {
    throw new TypeError('Invalid ReadQuotaRequest.mode')
  }
  return {
    ...(force === undefined ? {} : { force }),
    ...(model === undefined ? {} : { model: model.trim() }),
    ...(accountId === undefined ? {} : { accountId: accountId.trim() }),
    ...(mode === undefined ? {} : { mode }),
  }
}

export function parseQuotaSnapshot(value: unknown): QuotaSnapshot {
  if (!isRecord(value)) throw new TypeError('Invalid QuotaSnapshot')
  if (value.status !== 'ok' && value.status !== 'error' && value.status !== 'loading') {
    throw new TypeError('Invalid QuotaSnapshot.status')
  }
  if (typeof value.updatedAt !== 'string') throw new TypeError('Invalid QuotaSnapshot.updatedAt')
  if (!Array.isArray(value.groups)) throw new TypeError('Invalid QuotaSnapshot.groups')
  const accountId = assertOptionalString(value.accountId, 'QuotaSnapshot.accountId')
  const plan = assertOptionalString(value.plan, 'QuotaSnapshot.plan')
  const requestedModel = assertOptionalString(value.requestedModel, 'QuotaSnapshot.requestedModel')
  if (value.stale !== undefined && typeof value.stale !== 'boolean') {
    throw new TypeError('Invalid QuotaSnapshot.stale')
  }
  if (value.refreshing !== undefined && typeof value.refreshing !== 'boolean') {
    throw new TypeError('Invalid QuotaSnapshot.refreshing')
  }
  let error: QuotaSnapshot['error']
  if (value.error !== undefined) {
    if (!isRecord(value.error)) throw new TypeError('Invalid QuotaSnapshot.error')
    if (typeof value.error.code !== 'string' || !QUOTA_ERROR_CODE_SET.has(value.error.code)) {
      throw new TypeError('Invalid QuotaSnapshot.error.code')
    }
    if (typeof value.error.message !== 'string') throw new TypeError('Invalid QuotaSnapshot.error.message')
    const verificationUrl = assertOptionalString(value.error.verificationUrl, 'QuotaSnapshot.error.verificationUrl')
    const localized = parseLocalizedFields(value.error, 'QuotaSnapshot.error')
    error = {
      code: value.error.code as QuotaErrorCode,
      message: value.error.message,
      ...localized,
      ...(verificationUrl === undefined ? {} : { verificationUrl }),
    }
  }
  return {
    status: value.status,
    updatedAt: value.updatedAt,
    ...(accountId === undefined ? {} : { accountId }),
    ...(plan === undefined ? {} : { plan }),
    groups: value.groups.map(parseQuotaGroup),
    ...(requestedModel === undefined ? {} : { requestedModel }),
    ...(value.stale === undefined ? {} : { stale: value.stale }),
    ...(value.refreshing === undefined ? {} : { refreshing: value.refreshing }),
    ...(error === undefined ? {} : { error }),
  }
}

export function parseListModelsRequest(value: unknown): ListModelsRequest | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError('Invalid ListModelsRequest')
  if (value.force !== undefined && typeof value.force !== 'boolean') {
    throw new TypeError('Invalid ListModelsRequest.force')
  }
  return value.force === undefined ? {} : { force: value.force }
}

export function parseModelsResult(value: unknown): ModelsResult {
  if (!isRecord(value)) throw new TypeError('Invalid ModelsResult')
  if (value.status !== 'ok' && value.status !== 'error') throw new TypeError('Invalid ModelsResult.status')
  if (!Array.isArray(value.models)) throw new TypeError('Invalid ModelsResult.models')
  const models: ModelRowView[] = value.models.map((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') {
      throw new TypeError('Invalid ModelsResult.models item')
    }
    return { id: item.id, name: item.name }
  })
  const message = assertOptionalString(value.message, 'ModelsResult.message')
  const reason = value.reason === undefined ? undefined : value.reason
  if (reason !== undefined && reason !== 'no-account') {
    throw new TypeError('Invalid ModelsResult.reason')
  }
  const localized = parseLocalizedFields(value, 'ModelsResult')
  return {
    status: value.status,
    models,
    ...(reason === undefined ? {} : { reason }),
    ...(message === undefined ? {} : { message }),
    ...localized,
  }
}

export function parseStartLoginRequest(value: unknown): StartLoginRequest {
  if (!isRecord(value)) throw new TypeError('Invalid StartLoginRequest')
  if (value.mode !== 'add' && value.mode !== 'relogin') throw new TypeError('Invalid StartLoginRequest.mode')
  const { id, alias, method } = value
  if (method !== undefined && (typeof method !== 'string' || !LOGIN_METHOD_SET.has(method))) {
    throw new TypeError('Invalid StartLoginRequest.method')
  }
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) throw new TypeError('Invalid StartLoginRequest.id')
  if (alias !== undefined && typeof alias !== 'string') throw new TypeError('Invalid StartLoginRequest.alias')
  if (value.mode === 'relogin' && !id) throw new TypeError('StartLoginRequest.id is required for relogin')
  return {
    mode: value.mode,
    ...(method === undefined ? {} : { method: method as AccountLoginMethod }),
    ...(id === undefined ? {} : { id: id.trim() }),
    ...(alias === undefined ? {} : { alias: alias.slice(0, 80) }),
  }
}

export function parseImportRefreshTokenRequest(value: unknown): ImportRefreshTokenRequest {
  if (!isRecord(value)) throw new TypeError('Invalid ImportRefreshTokenRequest')
  const mode = value.mode === undefined ? 'add' : value.mode
  if (mode !== 'add' && mode !== 'relogin') throw new TypeError('Invalid ImportRefreshTokenRequest.mode')
  const { id, alias, refreshToken } = value
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) {
    throw new TypeError('Invalid ImportRefreshTokenRequest.id')
  }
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

export function parseImportGatewayConfigRequest(value: unknown): ImportGatewayConfigRequest {
  if (!isRecord(value)) throw new TypeError('Invalid ImportGatewayConfigRequest')
  const mode = value.mode === undefined ? 'add' : value.mode
  if (mode !== 'add' && mode !== 'relogin') throw new TypeError('Invalid ImportGatewayConfigRequest.mode')
  const { id, alias, source, autoSyncHostConfig, configJson, url, apiKey, wireProtocol, defaultModelId } = value
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) {
    throw new TypeError('Invalid ImportGatewayConfigRequest.id')
  }
  if (alias !== undefined && typeof alias !== 'string') {
    throw new TypeError('Invalid ImportGatewayConfigRequest.alias')
  }
  if (mode === 'relogin' && !id) {
    throw new TypeError('ImportGatewayConfigRequest.id is required for relogin')
  }
  if (typeof source !== 'string' || !IMPORT_GATEWAY_SOURCE_SET.has(source)) {
    throw new TypeError('Invalid ImportGatewayConfigRequest.source')
  }
  if (autoSyncHostConfig !== undefined && typeof autoSyncHostConfig !== 'boolean') {
    throw new TypeError('Invalid ImportGatewayConfigRequest.autoSyncHostConfig')
  }
  if (configJson !== undefined && typeof configJson !== 'string') {
    throw new TypeError('Invalid ImportGatewayConfigRequest.configJson')
  }
  if (url !== undefined && typeof url !== 'string') {
    throw new TypeError('Invalid ImportGatewayConfigRequest.url')
  }
  if (apiKey !== undefined && typeof apiKey !== 'string') {
    throw new TypeError('Invalid ImportGatewayConfigRequest.apiKey')
  }
  if (wireProtocol !== undefined && typeof wireProtocol !== 'string') {
    throw new TypeError('Invalid ImportGatewayConfigRequest.wireProtocol')
  }
  if (defaultModelId !== undefined && typeof defaultModelId !== 'string') {
    throw new TypeError('Invalid ImportGatewayConfigRequest.defaultModelId')
  }
  if (source === 'json' && !configJson?.trim()) {
    throw new TypeError('ImportGatewayConfigRequest.configJson is required for json source')
  }
  if (source === 'manual' && !url?.trim()) {
    throw new TypeError('ImportGatewayConfigRequest.url is required for manual source')
  }
  return {
    mode,
    ...(id === undefined ? {} : { id: id.trim() }),
    ...(alias === undefined ? {} : { alias: alias.slice(0, 80) }),
    source: source as ImportGatewaySource,
    ...(autoSyncHostConfig === undefined ? {} : { autoSyncHostConfig }),
    ...(configJson === undefined ? {} : { configJson: configJson.slice(0, 256 * 1024) }),
    ...(url === undefined ? {} : { url: url.slice(0, 2048) }),
    ...(apiKey === undefined ? {} : { apiKey: apiKey.slice(0, 8192) }),
    ...(wireProtocol === undefined ? {} : { wireProtocol: wireProtocol.slice(0, 128) }),
    ...(defaultModelId === undefined ? {} : { defaultModelId: defaultModelId.slice(0, 256) }),
  }
}

export function parseSetAccountAutoSyncRequest(value: unknown): SetAccountAutoSyncRequest {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim() || typeof value.enabled !== 'boolean') {
    throw new TypeError('Invalid SetAccountAutoSyncRequest')
  }
  return { id: value.id.trim(), enabled: value.enabled }
}

export function parseSubmitCallbackRequest(value: unknown): SubmitCallbackRequest {
  if (!isRecord(value) || typeof value.callbackUrl !== 'string') {
    throw new TypeError('Invalid SubmitCallbackRequest')
  }
  return { callbackUrl: value.callbackUrl.slice(0, 4096) }
}

export function parseAccountIdRequest(value: unknown): AccountIdRequest {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim()) {
    throw new TypeError('Invalid AccountIdRequest')
  }
  return { id: value.id.trim() }
}

function parseHostGatewayView(value: unknown): HostGatewayView {
  if (!isRecord(value)) throw new TypeError('Invalid HostGatewayView')
  if (typeof value.url !== 'string') throw new TypeError('Invalid HostGatewayView.url')
  if (typeof value.host !== 'string') throw new TypeError('Invalid HostGatewayView.host')
  const wireProtocol = assertOptionalString(value.wireProtocol, 'HostGatewayView.wireProtocol')
  const defaultModelId = assertOptionalString(value.defaultModelId, 'HostGatewayView.defaultModelId')
  return {
    url: value.url,
    host: value.host,
    ...(wireProtocol === undefined ? {} : { wireProtocol }),
    ...(defaultModelId === undefined ? {} : { defaultModelId }),
  }
}

function parseAccountView(value: unknown): AccountView {
  if (!isRecord(value)) throw new TypeError('Invalid AccountView')
  if (typeof value.id !== 'string') throw new TypeError('Invalid AccountView.id')
  if (typeof value.alias !== 'string') throw new TypeError('Invalid AccountView.alias')
  const email = assertOptionalString(value.email, 'AccountView.email')
  const authKind = assertOptionalString(value.authKind, 'AccountView.authKind')
  if (authKind !== undefined && !AUTH_KIND_SET.has(authKind)) {
    throw new TypeError('Invalid AccountView.authKind')
  }
  const gatewayHost = assertOptionalString(value.gatewayHost, 'AccountView.gatewayHost')
  const gatewayUrl = assertOptionalString(value.gatewayUrl, 'AccountView.gatewayUrl')
  if (value.autoSyncHostConfig !== undefined && typeof value.autoSyncHostConfig !== 'boolean') {
    throw new TypeError('Invalid AccountView.autoSyncHostConfig')
  }
  if (value.hostSyncOutOfDate !== undefined && typeof value.hostSyncOutOfDate !== 'boolean') {
    throw new TypeError('Invalid AccountView.hostSyncOutOfDate')
  }
  if (value.acpQuotaReady !== undefined && typeof value.acpQuotaReady !== 'boolean') {
    throw new TypeError('Invalid AccountView.acpQuotaReady')
  }
  if (typeof value.active !== 'boolean') throw new TypeError('Invalid AccountView.active')
  if (typeof value.ready !== 'boolean') throw new TypeError('Invalid AccountView.ready')
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) {
    throw new TypeError('Invalid AccountView.createdAt')
  }
  return {
    id: value.id,
    alias: value.alias,
    ...(email === undefined ? {} : { email }),
    ...(authKind === undefined ? {} : { authKind: authKind as AccountAuthKind }),
    ...(gatewayHost === undefined ? {} : { gatewayHost }),
    ...(gatewayUrl === undefined ? {} : { gatewayUrl }),
    ...(value.autoSyncHostConfig === undefined ? {} : { autoSyncHostConfig: value.autoSyncHostConfig }),
    ...(value.hostSyncOutOfDate === undefined ? {} : { hostSyncOutOfDate: value.hostSyncOutOfDate }),
    ...(value.acpQuotaReady === undefined ? {} : { acpQuotaReady: value.acpQuotaReady }),
    active: value.active,
    ready: value.ready,
    createdAt: value.createdAt,
  }
}

function parseAccountAuthView(value: unknown): AccountAuthView {
  if (!isRecord(value)) throw new TypeError('Invalid AccountAuthView')
  if (typeof value.phase !== 'string' || !AUTH_PHASE_SET.has(value.phase)) {
    throw new TypeError('Invalid AccountAuthView.phase')
  }
  const method = assertOptionalString(value.method, 'AccountAuthView.method')
  if (method !== undefined && !LOGIN_METHOD_SET.has(method)) {
    throw new TypeError('Invalid AccountAuthView.method')
  }
  const message = assertOptionalString(value.message, 'AccountAuthView.message')
  const localized = parseLocalizedFields(value, 'AccountAuthView')
  const authUrl = assertOptionalString(value.authUrl, 'AccountAuthView.authUrl')
  const accountId = assertOptionalString(value.accountId, 'AccountAuthView.accountId')
  const startedAt = assertOptionalFiniteNumber(value.startedAt, 'AccountAuthView.startedAt')
  return {
    phase: value.phase as AccountAuthPhase,
    ...(method === undefined ? {} : { method: method as AccountLoginMethod }),
    ...(message === undefined ? {} : { message }),
    ...localized,
    ...(authUrl === undefined ? {} : { authUrl }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(startedAt === undefined ? {} : { startedAt }),
  }
}

export function parseAccountsResult(value: unknown): AccountsResult {
  if (!isRecord(value)) throw new TypeError('Invalid AccountsResult')
  if (!Array.isArray(value.accounts)) throw new TypeError('Invalid AccountsResult.accounts')
  if (value.activeAccountId !== null && typeof value.activeAccountId !== 'string') {
    throw new TypeError('Invalid AccountsResult.activeAccountId')
  }
  if (typeof value.cliInstalled !== 'boolean') throw new TypeError('Invalid AccountsResult.cliInstalled')
  const hostGateway = value.hostGateway === undefined ? undefined : parseHostGatewayView(value.hostGateway)
  const message = assertOptionalString(value.message, 'AccountsResult.message')
  const localized = parseLocalizedFields(value, 'AccountsResult')
  return {
    accounts: value.accounts.map(parseAccountView),
    activeAccountId: value.activeAccountId,
    auth: parseAccountAuthView(value.auth),
    cliInstalled: value.cliInstalled,
    ...(hostGateway === undefined ? {} : { hostGateway }),
    ...(message === undefined ? {} : { message }),
    ...localized,
  }
}

export function parseInstallCliResult(value: unknown): InstallCliResult {
  if (!isRecord(value) || typeof value.installed !== 'boolean' || typeof value.message !== 'string') {
    throw new TypeError('Invalid InstallCliResult')
  }
  const localized = parseLocalizedFields(value, 'InstallCliResult')
  return { installed: value.installed, message: value.message, ...localized }
}

export function parseMaintainStorageRequest(value: unknown): MaintainStorageRequest {
  if (!isRecord(value) || (value.action !== 'compact' && value.action !== 'clean-old')) {
    throw new TypeError('Invalid MaintainStorageRequest')
  }
  const expectedAccountId = assertOptionalString(value.expectedAccountId, 'MaintainStorageRequest.expectedAccountId')
  return { action: value.action, ...(expectedAccountId === undefined ? {} : { expectedAccountId }) }
}

export function parseStorageStatsResult(value: unknown): StorageStatsResult {
  if (!isRecord(value)) throw new TypeError('Invalid StorageStatsResult')
  if (value.status !== 'ok' && value.status !== 'error') throw new TypeError('Invalid StorageStatsResult.status')
  if (typeof value.count !== 'number' || !Number.isFinite(value.count)) {
    throw new TypeError('Invalid StorageStatsResult.count')
  }
  if (typeof value.totalSize !== 'string') throw new TypeError('Invalid StorageStatsResult.totalSize')
  const backupsSize = assertOptionalString(value.backupsSize, 'StorageStatsResult.backupsSize')
  const accountId = assertOptionalString(value.accountId, 'StorageStatsResult.accountId')
  const alias = assertOptionalString(value.alias, 'StorageStatsResult.alias')
  const message = assertOptionalString(value.message, 'StorageStatsResult.message')
  const localized = parseLocalizedFields(value, 'StorageStatsResult')
  return {
    status: value.status,
    count: value.count,
    totalSize: value.totalSize,
    ...(accountId === undefined ? {} : { accountId }),
    ...(alias === undefined ? {} : { alias }),
    ...(backupsSize === undefined ? {} : { backupsSize }),
    ...(message === undefined ? {} : { message }),
    ...localized,
  }
}

function assertOptionalNonNegativeNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`Invalid ${field}`)
  }
  return value
}

export function parseCliInstallProgress(value: unknown): CliInstallProgress {
  if (!isRecord(value)) throw new TypeError('Invalid CliInstallProgress')
  if (typeof value.phase !== 'string' || !CLI_INSTALL_PHASE_SET.has(value.phase)) {
    throw new TypeError('Invalid CliInstallProgress.phase')
  }
  const version = assertOptionalString(value.version, 'CliInstallProgress.version')
  const downloadedBytes = assertOptionalNonNegativeNumber(value.downloadedBytes, 'CliInstallProgress.downloadedBytes')
  const totalBytes = assertOptionalNonNegativeNumber(value.totalBytes, 'CliInstallProgress.totalBytes')
  const percent = assertOptionalNonNegativeNumber(value.percent, 'CliInstallProgress.percent')
  if (percent !== undefined && percent > 100) {
    throw new TypeError('Invalid CliInstallProgress.percent')
  }
  const bytesPerSecond = assertOptionalNonNegativeNumber(value.bytesPerSecond, 'CliInstallProgress.bytesPerSecond')
  return {
    phase: value.phase as CliInstallPhase,
    ...(version === undefined ? {} : { version }),
    ...(downloadedBytes === undefined ? {} : { downloadedBytes }),
    ...(totalBytes === undefined ? {} : { totalBytes }),
    ...(percent === undefined ? {} : { percent }),
    ...(bytesPerSecond === undefined ? {} : { bytesPerSecond }),
  }
}

export function parseAntigravityEvent(value: unknown): AntigravityEvent {
  if (!isRecord(value)) throw new TypeError('Invalid AntigravityEvent')
  if (typeof value.kind !== 'string' || !EVENT_KIND_SET.has(value.kind)) {
    throw new TypeError('Invalid AntigravityEvent.kind')
  }
  const accountId = assertOptionalString(value.accountId, 'AntigravityEvent.accountId')
  const snapshot = value.snapshot === undefined ? undefined : parseQuotaSnapshot(value.snapshot)
  const message = assertOptionalString(value.message, 'AntigravityEvent.message')
  const installProgress =
    value.installProgress === undefined ? undefined : parseCliInstallProgress(value.installProgress)
  if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) {
    throw new TypeError('Invalid AntigravityEvent.timestamp')
  }
  return {
    kind: value.kind as AntigravityEventKind,
    ...(accountId === undefined ? {} : { accountId }),
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(message === undefined ? {} : { message }),
    ...(installProgress === undefined ? {} : { installProgress }),
    timestamp: value.timestamp,
  }
}

/* ── 单一声明式方法表与自动派生的 Typert 描述符 ─────────────────────── */

const accountsResultCodec = strictCodec(`${PACKAGE_NAME}#AccountsResult`, parseAccountsResult)
const storageStatsCodec = strictCodec(`${PACKAGE_NAME}#StorageStatsResult`, parseStorageStatsResult)

interface UnaryMethodSpec {
  readonly kind: 'unary'
  readonly req?: {
    readonly typeSymbol: string
    readonly parse: (value: unknown) => unknown
    readonly optional?: boolean
  }
  readonly res: InvocationDescriptor['result']
}

interface StreamMethodSpec {
  readonly kind: 'stream'
  readonly res: InvocationDescriptor['result']
}

type AnyMethodSpec = UnaryMethodSpec | StreamMethodSpec

export const ANTIGRAVITY_RPC_SPEC = {
  readQuota: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#ReadQuotaRequest`, parse: parseReadQuotaRequest, optional: true },
    res: strictCodec(`${PACKAGE_NAME}#QuotaSnapshot`, parseQuotaSnapshot),
  },
  listModels: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#ListModelsRequest`, parse: parseListModelsRequest, optional: true },
    res: strictCodec(`${PACKAGE_NAME}#ModelsResult`, parseModelsResult),
  },
  listAccounts: { kind: 'unary', res: accountsResultCodec },
  startAccountLogin: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#StartLoginRequest`, parse: parseStartLoginRequest },
    res: accountsResultCodec,
  },
  importAccountRefreshToken: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#ImportRefreshTokenRequest`, parse: parseImportRefreshTokenRequest },
    res: accountsResultCodec,
  },
  importAccountGateway: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#ImportGatewayConfigRequest`, parse: parseImportGatewayConfigRequest },
    res: accountsResultCodec,
  },
  syncAccountHostGateway: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#AccountIdRequest`, parse: parseAccountIdRequest },
    res: accountsResultCodec,
  },
  setAccountAutoSync: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#SetAccountAutoSyncRequest`, parse: parseSetAccountAutoSyncRequest },
    res: accountsResultCodec,
  },
  submitAccountCallback: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#SubmitCallbackRequest`, parse: parseSubmitCallbackRequest },
    res: accountsResultCodec,
  },
  cancelAccountLogin: { kind: 'unary', res: accountsResultCodec },
  activateAccount: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#AccountIdRequest`, parse: parseAccountIdRequest },
    res: accountsResultCodec,
  },
  removeAccount: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#AccountIdRequest`, parse: parseAccountIdRequest },
    res: accountsResultCodec,
  },
  installCli: {
    kind: 'unary',
    res: strictCodec(`${PACKAGE_NAME}#InstallCliResult`, parseInstallCliResult),
  },
  getStorageStats: { kind: 'unary', res: storageStatsCodec },
  maintainStorage: {
    kind: 'unary',
    req: { typeSymbol: `${PACKAGE_NAME}#MaintainStorageRequest`, parse: parseMaintainStorageRequest },
    res: storageStatsCodec,
  },
  watchEvents: {
    kind: 'stream',
    res: strictCodec(`${PACKAGE_NAME}#AntigravityEvent`, parseAntigravityEvent),
  },
} as const satisfies Record<string, AnyMethodSpec>

export type AntigravityRpcMethodName = keyof typeof ANTIGRAVITY_RPC_SPEC

type RemoteMethod<S extends AnyMethodSpec> =
  S['res'] extends TypertCodec<infer Output>
    ? S extends StreamMethodSpec
      ? (signal?: AbortSignal) => RemoteStreamHandle<Output, never>
      : (
          ...args: S extends { req: { parse: (value: unknown) => infer R } }
            ? S extends { req: { optional: true } }
              ? [req?: R]
              : [req: R]
            : []
        ) => Promise<RemoteResult<Output>>
    : never

/** 命名空间注入后方法全部可用；只有声明 optional 的请求参数可省略。 */
export type AntigravityRawRemoteFace = {
  [K in AntigravityRpcMethodName]: RemoteMethod<(typeof ANTIGRAVITY_RPC_SPEC)[K]>
}

function buildInvocationDescriptor(method: string, spec: AnyMethodSpec): InvocationDescriptor {
  if (spec.kind === 'stream') {
    return {
      id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/${method}`,
      service: REMOTE_SERVICE_NAME,
      namespace: REMOTE_SERVICE_NAME,
      method,
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [],
      cancellation: { parameter: 'signal' },
      result: spec.res,
    }
  }
  return {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/${method}`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method,
    invocation: { kind: 'direct' },
    parameters: spec.req
      ? [
          {
            name: 'request',
            wire: 'request',
            source: 'json',
            ...(spec.req.optional ? { acceptsUndefined: true as const } : {}),
            codec: strictCodec(spec.req.typeSymbol, spec.req.parse),
          },
        ]
      : [],
    result: spec.res,
  }
}

export const ANTIGRAVITY_REMOTE_INVOCATIONS: readonly InvocationDescriptor[] = Object.entries(ANTIGRAVITY_RPC_SPEC).map(
  ([method, spec]) => buildInvocationDescriptor(method, spec),
)
