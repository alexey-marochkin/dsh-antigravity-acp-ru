/**
 * 设置页「连接与高级」标签（
 * `useOptimisticSettings` 乐观即时更新 + `useCommittedInput` CJK 安全输入 + `SettingsRow` 行内 `busy` / `error` / `onRetry`）。
 */

import {
  Button,
  Card,
  Notice,
  type OptimisticSettingsState,
  Row,
  SegmentedControl,
  SettingsGroup,
  SettingsRow,
  Stack,
  Switch,
  Text,
  TextInput,
  useCommittedInput,
} from 'dsh-provider-ui'
import React from 'react'
import { errorMessage } from '../../shared/guards.js'
import {
  MODEL_QUOTA_MODES,
  QUOTA_PILL_PLACEMENTS,
  QUOTA_PILL_STYLES,
  type StorageMaintenanceAction,
  type StorageStatsResult,
} from '../../shared/rpc-contract.js'
import { ActionButton } from '../ActionButton.js'
import { ConfirmAction } from '../ConfirmAction.js'
import type { AntigravitySettingsValues } from '../hooks.js'
import { resolveLocalizedMessage, type TranslateFn } from '../i18n.js'
import { displayAccountAlias } from '../quota-view.js'
import type { AntigravityClientApi } from '../remote.js'

export function parseBoundedInt(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) return undefined
  return num
}

function formatRowError(error: unknown): string | undefined {
  if (!error) return undefined
  return errorMessage(error)
}

function useBoundedIntInput(value: number, min: number, max: number, onCommit: (next: number) => void) {
  const committedStr = String(value)
  const [invalidDraft, setInvalidDraft] = React.useState<{ base: string; text: string } | null>(null)
  const activeInvalid = invalidDraft?.base === committedStr ? invalidDraft.text : null

  const input = useCommittedInput({
    value: activeInvalid ?? committedStr,
    trim: true,
    onCommit: (raw) => {
      const parsed = parseBoundedInt(raw, min, max)
      if (parsed === undefined) {
        setInvalidDraft({ base: committedStr, text: raw })
        return
      }
      setInvalidDraft(null)
      if (parsed !== value) onCommit(parsed)
    },
  })

  const valid = parseBoundedInt(input.value, min, max) !== undefined

  const onKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing && activeInvalid !== null) {
        event.preventDefault()
        input.revert()
        setInvalidDraft(null)
        return
      }
      input.inputProps.onKeyDown(event)
    },
    [input, activeInvalid],
  )

  return {
    valid,
    inputProps: {
      ...input.inputProps,
      onKeyDown,
    },
  }
}

export function AdvancedTab({
  settings,
  disabled,
  api,
  active,
  t,
}: {
  settings: OptimisticSettingsState<AntigravitySettingsValues>
  disabled: boolean
  api?: AntigravityClientApi
  active?: boolean
  t: TranslateFn
}) {
  const proxyInput = useCommittedInput({
    value: settings.value.proxyUrl,
    trim: true,
    onCommit: (next) => {
      void settings.setField('proxyUrl', next)
    },
  })

  const cliPathInput = useCommittedInput({
    value: settings.value.agyCliPath,
    trim: true,
    onCommit: (next) => {
      void settings.setField('agyCliPath', next)
    },
  })

  const idleInput = useBoundedIntInput(settings.value.idleRecycleMs, 0, 3_600_000, (next) => {
    void settings.setField('idleRecycleMs', next)
  })

  const graceInput = useBoundedIntInput(settings.value.cancelGraceMs, 0, 60_000, (next) => {
    void settings.setField('cancelGraceMs', next)
  })

  const [storage, setStorage] = React.useState<StorageStatsResult | null>(null)
  const [storageBusy, setStorageBusy] = React.useState<'idle' | 'loading' | StorageMaintenanceAction>('idle')
  const [cleanTarget, setCleanTarget] = React.useState<string | null>(null)
  const storageReqRef = React.useRef(0)
  const confirmedTarget = React.useRef<string | null>(null)

  // Не переносим подтверждение на другой профиль и не принимаем запоздавший ответ старого запроса.
  const requestStorage = React.useCallback(
    async (action?: StorageMaintenanceAction, expectedAccountId?: string) => {
      if (!api || (action && (!expectedAccountId || expectedAccountId !== confirmedTarget.current))) return
      const reqId = ++storageReqRef.current
      confirmedTarget.current = null
      setCleanTarget(null)
      if (!action) setStorage(null)
      setStorageBusy(action ?? 'loading')
      try {
        let next =
          action && expectedAccountId
            ? await api.maintainStorage(action, expectedAccountId)
            : await api.getStorageStats()
        if (reqId !== storageReqRef.current) return
        if (next.status === 'ok' && next.accountId && !next.alias?.trim()) {
          const { accounts, activeAccountId } = await api.listAccounts()
          if (reqId !== storageReqRef.current) return
          const row = accounts.find(({ id }) => id === next.accountId && id === activeAccountId)
          next = { ...next, alias: row?.alias }
        }
        if (next.status === 'ok' && next.accountId?.trim() && next.alias?.trim()) {
          confirmedTarget.current = next.accountId
        }
        setStorage(next)
      } catch (error) {
        if (reqId === storageReqRef.current) {
          setStorage({
            status: 'error',
            count: 0,
            totalSize: '0 B',
            message: errorMessage(error),
          })
        }
      } finally {
        if (reqId === storageReqRef.current) setStorageBusy('idle')
      }
    },
    [api],
  )

  React.useEffect(() => {
    if (!api || !active) return
    const reload = () => void requestStorage()
    reload()
    const offAccount = api.subscribeAccountChanged(reload)
    const offReconnect = api.subscribeStreamReconnected(reload)
    return () => {
      storageReqRef.current += 1
      confirmedTarget.current = null
      offAccount()
      offReconnect()
    }
  }, [active, api, requestStorage])

  const storageTarget =
    storage?.status === 'ok' && storage.accountId?.trim() && storage.alias?.trim()
      ? { id: storage.accountId, name: displayAccountAlias(storage.alias, t) }
      : null
  const canMaintain = active && !disabled && storageBusy === 'idle' && Boolean(storageTarget)
  const modePending = settings.isPending('modelQuotaMode')

  return (
    <Stack gap="16px">
      <style>{`
        .antigravity-pill-options { max-width: 100%; flex-wrap: wrap; }
        .antigravity-pill-options [role="radio"] { min-width: 44px; min-height: 44px; overflow-wrap: anywhere; }
      `}</style>
      <SettingsGroup title={t('advanced.group.connection')}>
        <SettingsRow
          title={t('advanced.modelQuotaMode.label')}
          description={t('advanced.modelQuotaMode.desc')}
          note={t('advanced.modelQuotaMode.note')}
          controlWidth="wide"
          disabled={disabled}
          busy={modePending}
          error={formatRowError(settings.errorOf('modelQuotaMode'))}
          onRetry={() => void settings.retry('modelQuotaMode')}
          control={
            <SegmentedControl
              className="antigravity-pill-options"
              ariaLabel={t('advanced.modelQuotaMode.label')}
              value={settings.value.modelQuotaMode}
              disabled={disabled}
              options={MODEL_QUOTA_MODES.map((value) => ({
                value,
                label: t(`advanced.modelQuotaMode.${value}`),
                disabled: modePending && value !== settings.value.modelQuotaMode,
              }))}
              onChange={(value) => void settings.setField('modelQuotaMode', value)}
            />
          }
        />
        <SettingsRow
          title={t('advanced.proxyUrl.label')}
          controlWidth="wide"
          disabled={disabled}
          busy={settings.isPending('proxyUrl')}
          error={formatRowError(settings.errorOf('proxyUrl'))}
          onRetry={() => {
            void settings.retry('proxyUrl')
          }}
          control={
            <TextInput
              type="text"
              aria-label={t('advanced.proxyUrl.label')}
              disabled={disabled}
              placeholder={t('advanced.proxyUrl.placeholder')}
              {...proxyInput.inputProps}
            />
          }
        />
        <SettingsRow
          title={t('advanced.agyCliPath.label')}
          controlWidth="wide"
          disabled={disabled}
          busy={settings.isPending('agyCliPath')}
          error={formatRowError(settings.errorOf('agyCliPath'))}
          onRetry={() => {
            void settings.retry('agyCliPath')
          }}
          control={
            <TextInput
              type="text"
              aria-label={t('advanced.agyCliPath.label')}
              disabled={disabled}
              placeholder={t('advanced.agyCliPath.placeholder')}
              {...cliPathInput.inputProps}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('advanced.group.behavior')}>
        <SettingsRow
          title={t('advanced.resumeSessions.label')}
          disabled={disabled}
          busy={settings.isPending('resumeSessions')}
          error={formatRowError(settings.errorOf('resumeSessions'))}
          onRetry={() => {
            void settings.retry('resumeSessions')
          }}
          control={
            <Switch
              aria-label={t('advanced.resumeSessions.label')}
              checked={settings.value.resumeSessions}
              disabled={disabled}
              onChange={(checked) => {
                void settings.setField('resumeSessions', checked)
              }}
            />
          }
        />
        <SettingsRow
          title={t('advanced.autoSwitchAccountOnQuota.label')}
          description={t('advanced.autoSwitchAccountOnQuota.desc')}
          disabled={disabled}
          busy={settings.isPending('autoSwitchAccountOnQuota')}
          error={formatRowError(settings.errorOf('autoSwitchAccountOnQuota'))}
          onRetry={() => void settings.retry('autoSwitchAccountOnQuota')}
          control={
            <Switch
              aria-label={t('advanced.autoSwitchAccountOnQuota.label')}
              checked={settings.value.autoSwitchAccountOnQuota}
              disabled={disabled}
              onChange={(checked) => void settings.setField('autoSwitchAccountOnQuota', checked)}
            />
          }
        />
        <SettingsRow
          title={t('advanced.showComposerQuota.label')}
          description={t('advanced.showComposerQuota.desc')}
          disabled={disabled}
          busy={settings.isPending('showComposerQuota')}
          error={formatRowError(settings.errorOf('showComposerQuota'))}
          onRetry={() => {
            void settings.retry('showComposerQuota')
          }}
          control={
            <Switch
              aria-label={t('advanced.showComposerQuota.label')}
              checked={settings.value.showComposerQuota}
              disabled={disabled}
              onChange={(checked) => {
                void settings.setField('showComposerQuota', checked)
              }}
            />
          }
        />
        <SettingsRow
          title={t('advanced.quotaPillPlacement.label')}
          description={t(`advanced.quotaPillPlacement.desc.${settings.value.quotaPillPlacement}`)}
          controlWidth="wide"
          disabled={disabled}
          busy={settings.isPending('quotaPillPlacement')}
          error={formatRowError(settings.errorOf('quotaPillPlacement'))}
          onRetry={() => void settings.retry('quotaPillPlacement')}
          control={
            <SegmentedControl
              className="antigravity-pill-options"
              ariaLabel={t('advanced.quotaPillPlacement.label')}
              value={settings.value.quotaPillPlacement}
              disabled={disabled}
              options={QUOTA_PILL_PLACEMENTS.map((value) => ({
                value,
                label: t(`advanced.quotaPillPlacement.${value}`),
              }))}
              onChange={(value) => void settings.setField('quotaPillPlacement', value)}
            />
          }
        />
        <SettingsRow
          title={t('advanced.quotaPillStyle.label')}
          description={t(`advanced.quotaPillStyle.desc.${settings.value.quotaPillStyle}`)}
          controlWidth="wide"
          disabled={disabled}
          busy={settings.isPending('quotaPillStyle')}
          error={formatRowError(settings.errorOf('quotaPillStyle'))}
          onRetry={() => void settings.retry('quotaPillStyle')}
          control={
            <SegmentedControl
              className="antigravity-pill-options"
              ariaLabel={t('advanced.quotaPillStyle.label')}
              value={settings.value.quotaPillStyle}
              disabled={disabled}
              options={QUOTA_PILL_STYLES.map((value) => ({ value, label: t(`advanced.quotaPillStyle.${value}`) }))}
              onChange={(value) => void settings.setField('quotaPillStyle', value)}
            />
          }
        />
        <SettingsRow
          title={t('advanced.enableNativeImageGeneration.label')}
          disabled={disabled}
          busy={settings.isPending('enableNativeImageGeneration')}
          error={formatRowError(settings.errorOf('enableNativeImageGeneration'))}
          onRetry={() => {
            void settings.retry('enableNativeImageGeneration')
          }}
          control={
            <Switch
              aria-label={t('advanced.enableNativeImageGeneration.label')}
              checked={settings.value.enableNativeImageGeneration}
              disabled={disabled}
              onChange={(checked) => {
                void settings.setField('enableNativeImageGeneration', checked)
              }}
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup title={t('advanced.group.timeouts')}>
        <SettingsRow
          title={t('advanced.idleRecycleMs.label')}
          note={!idleInput.valid ? t('advanced.invalidRange') : undefined}
          noteTone="error"
          disabled={disabled}
          busy={settings.isPending('idleRecycleMs')}
          error={formatRowError(settings.errorOf('idleRecycleMs'))}
          onRetry={() => {
            void settings.retry('idleRecycleMs')
          }}
          control={
            <TextInput
              type="number"
              aria-label={t('advanced.idleRecycleMs.label')}
              min={0}
              max={3_600_000}
              step={60_000}
              disabled={disabled}
              aria-invalid={!idleInput.valid}
              {...idleInput.inputProps}
            />
          }
        />
        <SettingsRow
          title={t('advanced.cancelGraceMs.label')}
          note={!graceInput.valid ? t('advanced.invalidRange') : undefined}
          noteTone="error"
          disabled={disabled}
          busy={settings.isPending('cancelGraceMs')}
          error={formatRowError(settings.errorOf('cancelGraceMs'))}
          onRetry={() => {
            void settings.retry('cancelGraceMs')
          }}
          control={
            <TextInput
              type="number"
              aria-label={t('advanced.cancelGraceMs.label')}
              min={0}
              max={60_000}
              step={1_000}
              disabled={disabled}
              aria-invalid={!graceInput.valid}
              {...graceInput.inputProps}
            />
          }
        />
      </SettingsGroup>

      {api ? (
        <SettingsGroup title={t('advanced.storage.title')}>
          <Card>
            <Stack gap="8px">
              {storageBusy === 'loading' && !storage ? (
                <Text size="xs" tone="muted">
                  {t('advanced.storage.loading')}
                </Text>
              ) : storage?.status === 'error' ? (
                storage.messageKey === 'rpc.storage.accountMissing' ? (
                  <Text size="xs" tone="muted">
                    {resolveLocalizedMessage(t, storage)}
                  </Text>
                ) : (
                  <Notice kind="error">
                    {resolveLocalizedMessage(t, storage) || t('advanced.storage.readFailed')}
                  </Notice>
                )
              ) : storage ? (
                <Stack gap="4px">
                  {storageTarget ? (
                    <strong style={{ overflowWrap: 'anywhere' }}>
                      {t('advanced.storage.account', { name: storageTarget.name })}
                    </strong>
                  ) : (
                    <Notice kind="warn">{t('advanced.storage.unconfirmed')}</Notice>
                  )}
                  <Text size="sm">
                    {storage.backupsSize
                      ? t('advanced.storage.summaryWithBackups', {
                          count: storage.count,
                          size: storage.totalSize,
                          backups: storage.backupsSize,
                        })
                      : t('advanced.storage.summary', { count: storage.count, size: storage.totalSize })}
                  </Text>
                  {resolveLocalizedMessage(t, storage) ? (
                    <Notice kind="ok">{resolveLocalizedMessage(t, storage)}</Notice>
                  ) : null}
                </Stack>
              ) : null}
              <Row gap="8px" wrap>
                <ActionButton
                  icon="refresh"
                  label={t('advanced.storage.refresh')}
                  loading={storageBusy === 'loading'}
                  disabled={storageBusy !== 'idle'}
                  onClick={() => {
                    void requestStorage()
                  }}
                />
                <Button
                  loading={storageBusy === 'compact'}
                  disabled={!canMaintain}
                  onClick={() => {
                    if (canMaintain) void requestStorage('compact', storageTarget?.id)
                  }}
                >
                  {storageBusy === 'compact' ? t('advanced.storage.compacting') : t('advanced.storage.compact')}
                </Button>
                <Button
                  variant="danger"
                  disabled={!canMaintain}
                  loading={storageBusy === 'clean-old'}
                  onClick={() => {
                    if (canMaintain && storageTarget) setCleanTarget(storageTarget.id)
                  }}
                >
                  {storageBusy === 'clean-old' ? t('advanced.storage.cleaning') : t('advanced.storage.cleanOld')}
                </Button>
              </Row>
              {canMaintain && storageTarget && cleanTarget === storageTarget.id ? (
                <ConfirmAction
                  title={t('advanced.storage.cleanTitle', { name: storageTarget.name })}
                  message={t('advanced.storage.cleanWarning')}
                  cancelLabel={t('accounts.importRtCancel')}
                  confirmLabel={t('advanced.storage.confirmCleanOld')}
                  onCancel={() => setCleanTarget(null)}
                  onConfirm={() => void requestStorage('clean-old', cleanTarget)}
                />
              ) : null}
            </Stack>
          </Card>
        </SettingsGroup>
      ) : null}
    </Stack>
  )
}
