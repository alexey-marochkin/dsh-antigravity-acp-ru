/**
 * 额度展示与输入框旁额度药丸（基于 dsh-provider-ui 统一组件）。
 *
 * - 保留未知额度组（不静默丢弃），支持前端切模型零重复请求；
 * - 额度药丸支持点击弹出 fixed popover（经 portal 挂载到 `document.body`）查看全部额度组与手动刷新。
 */
import React from 'react'
import { ComposerQuotaPill, KeyValueRow, Notice, QuotaProgressBar, resolveQuotaTone } from 'dsh-provider-ui'
import {
  bucketPercentage,
  groupedQuotas as groupQuotaEntries,
  matchQuotaGroupForModel,
  modelDisplayGroup,
  resolveQuotaGroupForModel,
} from '../shared/model-groups.js'
import type { GroupedQuotaEntry, QuotaGroupMatch } from '../shared/model-groups.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import type { CreditsSnapshot, QuotaBucket, QuotaSnapshot } from '../shared/rpc-contract.js'
import { createStaticTranslator, useClientTranslator } from './i18n.js'
import type { ClientLocaleServiceLike, TranslateFn } from './i18n.js'
import { DEFAULT_HOST_LOCALIZE, useHostMessageLocalizer } from './host-message.js'
import type { HostMessageLocalizer } from './host-message.js'
import type { ActiveAccountSummary, AntigravityClientApi, CurrentQuotaSnapshot } from './remote.js'

const POLL_INTERVAL_MS = 180_000
const DEFAULT_T = createStaticTranslator('ru')
const GENERATED_ALIAS_RE = /^(?:\u8d26\u53f7|Аккаунт|Account)\s+(\d+)$/i

export { bucketPercentage, matchQuotaGroupForModel, resolveQuotaGroupForModel }
export type { GroupedQuotaEntry, QuotaGroupMatch }

export function windowLabel(bucket: QuotaBucket, t: TranslateFn = DEFAULT_T): string {
  const win = bucket.window?.toLowerCase()
  if (win === '5h' || /five\s*hour|5\s*h/i.test(bucket.name)) return t('quota.window5h')
  if (win === 'weekly' || win === '7d' || /week/i.test(bucket.name)) return t('quota.windowWeekly')
  return bucket.name || t('quota.windowDefault')
}

function resetCountdown(resetTime: string | undefined, t: TranslateFn): string {
  if (!resetTime) return ''
  const target = Date.parse(resetTime)
  if (!Number.isFinite(target)) return resetTime
  const diffMs = target - Date.now()
  if (diffMs <= 0) return t('quota.resetSoon')
  const minutes = Math.ceil(diffMs / 60_000)
  if (minutes < 60) return t('quota.resetMin', { m: minutes })
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) return remMin > 0 ? t('quota.resetHourMin', { h: hours, m: remMin }) : t('quota.resetHour', { h: hours })
  const days = Math.floor(hours / 24)
  return t('quota.resetDayHour', { d: days, h: hours % 24 })
}

/**
 * 将后端返回的额度组按预设家族聚合，同时保留未命中预设家族的原始组（绝不静默丢弃）。
 */
export function groupedQuotas(
  data: QuotaSnapshot | null | undefined,
  t: TranslateFn = DEFAULT_T,
): GroupedQuotaEntry[] {
  return groupQuotaEntries(data, t('quota.otherGroup'))
}

export function CreditsDetails({
  credits,
  pending,
  t = DEFAULT_T,
  localize = DEFAULT_HOST_LOCALIZE,
}: {
  credits?: CreditsSnapshot
  pending: boolean
  t?: TranslateFn
  localize?: HostMessageLocalizer
}) {
  if (credits?.error?.code === 'cli-disabled') return null
  const valid = credits?.status === 'ok' && typeof credits.remainingCredits === 'number' && Number.isSafeInteger(credits.remainingCredits) && credits.remainingCredits >= 0
  const label = valid
    ? credits.remainingCredits!.toLocaleString()
    : pending
      ? t('quota.loading')
      : credits?.status === 'error'
        ? t('quota.queryFailed')
        : t('quota.notProvided')
  return (
    <section
      aria-label={t('quota.creditsAria')}
      style={{ padding: '8px 0 0', borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16))' }}
    >
      <KeyValueRow label={<strong>{t('quota.creditsLabel')}</strong>} value={label} />
      {!valid && credits?.error?.message ? (
        <div className="dpui-field-desc" style={{ marginTop: '2px' }}>{localize(credits.error.message)}</div>
      ) : null}
    </section>
  )
}

export function QuotaDetails({
  data,
  showCredits = true,
  t = DEFAULT_T,
  localize = DEFAULT_HOST_LOCALIZE,
}: {
  data: QuotaSnapshot | null
  showCredits?: boolean
  t?: TranslateFn
  localize?: HostMessageLocalizer
}) {
  const groups = groupedQuotas(data, t)
  return (
    <div style={{ display: 'grid', gap: '10px' }}>
      {data?.status === 'error' && data.error?.message ? (
        <Notice kind="error">{localize(data.error.message)}</Notice>
      ) : null}
      {groups.length > 0 ? (
        groups.map((group) => (
          <section key={group.key} aria-label={localize(group.name)} style={{ display: 'grid', gap: '6px' }}>
            <strong style={{ fontSize: '12px' }}>{localize(group.name)}</strong>
            {group.buckets.length > 0 ? (
              <div style={{ display: 'grid', gap: '6px' }}>
                {group.buckets.map((bucket, idx) => {
                  const pct = bucketPercentage(bucket)
                  const value = bucket.disabled ? t('quota.disabled') : pct === undefined ? t('quota.unknown') : `${Math.round(pct)}%`
                  return (
                    <div key={`${group.key}-${idx}`} style={{ display: 'grid', gap: '3px' }}>
                      <KeyValueRow label={localize(windowLabel(bucket, t))} value={value} />
                      <QuotaProgressBar
                        pct={pct}
                        disabled={bucket.disabled}
                        label={`${localize(group.name)} ${localize(windowLabel(bucket, t))}${t('quota.remainingSuffix')}`}
                      />
                      {bucket.resetTime || bucket.disabled ? (
                        <div className="dpui-field-desc">
                          {bucket.disabled ? (bucket.description ?? t('quota.disabledWindow')) : resetCountdown(bucket.resetTime, t)}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ) : (
              <span className="dpui-field-desc">{t('quota.noBuckets')}</span>
            )}
          </section>
        ))
      ) : data?.status !== 'error' ? (
        <span className="dpui-field-desc">{data ? t('quota.noData') : t('quota.loadingQuota')}</span>
      ) : null}
      {showCredits ? <CreditsDetails credits={data?.credits} pending={!data} t={t} localize={localize} /> : null}
    </div>
  )
}

export interface ModelDirectoryStoreLike {
  subscribe(listener: () => void): () => void
  getSnapshot(): { current?: { provider?: string; model?: string } } | undefined
}

/** Короткий идентификатор активного аккаунта для компактной плашки квоты у поля ввода. */
export function formatPillAccountLabel(
  account: ActiveAccountSummary | undefined,
  t: TranslateFn = DEFAULT_T,
): string | undefined {
  if (!account) return undefined
  const alias = account.alias.trim()
  const email = account.email?.trim()
  const shortEmail = (raw: string): string => {
    const at = raw.indexOf('@')
    if (at <= 0) return raw
    const local = raw.slice(0, at)
    const domain = raw.slice(at + 1)
    if (account.duplicateEmailLocalPart && domain) {
      const domainHead = domain.split('.')[0] || domain
      return `${local}@${domainHead}`
    }
    return local
  }
  if (alias && !GENERATED_ALIAS_RE.test(alias) && !alias.includes('@')) {
    return alias
  }
  if (email && email.includes('@')) {
    return shortEmail(email)
  }
  if (alias && alias.includes('@')) {
    return shortEmail(alias)
  }
  const num = GENERATED_ALIAS_RE.exec(alias)?.[1]
  if (num) return t('quota.accountShortNumber', { number: num })
  return alias || account.id.slice(0, 8)
}

/** Полное отображаемое имя активного аккаунта для всплывающей подсказки и поповера квоты. */
export function formatFullAccountLabel(
  account: ActiveAccountSummary | undefined,
  t: TranslateFn = DEFAULT_T,
): string | undefined {
  if (!account) return undefined
  const alias = account.alias.trim()
  const num = GENERATED_ALIAS_RE.exec(alias)?.[1]
  const displayAlias = num ? t('accounts.numbered', { number: num }) : alias
  if (account.email && displayAlias && displayAlias.toLowerCase() !== account.email.toLowerCase()) {
    return `${displayAlias} (${account.email})`
  }
  return account.email || displayAlias || account.id
}

export function AgYQuotaPill({
  store,
  api,
  locale,
}: {
  store: ModelDirectoryStoreLike
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const localize = useHostMessageLocalizer(locale)
  const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const isAcp = snapshot?.current?.provider === PROVIDER_ID
  const model = snapshot?.current?.model
  const [data, setData] = React.useState<CurrentQuotaSnapshot | null>(null)
  const [refreshing, setRefreshing] = React.useState(false)
  const [noAccount, setNoAccount] = React.useState(false)
  const loadRef = React.useRef<((force: boolean) => Promise<void>) | undefined>(undefined)

  // 同账号下切模型不重发 RPC：单次快照已含所有额度组，仅前端切换展示分组。
  React.useEffect(() => {
    if (!isAcp) return
    let alive = true
    let version = 0
    const load = async (force: boolean) => {
      const request = ++version
      if (force) setRefreshing(true)
      try {
        const value = await api.readCurrentQuota({ force })
        if (alive && request === version) {
          setNoAccount(!value)
          setData(value)
        }
      } catch (error) {
        if (alive && request === version) {
          setNoAccount(false)
          setData({
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            error: { code: 'request-failed', message: error instanceof Error ? error.message : String(error) },
          })
        }
      } finally {
        if (alive && request === version) setRefreshing(false)
      }
    }
    loadRef.current = load
    void load(false)
    const offQuota = api.subscribeCurrentQuota((next) => { if (alive) setData(next) })
    const offAccount = api.subscribeAccountChanged(() => { setNoAccount(false); void load(false) })
    const timer = setInterval(() => { void load(false) }, POLL_INTERVAL_MS)
    return () => {
      alive = false
      loadRef.current = undefined
      offQuota()
      offAccount()
      clearInterval(timer)
    }
  }, [api, isAcp])

  if (!isAcp) return null
  if (noAccount) return <span className="dpui-field-desc">{t('accounts.noActive')}</span>

  const groups = groupedQuotas(data, t)
  const activeModel = model ?? data?.requestedModel
  const matched = resolveQuotaGroupForModel(groups, activeModel)
  const group = matched?.group
  const buckets = group?.buckets ?? []
  const usable = buckets.filter((b) => !b.disabled && bucketPercentage(b) !== undefined)
  const worst = usable.length > 0 ? Math.min(...usable.map((b) => bucketPercentage(b)!)) : undefined
  const failed = data?.status === 'error'
  const familyName = localize(group?.name
    ?? (activeModel ? modelDisplayGroup(activeModel, t('quota.windowDefault')).name : t('quota.windowDefault')))
  const accountChip = formatPillAccountLabel(data?.account, t)
  const accountFull = formatFullAccountLabel(data?.account, t)
  const pillLabel = accountChip ? (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', minWidth: 0, maxWidth: '100%' }}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
        {familyName}
      </span>
      <span aria-hidden="true" style={{ opacity: 0.45, flexShrink: 0 }}>·</span>
      <span
        className="antigravity-usage-account"
        style={{
          fontWeight: 500,
          opacity: 0.78,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          maxWidth: '96px',
          flexShrink: 1,
          minWidth: '28px',
        }}
      >
        {accountChip}
      </span>
    </span>
  ) : familyName
  const value = failed
    ? t('quota.readFailed')
    : !data
      ? t('quota.reading')
      : !group
        ? t('quota.unknown')
        : worst === undefined
          ? (buckets.some((b) => b.disabled) ? t('quota.disabled') : t('quota.unknown'))
          : `${Math.round(worst)}%`
  const tone = failed ? 'error' : resolveQuotaTone(worst)
  const fallbackSuffix = matched?.matchKind === 'family-fallback' ? ` (${t('quota.fallbackHint')})` : ''
  const errorText = data?.error?.message ? localize(data.error.message) : ''
  const accountTitlePrefix = accountFull ? `${accountFull} · ` : ''
  const label = failed
    ? `${accountTitlePrefix}${familyName} ${t('quota.readFailed')}${errorText ? `：${errorText}` : ''}`
    : `${accountTitlePrefix}${familyName}${fallbackSuffix} ${value}${buckets.length ? ` · ${buckets.map((b) => `${localize(windowLabel(b, t))} ${b.disabled ? t('quota.disabled') : bucketPercentage(b) === undefined ? t('quota.unknown') : `${Math.round(bucketPercentage(b)!)}%`}`).join(' · ')}` : ''}`

  return (
    <ComposerQuotaPill
      className="antigravity-usage-pill"
      label={pillLabel}
      value={value}
      ariaLabel={label}
      title={label}
      tone={tone}
      miniBars={buckets.map((bucket) => ({
        pct: bucketPercentage(bucket),
        disabled: bucket.disabled,
        label: `${familyName} ${localize(windowLabel(bucket, t))}${t('quota.remainingSuffix')}`,
      }))}
      popoverTitle={data?.plan ? `${t('accounts.planPrefix')}${data.plan}` : t('quota.popoverTitle')}
      popoverAriaLabel={t('quota.popoverTitle')}
      onRefresh={() => { void loadRef.current?.(true) }}
      refreshing={refreshing}
      refreshLabel={t('quota.refresh')}
      refreshingLabel={t('accounts.refreshing')}
      closeLabel={t('quota.close')}
    >
      {accountFull ? (
        <div style={{ paddingBottom: '6px', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16))' }}>
          <KeyValueRow label={<strong>{t('quota.accountLabel')}</strong>} value={accountFull} />
        </div>
      ) : null}
      <QuotaDetails data={data} showCredits={true} t={t} localize={localize} />
    </ComposerQuotaPill>
  )
}
