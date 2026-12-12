/**
 * 设置页「连接与高级」标签：可视化编辑全部热更新配置项
 * （proxyUrl、agentMode、agyCliPath、resumeSessions、idleRecycleMs、cancelGraceMs）。
 */
import React from 'react'
import { Field, SegmentedControl, SwitchRow, TextInput } from 'dsh-provider-ui'
import {
  normalizeAcpBackend,
  normalizeQuotaPillPlacement,
  normalizeQuotaPillStyle,
} from '../../shared/rpc-contract.js'
import type { AcpBackendOption, QuotaPillPlacement, QuotaPillStyle } from '../../shared/rpc-contract.js'
import type { TranslateFn } from '../i18n.js'

export type AcpBackendDraft = AcpBackendOption
export { normalizeAcpBackend, normalizeQuotaPillPlacement, normalizeQuotaPillStyle }

export interface AdvancedSettingsDraft {
  acpBackend: AcpBackendDraft
  proxyUrl: string
  agentMode: string
  agyCliPath: string
  resumeSessions: boolean
  autoSwitchAccountOnQuota: boolean
  quotaPillPlacement: QuotaPillPlacement
  quotaPillStyle: QuotaPillStyle
  idleRecycleMs: string
  cancelGraceMs: string
}

export function extractAdvancedSettings(value: Record<string, unknown> | undefined): AdvancedSettingsDraft {
  const idleRaw = typeof value?.idleRecycleMs === 'number' && Number.isFinite(value.idleRecycleMs)
    ? String(Math.trunc(value.idleRecycleMs))
    : '900000'
  const graceRaw = typeof value?.cancelGraceMs === 'number' && Number.isFinite(value.cancelGraceMs)
    ? String(Math.trunc(value.cancelGraceMs))
    : '30000'
  return {
    acpBackend: normalizeAcpBackend(value?.acpBackend),
    proxyUrl: typeof value?.proxyUrl === 'string' ? value.proxyUrl : '',
    agentMode: typeof value?.agentMode === 'string' ? value.agentMode : '',
    agyCliPath: typeof value?.agyCliPath === 'string' ? value.agyCliPath : '',
    resumeSessions: value?.resumeSessions !== false,
    autoSwitchAccountOnQuota: value?.autoSwitchAccountOnQuota !== false,
    quotaPillPlacement: normalizeQuotaPillPlacement(value?.quotaPillPlacement),
    quotaPillStyle: normalizeQuotaPillStyle(value?.quotaPillStyle),
    idleRecycleMs: idleRaw,
    cancelGraceMs: graceRaw,
  }
}

export function sameAdvancedSettings(a: AdvancedSettingsDraft, b: AdvancedSettingsDraft): boolean {
  return (
    a.acpBackend === b.acpBackend
    && a.proxyUrl.trim() === b.proxyUrl.trim()
    && a.agentMode.trim() === b.agentMode.trim()
    && a.agyCliPath.trim() === b.agyCliPath.trim()
    && a.resumeSessions === b.resumeSessions
    && a.autoSwitchAccountOnQuota === b.autoSwitchAccountOnQuota
    && a.quotaPillPlacement === b.quotaPillPlacement
    && a.quotaPillStyle === b.quotaPillStyle
    && a.idleRecycleMs.trim() === b.idleRecycleMs.trim()
    && a.cancelGraceMs.trim() === b.cancelGraceMs.trim()
  )
}

export function parseBoundedInt(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) return undefined
  return num
}

export function AdvancedTab({
  draft,
  disabled,
  onChange,
  t,
}: {
  draft: AdvancedSettingsDraft
  disabled: boolean
  onChange: (next: AdvancedSettingsDraft) => void
  t: TranslateFn
}) {
  const idleValid = parseBoundedInt(draft.idleRecycleMs, 0, 3_600_000) !== undefined
  const graceValid = parseBoundedInt(draft.cancelGraceMs, 0, 60_000) !== undefined

  return (
    <div style={{ display: 'grid', gap: '12px' }}>
      <span className="dpui-muted">{t('advanced.hint')}</span>

      <Field
        label={t('advanced.acpBackend.label')}
        description={t(`advanced.acpBackend.desc.${draft.acpBackend}`)}
      >
        <SegmentedControl<AcpBackendDraft>
          ariaLabel={t('advanced.acpBackend.label')}
          value={draft.acpBackend}
          onChange={(acpBackend) => onChange({ ...draft, acpBackend })}
          options={[
            { value: 'auto', label: t('advanced.acpBackend.auto'), disabled },
            { value: 'standalone', label: t('advanced.acpBackend.standalone'), disabled },
            { value: 'cli', label: t('advanced.acpBackend.cli'), disabled },
          ]}
        />
      </Field>

      <Field label={t('advanced.proxyUrl.label')} description={t('advanced.proxyUrl.desc')}>
        <TextInput
          type="text"
          disabled={disabled}
          placeholder={t('advanced.proxyUrl.placeholder')}
          value={draft.proxyUrl}
          onChange={(e) => onChange({ ...draft, proxyUrl: e.target.value })}
        />
      </Field>

      <Field label={t('advanced.agentMode.label')} description={t('advanced.agentMode.desc')}>
        <TextInput
          type="text"
          disabled={disabled}
          placeholder={t('advanced.agentMode.placeholder')}
          value={draft.agentMode}
          onChange={(e) => onChange({ ...draft, agentMode: e.target.value })}
        />
      </Field>

      <Field label={t('advanced.agyCliPath.label')}>
        <TextInput
          type="text"
          disabled={disabled}
          placeholder={t('advanced.agyCliPath.placeholder')}
          value={draft.agyCliPath}
          onChange={(e) => onChange({ ...draft, agyCliPath: e.target.value })}
        />
      </Field>

      <SwitchRow
        label={t('advanced.resumeSessions.label')}
        description={t('advanced.resumeSessions.desc')}
        checked={draft.resumeSessions}
        disabled={disabled}
        onChange={(checked) => onChange({ ...draft, resumeSessions: checked })}
      />

      <SwitchRow
        label={t('advanced.autoSwitchAccountOnQuota.label')}
        description={t('advanced.autoSwitchAccountOnQuota.desc')}
        checked={draft.autoSwitchAccountOnQuota}
        disabled={disabled}
        onChange={(checked) => onChange({ ...draft, autoSwitchAccountOnQuota: checked })}
      />

      <Field
        label={t('advanced.quotaPillPlacement.label')}
        description={t(`advanced.quotaPillPlacement.desc.${draft.quotaPillPlacement}`)}
      >
        <SegmentedControl<QuotaPillPlacement>
          ariaLabel={t('advanced.quotaPillPlacement.label')}
          value={draft.quotaPillPlacement}
          onChange={(quotaPillPlacement) => onChange({ ...draft, quotaPillPlacement })}
          options={[
            { value: 'input-right', label: t('advanced.quotaPillPlacement.input-right'), disabled },
            { value: 'composer-dock', label: t('advanced.quotaPillPlacement.composer-dock'), disabled },
          ]}
        />
      </Field>

      <Field
        label={t('advanced.quotaPillStyle.label')}
        description={t(`advanced.quotaPillStyle.desc.${draft.quotaPillStyle}`)}
      >
        <SegmentedControl<QuotaPillStyle>
          ariaLabel={t('advanced.quotaPillStyle.label')}
          value={draft.quotaPillStyle}
          onChange={(quotaPillStyle) => onChange({ ...draft, quotaPillStyle })}
          options={[
            { value: 'bars', label: t('advanced.quotaPillStyle.bars'), disabled },
            { value: 'inline', label: t('advanced.quotaPillStyle.inline'), disabled },
            { value: 'compact', label: t('advanced.quotaPillStyle.compact'), disabled },
          ]}
        />
      </Field>

      <div className="dpui-grid-2">
        <Field
          label={t('advanced.idleRecycleMs.label')}
          description={t('advanced.idleRecycleMs.desc')}
          error={!idleValid ? t('advanced.invalidRange') : undefined}
        >
          <TextInput
            type="number"
            min={0}
            max={3_600_000}
            step={60_000}
            disabled={disabled}
            aria-invalid={!idleValid}
            value={draft.idleRecycleMs}
            onChange={(e) => onChange({ ...draft, idleRecycleMs: e.target.value })}
          />
        </Field>

        <Field
          label={t('advanced.cancelGraceMs.label')}
          description={t('advanced.cancelGraceMs.desc')}
          error={!graceValid ? t('advanced.invalidRange') : undefined}
        >
          <TextInput
            type="number"
            min={0}
            max={60_000}
            step={1_000}
            disabled={disabled}
            aria-invalid={!graceValid}
            value={draft.cancelGraceMs}
            onChange={(e) => onChange({ ...draft, cancelGraceMs: e.target.value })}
          />
        </Field>
      </div>
    </div>
  )
}
