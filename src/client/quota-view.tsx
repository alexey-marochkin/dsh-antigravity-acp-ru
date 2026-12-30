import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
/** Карточки, меню моделей и оба слота плашки используют одну группировку квот и штатный портал DSH. */

import {
  type ComposerQuotaMiniBar,
  ComposerQuotaPill,
  KeyValueRow,
  Notice,
  QuotaGrid,
  QuotaGroup,
  QuotaProgressBar,
  resolveQuotaTone,
  Stack,
  Text,
  UiProvider,
} from 'dsh-provider-ui'
import React from 'react'
import {
  type GroupedQuotaEntry,
  groupedQuotas as groupQuotaEntries,
  modelDisplayGroup,
  resolveQuotaGroupForModel,
} from '../shared/model-groups.js'
import {
  PROVIDER_ID,
  type QuotaBucket,
  type QuotaPillPlacement,
  type QuotaPillStyle,
  type QuotaSnapshot,
} from '../shared/rpc-contract.js'
import { ActionButton } from './ActionButton.js'
import { mergeQuotaUpdate, useActiveAccount, useQuotaPillSettings, useQuotaSnapshot } from './hooks.js'
import {
  buildProviderUiMessages,
  type ClientLocaleServiceLike,
  createStaticTranslator,
  resolveLocalizedMessage,
  type TranslateFn,
  useClientLocaleTag,
  useClientTranslator,
} from './i18n.js'
import type { ActiveAccountSummary, AntigravityClientApi, SettingsRemote } from './remote.js'

const POLL_INTERVAL_MS = 180_000
const POPOVER_REFRESH_AGE_MS = 30_000
const DEFAULT_T = createStaticTranslator()
const SAFE_VERIFICATION_PREFIX = 'https://accounts.google.com/v3/signin/continue?'
const GENERATED_ALIAS = /^(?:账号|Аккаунт|Account)\s+(\d+)$/i

export { mergeQuotaUpdate }

export function bucketPercentage(bucket: QuotaBucket): number | undefined {
  // Нулевой лимит запросов исчерпывает окно, даже если API одновременно вернул ненулевой процент.
  if (bucket.remainingAmount === 0 && (bucket.remainingPct !== undefined || bucket.remainingFraction !== undefined))
    return 0
  if (typeof bucket.remainingPct === 'number' && Number.isFinite(bucket.remainingPct)) {
    return Math.max(0, Math.min(100, bucket.remainingPct))
  }
  if (typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)) {
    return Math.max(0, Math.min(100, bucket.remainingFraction * 100))
  }
  return undefined
}

export function bucketRemainingAmount(bucket: QuotaBucket): number | undefined {
  if (
    typeof bucket.remainingAmount === 'number' &&
    Number.isFinite(bucket.remainingAmount) &&
    bucket.remainingAmount >= 0
  ) {
    return bucket.remainingAmount
  }
  return undefined
}

function formatRemainingAmount(amount: number): string {
  return Number.isInteger(amount) ? String(amount) : String(Math.round(amount * 100) / 100)
}

export function formatBucketValue(bucket: QuotaBucket, t: TranslateFn = DEFAULT_T): string {
  if (bucket.disabled) return t('quota.disabled')
  const pct = bucketPercentage(bucket)
  if (pct !== undefined) return `${Math.round(pct)}%`
  const amount = bucketRemainingAmount(bucket)
  if (amount !== undefined) return t('quota.remainingCount', { n: formatRemainingAmount(amount) })
  return t('quota.unknown')
}

/** В плашке сокращаем известные периоды, неизвестные оставляем как их передал провайдер. */
export function windowLabel(bucket: QuotaBucket, t: TranslateFn = DEFAULT_T, short = false): string {
  const win = bucket.window?.toLowerCase()
  if (win === '5h' || /five\s*hour|5\s*h/i.test(bucket.name)) return t(short ? 'quota.short5h' : 'quota.window5h')
  if (win === 'weekly' || win === '7d' || /week/i.test(bucket.name))
    return t(short ? 'quota.shortWeekly' : 'quota.windowWeekly')
  if (win === 'daily' || win === '24h' || win === '1d' || /\bdaily\b|\bday\b|24\s*h/i.test(bucket.name))
    return t(short ? 'quota.shortDaily' : 'quota.windowDaily')
  return bucket.name || t('quota.windowDefault')
}

/** Исторические нумерованные имена переводим только для отображения, не меняя запись на хосте. */
export function displayAccountAlias(alias: string, t: TranslateFn) {
  const number = GENERATED_ALIAS.exec(alias)?.[1]
  return number ? t('accounts.numbered', { number }) : alias
}

/** Полное имя активного аккаунта для всплывающей подсказки и поповера по нажатию на плашку. */
function formatFullAccountLabel(account: ActiveAccountSummary | undefined, t: TranslateFn): string | undefined {
  if (!account) return undefined
  const { email } = account
  const alias = account.alias.trim()
  const name = displayAccountAlias(alias, t)
  const custom = name && name.toLowerCase() !== email?.toLowerCase()
  return custom && email ? `${name} (${email})` : email || name || account.id
}

/** Кольцо отражает только известный процент; штуки и недоступные окна обозначаются текстом. */
function QuotaRing({ bucket }: { bucket: QuotaBucket }) {
  const pct = bucket.disabled ? undefined : bucketPercentage(bucket)
  if (pct === undefined && bucketRemainingAmount(bucket) !== undefined) return null
  const tone = resolveQuotaTone(pct)
  const color = tone === 'ok' ? 'success' : tone
  return (
    <svg
      aria-hidden="true"
      className="antigravity-usage-ring"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      strokeWidth="2.5"
      style={{ flex: 'none' }}
    >
      <circle cx="8" cy="8" r="6" stroke="var(--dsw-alias-border-l3)" />
      {pct !== undefined ? (
        <circle
          cx="8"
          cy="8"
          r="6"
          pathLength="100"
          strokeDasharray={`${pct} 100`}
          transform="rotate(-90 8 8)"
          stroke={`var(--dsw-alias-state-${color}-primary)`}
        />
      ) : null}
    </svg>
  )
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
  if (hours < 24)
    return remMin > 0 ? t('quota.resetHourMin', { h: hours, m: remMin }) : t('quota.resetHour', { h: hours })
  const days = Math.floor(hours / 24)
  return t('quota.resetDayHour', { d: days, h: hours % 24 })
}

export function groupedQuotas(data: QuotaSnapshot | null | undefined, t: TranslateFn = DEFAULT_T): GroupedQuotaEntry[] {
  return groupQuotaEntries(data, t('quota.otherGroup'))
}

function isSafeVerificationUrl(url: string | undefined): url is string {
  return typeof url === 'string' && url.startsWith(SAFE_VERIFICATION_PREFIX)
}

function QuotaErrorNotice({ error, t }: { error: NonNullable<QuotaSnapshot['error']>; t: TranslateFn }) {
  const message = resolveLocalizedMessage(t, error) ?? error.message
  return (
    <Notice kind="error">
      <Stack gap="4px">
        <span>{message}</span>
        {isSafeVerificationUrl(error.verificationUrl) ? (
          <a href={error.verificationUrl} target="_blank" rel="noreferrer noopener">
            {t('quota.openVerification')}
          </a>
        ) : null}
      </Stack>
    </Notice>
  )
}

export function QuotaDetails({ data, t = DEFAULT_T }: { data: QuotaSnapshot | null | undefined; t?: TranslateFn }) {
  if (!data || (data.status === 'loading' && data.groups.length === 0)) {
    return (
      <Text size="xs" tone="muted">
        {t('quota.loadingQuota')}
      </Text>
    )
  }
  const groups = groupedQuotas(data, t)
  if (data.status === 'error' && groups.length === 0) {
    if (data.error?.code === 'account-missing' || data.error?.code === 'gateway-unsupported') {
      const message = resolveLocalizedMessage(t, data.error) ?? data.error.message
      return (
        <Text size="xs" tone="muted">
          {message}
        </Text>
      )
    }
    if (data.error) return <QuotaErrorNotice error={data.error} t={t} />
    return <Notice kind="error">{t('quota.readFailed')}</Notice>
  }
  if (groups.length === 0) {
    return (
      <Text size="xs" tone="muted">
        {t('quota.noData')}
      </Text>
    )
  }
  return (
    <Stack gap="10px">
      {data.stale ? <Notice kind="warn">{t('ui.stale')}</Notice> : null}
      {data.status === 'error' && data.error ? <QuotaErrorNotice error={data.error} t={t} /> : null}
      <QuotaGrid>
        {groups.map((group) => (
          <QuotaGroup key={group.key} title={group.name}>
            {group.buckets.length === 0 ? (
              <Text size="xs" tone="muted">
                {t('quota.noBuckets')}
              </Text>
            ) : (
              group.buckets.map((bucket) => {
                const pct = bucketPercentage(bucket)
                const amount = bucketRemainingAmount(bucket)
                const countdown = resetCountdown(bucket.resetTime, t)
                const valueText = formatBucketValue(bucket, t)
                if (pct === undefined && !bucket.disabled && amount !== undefined) {
                  return (
                    <KeyValueRow
                      key={`${group.key}:${bucket.name}`}
                      label={windowLabel(bucket, t)}
                      value={countdown ? `${valueText} · ${countdown}` : valueText}
                    />
                  )
                }
                return (
                  <QuotaProgressBar
                    key={`${group.key}:${bucket.name}`}
                    size="sm"
                    label={windowLabel(bucket, t)}
                    valueText={valueText}
                    subtitle={bucket.disabled ? t('quota.disabledWindow') : countdown || undefined}
                    percent={pct ?? null}
                    disabled={bucket.disabled}
                  />
                )
              })
            )}
          </QuotaGroup>
        ))}
      </QuotaGrid>
    </Stack>
  )
}

export type ModelDirectoryStoreLike = ObservableSnapshot<Pick<ModelDirectoryState, 'current'>>

const NOOP_SUBSCRIBE = () => () => undefined

export function useSelectedModel(store?: ModelDirectoryStoreLike): { provider?: string; model?: string } {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => (store ? store.subscribe(onStoreChange) : NOOP_SUBSCRIBE()),
    [store],
  )
  const getSelectionKey = React.useCallback(() => {
    const current = store?.getSnapshot().current
    return `${current?.provider ?? ''}\0${current?.model ?? ''}`
  }, [store])
  const selectionKey = React.useSyncExternalStore(subscribe, getSelectionKey, getSelectionKey)
  const sep = selectionKey.indexOf('\0')
  const provider = sep > 0 ? selectionKey.slice(0, sep) : undefined
  const model = sep >= 0 && sep + 1 < selectionKey.length ? selectionKey.slice(sep + 1) : undefined
  return { provider, model }
}

export interface ModelQuotaSummary {
  readonly groups: GroupedQuotaEntry[]
  readonly matched: ReturnType<typeof resolveQuotaGroupForModel>
  readonly group: GroupedQuotaEntry | undefined
  readonly buckets: QuotaBucket[]
  readonly worst: number | undefined
  readonly worstCount: number | undefined
  readonly failed: boolean
  readonly stale: boolean
  readonly unavailable: boolean
  readonly loading: boolean
  readonly familyName: string
  readonly value: string
  readonly tone: ReturnType<typeof resolveQuotaTone> | 'error'
}

export function summarizeModelQuota(
  data: QuotaSnapshot | null | undefined,
  model: string | undefined,
  t: TranslateFn = DEFAULT_T,
): ModelQuotaSummary {
  const groups = groupedQuotas(data, t)
  const activeModel = model ?? data?.requestedModel
  const matched = resolveQuotaGroupForModel(groups, activeModel)
  const group = matched?.group
  const buckets = group?.buckets ?? []
  const usable = buckets.filter((b) => !b.disabled && bucketPercentage(b) !== undefined)
  const counted = buckets.filter((b) => !b.disabled && bucketRemainingAmount(b) !== undefined)
  const worstCount = counted.length > 0 ? Math.min(...counted.map((b) => bucketRemainingAmount(b)!)) : undefined
  const worst =
    usable.length === 0 ? undefined : worstCount === 0 ? 0 : Math.min(...usable.map((b) => bucketPercentage(b)!))
  const accountMissing = data?.status === 'error' && data.error?.code === 'account-missing'
  const gatewayUnsupported = data?.status === 'error' && data.error?.code === 'gateway-unsupported'
  const failed = data?.status === 'error' && !accountMissing && !gatewayUnsupported
  const stale = data?.stale === true || (failed && groups.length > 0)
  const unavailable = (failed || accountMissing || gatewayUnsupported) && groups.length === 0
  const loading = !data || (data.status === 'loading' && groups.length === 0)
  const familyName =
    group?.name ??
    (activeModel ? modelDisplayGroup(activeModel, t('quota.windowDefault')).name : t('quota.windowDefault'))

  const value = accountMissing
    ? t('quota.notSignedIn')
    : gatewayUnsupported
      ? t('quota.gatewayMode')
      : failed
        ? t('quota.readFailed')
        : loading
          ? t('quota.reading')
          : !group
            ? t('quota.unknown')
            : worst !== undefined
              ? `${Math.round(worst)}%`
              : worstCount !== undefined
                ? t('quota.remainingCount', { n: formatRemainingAmount(worstCount) })
                : buckets.some((b) => b.disabled)
                  ? t('quota.disabled')
                  : t('quota.unknown')

  const tone =
    accountMissing || gatewayUnsupported
      ? resolveQuotaTone(undefined)
      : failed || worstCount === 0
        ? 'error'
        : resolveQuotaTone(worst, { stale })

  return {
    groups,
    matched,
    group,
    buckets,
    worst,
    worstCount,
    failed,
    stale,
    unavailable,
    loading,
    familyName,
    value,
    tone,
  }
}

interface QuotaPillProps {
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
  onOpenSettings?: () => void
  paused?: boolean
}

/** Не монтируем опрос и подписки на аккаунт в скрытом слоте. */
export function AgYQuotaPill({
  store,
  remote,
  slotPlacement,
  ...props
}: QuotaPillProps & {
  store?: ModelDirectoryStoreLike
  remote?: SettingsRemote
  slotPlacement?: QuotaPillPlacement
}) {
  const { provider, model } = useSelectedModel(store)
  const isAcp = provider === PROVIDER_ID
  const settings = useQuotaPillSettings(remote, props.api, isAcp)
  if (!isAcp || !settings?.showComposerQuota || (slotPlacement && slotPlacement !== settings.quotaPillPlacement))
    return null
  return (
    <VisibleQuotaPill
      {...props}
      model={model}
      placement={settings.quotaPillPlacement}
      style={settings.quotaPillStyle}
    />
  )
}

const PILL_CSS = `
  .antigravity-usage-pill {
    min-height: 26px;
    height: auto;
    max-width: min(24rem, 50vw);
    padding: 1px 9px;
    gap: 6px;
    color: var(--dsw-alias-label-primary, var(--dpui-text));
  }
  .antigravity-usage-pill[data-compact="true"] { padding: 1px 7px; gap: 5px; }
  .antigravity-usage-pill:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
  .antigravity-usage-pill .dp2-quota-pill-label { min-width: 0; overflow: hidden; }
  .antigravity-pill-value { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
  .antigravity-usage-inline { border-color: transparent; background: transparent; padding-inline: 5px; }
  .antigravity-usage-pill:not(.antigravity-usage-inline)[data-tone="warn"] {
    border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d99b28)) 55%, transparent);
    background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d99b28)) 12%, transparent);
  }
  .antigravity-usage-pill:not(.antigravity-usage-inline)[data-tone="warn"]:is(:hover:not(:disabled), [aria-expanded="true"]) {
    border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d99b28)) 75%, transparent);
    background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d99b28)) 18%, transparent);
  }
  .antigravity-usage-pill:not(.antigravity-usage-inline)[data-tone="error"] {
    border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 58%, transparent);
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
  }
  .antigravity-usage-pill:not(.antigravity-usage-inline)[data-tone="error"]:is(:hover:not(:disabled), [aria-expanded="true"]) {
    border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 78%, transparent);
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 18%, transparent);
  }
  .antigravity-inline-window { display: inline-flex; align-items: center; gap: 3px; }
  .antigravity-usage-percentages {
    display: grid;
    line-height: 11px;
    font-size: 10.5px;
    font-weight: 600;
    text-align: end;
    font-variant-numeric: tabular-nums;
  }
  .antigravity-usage-pill .dp2-quota-pill-bars {
    width: 30px;
    flex: 0 0 30px;
  }
  .antigravity-usage-pill:has(.antigravity-usage-percentages) .dp2-quota-pill-bars {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    grid-auto-rows: 11px;
    justify-content: stretch;
    justify-items: stretch;
    gap: 0;
    align-items: center;
  }
  .antigravity-usage-pill .dp2-quota-mini-bar {
    display: block;
    width: 100%;
    height: 4px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--dsw-alias-label-primary, currentColor) 18%, transparent);
    overflow: hidden;
  }
  .antigravity-usage-pill .dp2-quota-pill-bars[data-count="1"] .dp2-quota-mini-bar { height: 5px; }
  .antigravity-usage-pill .dp2-quota-pill-bars[data-count="3"] .dp2-quota-mini-bar { height: 3.5px; }
  .antigravity-usage-pill .dp2-quota-mini-fill {
    display: block;
    height: 100%;
    border-radius: 999px;
  }
  .antigravity-usage-pill .dp2-quota-mini-fill:not([style*="width: 0%"]):not([style*="width:0%"]) {
    min-width: 2px;
  }
  .antigravity-usage-pill .dp2-quota-mini-bar[data-tone="ok"] .dp2-quota-mini-fill {
    background: var(--dsw-alias-state-success-primary, #25b879);
  }
  .antigravity-usage-pill .dp2-quota-mini-bar[data-tone="warn"] .dp2-quota-mini-fill {
    background: var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, #d99b28));
  }
  .antigravity-usage-pill .dp2-quota-mini-bar[data-tone="error"] .dp2-quota-mini-fill {
    background: var(--dsw-alias-state-error-primary, #e5534b);
  }
  .antigravity-usage-pill .antigravity-narrow-value { display: none; }
  @container (max-width: 620px) {
    .antigravity-usage-pill .antigravity-inline-window { display: none; }
    .antigravity-usage-pill .antigravity-narrow-value { display: inline; }
  }
  @media (max-width: 620px) {
    .antigravity-usage-pill .antigravity-inline-window { display: none; }
    .antigravity-usage-pill .antigravity-narrow-value { display: inline; }
  }
`

/** Все три варианта используют один поповер с фокусом, Escape и порталом из dsh-provider-ui. */
function VisibleQuotaPill({
  api,
  locale,
  onOpenSettings,
  paused = false,
  model,
  placement,
  style,
}: QuotaPillProps & {
  model?: string
  placement: QuotaPillPlacement
  style: QuotaPillStyle
}) {
  const t = useClientTranslator(locale)
  const localeTag = useClientLocaleTag(locale)
  const uiMessages = React.useMemo(() => buildProviderUiMessages(t), [t])
  const [open, setOpen] = React.useState(false)
  const { data, refreshing, refresh } = useQuotaSnapshot({
    api,
    enabled: !paused,
    pollIntervalMs: POLL_INTERVAL_MS,
  })
  const accountFull = formatFullAccountLabel(useActiveAccount(api, paused, data?.accountId), t)

  const { matched, buckets, worst, failed, stale, unavailable, familyName, value, tone } = summarizeModelQuota(
    data,
    model,
    t,
  )

  const fallbackSuffix = matched?.matchKind === 'family-fallback' ? ` (${t('quota.fallbackHint')})` : ''
  const errorText = resolveLocalizedMessage(t, data?.error)
  const quotaLabel = failed
    ? `${familyName} ${t('quota.readFailed')}${errorText ? `${t('quota.separator')}${errorText}` : ''}`
    : `${familyName}${fallbackSuffix} ${value}${buckets.length ? ` · ${buckets.map((b) => `${windowLabel(b, t)} ${formatBucketValue(b, t)}`).join(' · ')}` : ''}`
  const ariaLabel = [accountFull, quotaLabel, stale && t('ui.stale')].filter(Boolean).join(' · ')
  const windows = unavailable ? [] : buckets.slice(0, 5)
  const showRings = style === 'inline' && windows.length > 0 && !failed
  const showPercentages =
    style === 'bars' &&
    windows.length > 0 &&
    windows.length <= 3 &&
    !failed &&
    windows.every((bucket) => !bucket.disabled && bucketPercentage(bucket) !== undefined)

  const miniBars: ComposerQuotaMiniBar[] =
    style === 'bars'
      ? windows
          .filter((bucket) => bucketPercentage(bucket) !== undefined || bucketRemainingAmount(bucket) === undefined)
          .map((bucket) => ({
            percent: bucketPercentage(bucket) ?? null,
            disabled: bucket.disabled,
            label: windowLabel(bucket, t),
          }))
      : []

  const label = (
    <>
      {showRings
        ? windows.map((bucket) => (
            <span key={`${bucket.window}:${bucket.name}`} className="antigravity-inline-window">
              <QuotaRing bucket={bucket} />
              {windowLabel(bucket, t, true)}: {formatBucketValue(bucket, t)}
            </span>
          ))
        : null}
      {showPercentages ? (
        <span className="antigravity-usage-percentages">
          {windows.map((bucket) => (
            <span key={`${bucket.window}:${bucket.name}`}>{formatBucketValue(bucket, t)}</span>
          ))}
        </span>
      ) : (
        <span className={showRings ? 'antigravity-narrow-value' : 'antigravity-pill-value'}>{value}</span>
      )}
    </>
  )

  return (
    <UiProvider locale={localeTag} messages={uiMessages}>
      <style>{PILL_CSS}</style>
      <span title={ariaLabel} data-style={style} data-placement={placement} style={{ display: 'contents' }}>
        <ComposerQuotaPill
          className={`antigravity-usage-pill antigravity-usage-${style}`}
          label={label}
          title={data?.plan ? `${t('accounts.planPrefix')}${data.plan}` : t('quota.popoverTitle')}
          ariaLabel={ariaLabel}
          percent={worst ?? null}
          miniBars={miniBars}
          tone={tone}
          stale={stale}
          unavailable={unavailable}
          compact="auto"
          showClose={false}
          open={open}
          onOpenChange={(nextOpen) => {
            setOpen(nextOpen)
            if (nextOpen && !paused && !refreshing) {
              const updatedMs = data?.updatedAt ? Date.parse(data.updatedAt) : Number.NaN
              if (!Number.isFinite(updatedMs) || Date.now() - updatedMs >= POPOVER_REFRESH_AGE_MS || data?.stale) {
                void refresh(true)
              }
            }
          }}
          headerAction={
            <>
              <ActionButton
                icon="refresh"
                variant="subtle"
                label={refreshing ? t('accounts.refreshing') : t('quota.refresh')}
                loading={refreshing}
                disabled={paused}
                onClick={() => void refresh(true)}
              />
              {onOpenSettings ? (
                <ActionButton
                  icon="settings"
                  variant="ghost"
                  className="dp2-quota-settings-btn"
                  label={t('ui.settings')}
                  onClick={() => {
                    setOpen(false)
                    onOpenSettings()
                  }}
                />
              ) : null}
            </>
          }
        >
          {accountFull ? (
            <KeyValueRow
              label={t('quota.accountLabel')}
              value={<span style={{ overflowWrap: 'anywhere' }}>{accountFull}</span>}
            />
          ) : null}
          <QuotaDetails data={data} t={t} />
        </ComposerQuotaPill>
      </span>
    </UiProvider>
  )
}
