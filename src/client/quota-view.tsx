/**
 * 额度展示与输入框旁额度药丸（基于 dsh-provider-ui 统一组件）。
 *
 * - 保留未知额度组（不静默丢弃），支持前端切模型零重复请求；
 * - 额度药丸支持点击弹出 fixed popover（经 portal 挂载到 `document.body`）查看全部额度组与手动刷新。
 */
import React from 'react'
import {
  Button,
  KeyValueRow,
  Notice,
  QuotaProgressBar,
  StatusDot,
  mountProviderUiStyles,
  renderInBodyPortal,
  resolveQuotaTone,
} from 'dsh-provider-ui'
import {
  bucketPercentage,
  groupedQuotas as groupQuotaEntries,
  matchQuotaGroupForModel,
  modelDisplayGroup,
  resolveQuotaGroupForModel,
} from '../shared/model-groups.js'
import type { GroupedQuotaEntry, QuotaGroupMatch } from '../shared/model-groups.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import type {
  CreditsSnapshot,
  QuotaBucket,
  QuotaPillPlacement,
  QuotaPillStyle,
  QuotaSnapshot,
} from '../shared/rpc-contract.js'
import { createStaticTranslator, useClientTranslator } from './i18n.js'
import type { ClientLocaleServiceLike, TranslateFn } from './i18n.js'
import { DEFAULT_HOST_LOCALIZE, useHostMessageLocalizer } from './host-message.js'
import type { HostMessageLocalizer } from './host-message.js'
import { DEFAULT_QUOTA_PILL_SETTINGS } from './remote.js'
import type {
  ActiveAccountSummary,
  AntigravityClientApi,
  CurrentQuotaSnapshot,
  QuotaPillSettings,
} from './remote.js'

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

const NOOP_SUBSCRIBE = () => () => undefined
const GET_DEFAULT_PILL_SETTINGS = (): QuotaPillSettings => DEFAULT_QUOTA_PILL_SETTINGS

/** Короткое имя группы квоты для компактных режимов отображения. */
export function shortGroupName(name: string): string {
  if (/claude.*gpt|gpt.*claude/i.test(name)) return 'Claude/GPT'
  if (/gemini/i.test(name)) return 'Gemini'
  if (/claude/i.test(name)) return 'Claude'
  if (/gpt/i.test(name)) return 'GPT'
  return name
}

/** Короткая метка окна квоты для строчного режима (`5ч`, `Н`, `Д`). */
export function shortWindowTag(bucket: QuotaBucket, t: TranslateFn = DEFAULT_T): string {
  const win = bucket.window?.toLowerCase()
  if (win === '5h' || /five\s*hour|5\s*h/i.test(bucket.name)) return t('quota.short5h')
  if (win === 'weekly' || win === '7d' || /week/i.test(bucket.name)) return t('quota.shortWeekly')
  if (win === 'daily' || win === '24h' || win === '1d' || /day|24\s*h/i.test(bucket.name)) return t('quota.shortDaily')
  return windowLabel(bucket, t)
}

function toneColorVar(tone: ReturnType<typeof resolveQuotaTone> | 'default'): string {
  if (tone === 'error') return 'var(--dsw-alias-state-error-primary, #e5484d)'
  if (tone === 'warn') return 'var(--dsw-alias-state-warning-primary, #f5a524)'
  if (tone === 'idle') return 'var(--dsw-alias-label-tertiary, #888)'
  return 'var(--dsw-alias-state-success-primary, #30a46c)'
}

/** Миниатюрный кольцевой индикатор остатка квоты (как в строке статуса Kimi). */
function QuotaRingGauge({ pct, disabled }: { pct: number | undefined; disabled: boolean }) {
  const clamped = disabled || pct === undefined || !Number.isFinite(pct)
    ? 0
    : Math.max(0, Math.min(100, pct))
  const color = toneColorVar(resolveQuotaTone(pct, disabled))
  const track = 'var(--dsw-alias-border-l3, rgba(128,128,128,.28))'
  const ringMask = 'radial-gradient(circle, transparent 48%, black 52%)'
  return (
    <span
      aria-hidden="true"
      className="antigravity-usage-ring"
      style={{
        display: 'inline-block',
        width: '13px',
        height: '13px',
        borderRadius: '50%',
        flexShrink: 0,
        background: `conic-gradient(${color} ${clamped}%, ${track} 0)`,
        maskImage: ringMask,
        WebkitMaskImage: ringMask,
      }}
    />
  )
}

export function AgYQuotaPill({
  store,
  api,
  locale,
  slotPlacement,
  styleOverride,
}: {
  store: ModelDirectoryStoreLike
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
  /** Слот, в котором смонтирован экземпляр (`input-right` или `composer-dock`). Если не задан — рендерится всегда. */
  slotPlacement?: QuotaPillPlacement
  /** Переопределение вида плашки (используется в тестах). */
  styleOverride?: QuotaPillStyle
}) {
  const t = useClientTranslator(locale)
  const localize = useHostMessageLocalizer(locale)
  const snapshot = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const subscribePill = api.subscribeQuotaPillSettings ?? NOOP_SUBSCRIBE
  const getPill = api.getQuotaPillSettings ?? GET_DEFAULT_PILL_SETTINGS
  const pillSettings = React.useSyncExternalStore(subscribePill, getPill, getPill)
  const effectiveStyle: QuotaPillStyle = styleOverride ?? pillSettings.style
  const isActiveSlot = slotPlacement === undefined || pillSettings.placement === slotPlacement
  const isAcp = snapshot?.current?.provider === PROVIDER_ID
  const model = snapshot?.current?.model
  const [data, setData] = React.useState<CurrentQuotaSnapshot | null>(null)
  const [refreshing, setRefreshing] = React.useState(false)
  const [noAccount, setNoAccount] = React.useState(false)
  const [open, setOpen] = React.useState(false)
  const [popoverPos, setPopoverPos] = React.useState({ left: 16, bottom: 72 })
  const pillRef = React.useRef<HTMLButtonElement | null>(null)
  const popoverRef = React.useRef<HTMLDivElement | null>(null)
  const loadRef = React.useRef<((force: boolean) => Promise<void>) | undefined>(undefined)

  React.useEffect(() => mountProviderUiStyles(), [])

  const updatePopoverPosition = React.useCallback(() => {
    const el = pillRef.current
    if (!el || typeof window === 'undefined') return
    const rect = el.getBoundingClientRect()
    const width = Math.min(320, Math.max(200, window.innerWidth - 24))
    const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))
    const bottom = Math.max(12, window.innerHeight - rect.top + 8)
    setPopoverPos({ left, bottom })
  }, [])

  React.useEffect(() => {
    if (!open || typeof document === 'undefined' || typeof window === 'undefined') return
    updatePopoverPosition()
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (pillRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    const onReposition = () => updatePopoverPosition()
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onReposition)
    window.addEventListener('scroll', onReposition, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onReposition)
      window.removeEventListener('scroll', onReposition, true)
    }
  }, [open, updatePopoverPosition])

  // Закрываем поповер при смене слота или уходе с провайдера.
  React.useEffect(() => {
    if (!isAcp || !isActiveSlot) setOpen(false)
  }, [isAcp, isActiveSlot])

  // 同账号下切模型不重发 RPC：单次快照已含所有额度组，仅前端切换展示分组。
  React.useEffect(() => {
    if (!isAcp || !isActiveSlot) return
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
  }, [api, isAcp, isActiveSlot])

  if (!isAcp || !isActiveSlot) return null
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
  const shortFamily = shortGroupName(familyName)
  const accountFull = formatFullAccountLabel(data?.account, t)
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
  const pillTone = tone === 'warn' || tone === 'error' ? tone : undefined
  const fallbackSuffix = matched?.matchKind === 'family-fallback' ? ` (${t('quota.fallbackHint')})` : ''
  const errorText = data?.error?.message ? localize(data.error.message) : ''
  const accountTitlePrefix = accountFull ? `${accountFull} · ` : ''
  const label = failed
    ? `${accountTitlePrefix}${familyName} ${t('quota.readFailed')}${errorText ? `：${errorText}` : ''}`
    : `${accountTitlePrefix}${familyName}${fallbackSuffix} ${value}${buckets.length ? ` · ${buckets.map((b) => `${localize(windowLabel(b, t))} ${b.disabled ? t('quota.disabled') : bucketPercentage(b) === undefined ? t('quota.unknown') : `${Math.round(bucketPercentage(b)!)}%`}`).join(' · ')}` : ''}`

  const bars = buckets.slice(0, 5).map((bucket) => {
    const pct = bucketPercentage(bucket)
    const pctText = bucket.disabled
      ? '—'
      : pct === undefined
        ? '—'
        : `${Math.round(pct)}%`
    return {
      pct,
      pctText,
      disabled: bucket.disabled,
      shortTag: localize(shortWindowTag(bucket, t)),
      label: `${familyName} ${localize(windowLabel(bucket, t))}${t('quota.remainingSuffix')}`,
    }
  })

  const isDock = slotPlacement === 'composer-dock' || (slotPlacement === undefined && pillSettings.placement === 'composer-dock')
  const popoverTitle = data?.plan ? `${t('accounts.planPrefix')}${data.plan}` : t('quota.popoverTitle')
  const popover = open
    ? renderInBodyPortal(
        <div
          ref={popoverRef}
          className="dpui-popover"
          role="dialog"
          aria-label={t('quota.popoverTitle')}
          style={{ left: `${popoverPos.left}px`, bottom: `${popoverPos.bottom}px` }}
        >
          <div className="dpui-row-between">
            <strong>{popoverTitle}</strong>
            <div className="dpui-row">
              <Button disabled={refreshing} onClick={() => { void loadRef.current?.(true) }}>
                {refreshing ? t('accounts.refreshing') : t('quota.refresh')}
              </Button>
              <Button onClick={() => setOpen(false)}>{t('quota.close')}</Button>
            </div>
          </div>
          {accountFull ? (
            <div style={{ paddingBottom: '6px', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16))' }}>
              <KeyValueRow label={<strong>{t('quota.accountLabel')}</strong>} value={accountFull} />
            </div>
          ) : null}
          <QuotaDetails data={data} showCredits={true} t={t} localize={localize} />
        </div>,
      )
    : null

  const showBucketVisuals = !failed && Boolean(data) && Boolean(group) && bars.length > 0

  if (effectiveStyle === 'inline') {
    return (
      <>
        <button
          ref={pillRef}
          type="button"
          className="antigravity-usage-pill antigravity-usage-inline"
          data-style="inline"
          data-placement={slotPlacement ?? pillSettings.placement}
          data-tone={pillTone}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={label}
          onClick={() => setOpen((prev) => !prev)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            padding: '2px 6px',
            border: 'none',
            borderRadius: '6px',
            background: 'transparent',
            color: 'var(--dsw-alias-label-secondary, inherit)',
            font: 'inherit',
            fontSize: '13px',
            lineHeight: 1.2,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          <span style={{ fontWeight: 500, color: 'var(--dsw-alias-label-primary, inherit)' }}>
            {shortFamily}
          </span>
          <span aria-hidden="true" style={{ opacity: 0.45 }}>·</span>
          {showBucketVisuals ? (
            bars.map((bar, idx) => (
              <span
                key={idx}
                className="antigravity-inline-window"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', whiteSpace: 'nowrap' }}
              >
                <QuotaRingGauge pct={bar.pct} disabled={bar.disabled} />
                <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {bar.shortTag}:{bar.pctText}{idx < bars.length - 1 ? ',' : ''}
                </span>
              </span>
            ))
          ) : (
            <span>{value}</span>
          )}
        </button>
        {popover}
      </>
    )
  }

  if (effectiveStyle === 'compact') {
    return (
      <>
        <button
          ref={pillRef}
          type="button"
          className="dpui-pill antigravity-usage-pill antigravity-usage-compact"
          data-style="compact"
          data-placement={slotPlacement ?? pillSettings.placement}
          data-tone={pillTone}
          aria-label={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={label}
          onClick={() => setOpen((prev) => !prev)}
          style={isDock ? { height: '22px', padding: '0 8px', fontSize: '12px' } : undefined}
        >
          <StatusDot tone={tone === 'default' ? 'ok' : tone} />
          <span className="dpui-pill-label">{shortFamily}</span>
          <span className="dpui-pill-value">{value}</span>
        </button>
        {popover}
      </>
    )
  }

  // Режим по умолчанию (`bars`): пилюля с мини-линейками и мелким процентом рядом с каждой линейкой.
  const barHeight = bars.length <= 1 ? 5 : bars.length === 2 ? 4 : 3
  return (
    <>
      <button
        ref={pillRef}
        type="button"
        className="dpui-pill antigravity-usage-pill"
        data-style="bars"
        data-placement={slotPlacement ?? pillSettings.placement}
        data-tone={pillTone}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={label}
        onClick={() => setOpen((prev) => !prev)}
        style={isDock ? { height: '24px', padding: '0 8px', fontSize: '12px' } : undefined}
      >
        <span className="dpui-pill-label">{familyName}</span>
        {showBucketVisuals ? (
          <span
            className="antigravity-usage-bars"
            aria-hidden="true"
            style={{ display: 'grid', gap: bars.length <= 2 ? '2px' : '1px', flexShrink: 0 }}
          >
            {bars.map((bar, idx) => (
              <span
                key={idx}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              >
                <span
                  className="antigravity-bar-pct"
                  style={{
                    fontSize: '9.5px',
                    lineHeight: '10px',
                    fontWeight: 600,
                    fontVariantNumeric: 'tabular-nums',
                    minWidth: '24px',
                    textAlign: 'right',
                    opacity: 0.88,
                  }}
                >
                  {bar.pctText}
                </span>
                <QuotaProgressBar
                  pct={bar.pct}
                  disabled={bar.disabled}
                  mini={true}
                  height={barHeight}
                  label={bar.label}
                />
              </span>
            ))}
          </span>
        ) : (
          <span className="dpui-pill-value">{value}</span>
        )}
      </button>
      {popover}
    </>
  )
}
