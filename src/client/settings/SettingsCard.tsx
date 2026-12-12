/**
 * Antigravity ACP 设置卡片（账号 / 模型 / 连接与高级 三分页）。
 *
 * - 兼容带前缀的设置命名空间（如 `include:llm-antigravity-acp` 与 `llm-antigravity-acp`）；
 * - 切账号后自动联动刷新模型目录；隐藏账号分页时停止后台额度请求；
 * - 经 `remote.settings.mutate` 原子提交 `hiddenModels` 与全部热更新高级配置。
 */
import React from 'react'
import { DirtyBar, Notice, ProviderShell } from 'dsh-provider-ui'
import { canonicalHiddenModels, sameHiddenModels } from '../../shared/model-groups.js'
import { SETTINGS_ENTRY_ID, matchSettingsNamespace } from '../../shared/rpc-contract.js'
import type { ModelRowView, SettingsNamespaceLike } from '../../shared/rpc-contract.js'
import { useClientTranslator } from '../i18n.js'
import type { ClientLocaleServiceLike } from '../i18n.js'
import { useHostMessageLocalizer } from '../host-message.js'
import { unwrapEnvelope } from '../remote.js'
import type { AntigravityClientApi, ClientContextLike } from '../remote.js'
import { AccountsTab } from './AccountsTab.js'
import { CliInstallAction } from './CliInstallAction.js'
import type { CliInstallState } from './CliInstallAction.js'
import {
  AdvancedTab,
  extractAdvancedSettings,
  parseBoundedInt,
  sameAdvancedSettings,
} from './AdvancedTab.js'
import type { AdvancedSettingsDraft } from './AdvancedTab.js'
import { ModelsTab } from './ModelsTab.js'

export { matchSettingsNamespace }
export type SettingsNamespace = SettingsNamespaceLike

interface SettingsDocument {
  writable?: boolean
  namespaces?: SettingsNamespace[]
}

function isMatchingNamespaceId(ns: string | undefined, activeNs: string | null): boolean {
  if (!ns) return true
  if (activeNs && ns === activeNs) return true
  return ns === SETTINGS_ENTRY_ID || ns.endsWith(`:${SETTINGS_ENTRY_ID}`)
}

const DEFAULT_ADVANCED = extractAdvancedSettings(undefined)

export function AntigravitySettingsCard({
  remote,
  api,
  locale,
}: {
  remote: ClientContextLike['remote']
  api: AntigravityClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const localize = useHostMessageLocalizer(locale)
  const [tab, setTab] = React.useState<'account' | 'models' | 'advanced'>('account')
  const [models, setModels] = React.useState<ModelRowView[]>([])
  const [refreshingModels, setRefreshingModels] = React.useState(false)
  const [matchedNs, setMatchedNs] = React.useState<string | null>(null)
  const [revision, setRevision] = React.useState<number | null>(null)
  const [writable, setWritable] = React.useState(false)
  const [baseline, setBaseline] = React.useState<string[]>([])
  const [draft, setDraft] = React.useState<string[]>([])
  const [advBaseline, setAdvBaseline] = React.useState<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const [advDraft, setAdvDraft] = React.useState<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const [saving, setSaving] = React.useState(false)
  const [status, setStatus] = React.useState<{ kind: 'ok' | 'error' | 'busy'; text: string } | null>(null)
  const [cliState, setCliState] = React.useState<CliInstallState | null>(null)
  const [installingCli, setInstallingCli] = React.useState(false)
  const [cliRefreshVersion, setCliRefreshVersion] = React.useState(0)
  const alive = React.useRef(true)
  const baselineRef = React.useRef<string[]>([])
  const advBaselineRef = React.useRef<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const matchedNsRef = React.useRef<string | null>(null)

  React.useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const loadSettings = React.useCallback(async () => {
    if (!remote?.settings?.describe) {
      setStatus({ kind: 'error', text: t('settings.noDescribe') })
      return
    }
    try {
      const doc = unwrapEnvelope(await remote.settings.describe()) as SettingsDocument
      if (!alive.current) return
      const ns = matchSettingsNamespace(doc.namespaces)
      const nsId = typeof ns?.ns === 'string' ? ns.ns : null
      matchedNsRef.current = nsId
      setMatchedNs(nsId)
      setWritable(doc.writable === true && nsId !== null)
      setRevision(typeof ns?.revision === 'number' ? ns.revision : null)

      const hidden = canonicalHiddenModels(ns?.value?.hiddenModels)
      const prevBaseline = baselineRef.current
      baselineRef.current = hidden
      setBaseline(hidden)
      setDraft((prev) => (sameHiddenModels(prev, prevBaseline) ? hidden : prev))

      const nextAdv = extractAdvancedSettings(ns?.value)
      const prevAdvBaseline = advBaselineRef.current
      advBaselineRef.current = nextAdv
      setAdvBaseline(nextAdv)
      setAdvDraft((prev) => (sameAdvancedSettings(prev, prevAdvBaseline) ? nextAdv : prev))
    } catch (error) {
      if (alive.current) setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
    }
  }, [remote, t])

  const catalogGeneration = React.useRef(0)
  const [catalogError, setCatalogError] = React.useState<string>()
  const loadModels = React.useCallback(async (force = false) => {
    const generation = ++catalogGeneration.current
    setCatalogError(undefined)
    setRefreshingModels(true)
    try {
      const result = await api.listModels(force)
      if (!alive.current || catalogGeneration.current !== generation) return
      setModels(result.models)
      if (result.status === 'error') setCatalogError(result.message)
    } catch (error) {
      if (alive.current && catalogGeneration.current === generation) {
        setCatalogError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (alive.current && catalogGeneration.current === generation) setRefreshingModels(false)
    }
  }, [api])

  React.useEffect(() => {
    void loadSettings()
    void loadModels(false)
    const offSettings = remote?.$on?.('settings/document-updated', (ns) => {
      if (isMatchingNamespaceId(ns, matchedNsRef.current)) void loadSettings()
    })
    const offAccount = api.subscribeAccountChanged(() => {
      setModels([])
      void loadModels(false)
    })
    return () => {
      if (typeof offSettings === 'function') offSettings()
      offAccount()
    }
  }, [api, loadSettings, loadModels, remote])

  const modelsDirty = !sameHiddenModels(draft, baseline)
  const advDirty = !sameAdvancedSettings(advDraft, advBaseline)
  const idleParsed = parseBoundedInt(advDraft.idleRecycleMs, 0, 3_600_000)
  const graceParsed = parseBoundedInt(advDraft.cancelGraceMs, 0, 60_000)
  const advValid = idleParsed !== undefined && graceParsed !== undefined

  const toggleModel = (id: string) => {
    if (saving) return
    setDraft((prev) => {
      const set = new Set(prev)
      if (set.has(id)) set.delete(id)
      else set.add(id)
      return canonicalHiddenModels([...set])
    })
  }

  const commitOps = async (
    ops: Array<{ op: 'set'; path: string[]; value: unknown }>,
    onSuccess: () => void,
  ) => {
    if (!writable || !matchedNs || revision === null || !remote?.settings?.mutate || saving) return
    setSaving(true)
    setStatus({ kind: 'busy', text: t('settings.saving') })
    try {
      unwrapEnvelope(await remote.settings.mutate(matchedNs, ops, revision))
      if (!alive.current) return
      onSuccess()
      setStatus({ kind: 'ok', text: t('settings.saved') })
      await loadSettings()
    } catch (error) {
      if (alive.current) {
        setStatus({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
        await loadSettings()
      }
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  const saveModels = () => {
    if (!modelsDirty) return
    void commitOps([{ op: 'set', path: ['hiddenModels'], value: draft }], () => {
      baselineRef.current = draft
      setBaseline(draft)
    })
  }

  /** Запускает автоустановку официального CLI с вкладки моделей и синхронизирует обе вкладки. */
  const handleInstallCliFromModels = async () => {
    setInstallingCli(true)
    setStatus({ kind: 'busy', text: t('accounts.installingCliNotice') })
    try {
      const outcome = await api.installCli()
      if (!alive.current) return
      setStatus({ kind: 'ok', text: localize(outcome.message) })
      setCliState((prev) => (prev ? { ...prev, cliInstalled: true } : { cliInstalled: true }))
      setCliRefreshVersion((v) => v + 1)
      void loadModels(true)
    } catch (error) {
      if (alive.current) {
        setStatus({ kind: 'error', text: localize(error instanceof Error ? error.message : String(error)) })
      }
    } finally {
      if (alive.current) setInstallingCli(false)
    }
  }

  const saveAdvanced = () => {
    if (!advDirty || !advValid || idleParsed === undefined || graceParsed === undefined) return
    const ops: Array<{ op: 'set'; path: string[]; value: unknown }> = []
    if (advDraft.acpBackend !== advBaseline.acpBackend) {
      ops.push({ op: 'set', path: ['acpBackend'], value: advDraft.acpBackend })
    }
    if (advDraft.proxyUrl.trim() !== advBaseline.proxyUrl.trim()) {
      ops.push({ op: 'set', path: ['proxyUrl'], value: advDraft.proxyUrl.trim() })
    }
    if (advDraft.agentMode.trim() !== advBaseline.agentMode.trim()) {
      ops.push({ op: 'set', path: ['agentMode'], value: advDraft.agentMode.trim() })
    }
    if (advDraft.agyCliPath.trim() !== advBaseline.agyCliPath.trim()) {
      ops.push({ op: 'set', path: ['agyCliPath'], value: advDraft.agyCliPath.trim() })
    }
    if (advDraft.resumeSessions !== advBaseline.resumeSessions) {
      ops.push({ op: 'set', path: ['resumeSessions'], value: advDraft.resumeSessions })
    }
    if (advDraft.autoSwitchAccountOnQuota !== advBaseline.autoSwitchAccountOnQuota) {
      ops.push({ op: 'set', path: ['autoSwitchAccountOnQuota'], value: advDraft.autoSwitchAccountOnQuota })
    }
    if (advDraft.quotaPillPlacement !== advBaseline.quotaPillPlacement) {
      ops.push({ op: 'set', path: ['quotaPillPlacement'], value: advDraft.quotaPillPlacement })
    }
    if (advDraft.quotaPillStyle !== advBaseline.quotaPillStyle) {
      ops.push({ op: 'set', path: ['quotaPillStyle'], value: advDraft.quotaPillStyle })
    }
    if (advDraft.idleRecycleMs.trim() !== advBaseline.idleRecycleMs.trim()) {
      ops.push({ op: 'set', path: ['idleRecycleMs'], value: idleParsed })
    }
    if (advDraft.cancelGraceMs.trim() !== advBaseline.cancelGraceMs.trim()) {
      ops.push({ op: 'set', path: ['cancelGraceMs'], value: graceParsed })
    }
    if (ops.length === 0) return
    const normalized: AdvancedSettingsDraft = {
      acpBackend: advDraft.acpBackend,
      proxyUrl: advDraft.proxyUrl.trim(),
      agentMode: advDraft.agentMode.trim(),
      agyCliPath: advDraft.agyCliPath.trim(),
      resumeSessions: advDraft.resumeSessions,
      autoSwitchAccountOnQuota: advDraft.autoSwitchAccountOnQuota,
      quotaPillPlacement: advDraft.quotaPillPlacement,
      quotaPillStyle: advDraft.quotaPillStyle,
      idleRecycleMs: String(idleParsed),
      cancelGraceMs: String(graceParsed),
    }
    void commitOps(ops, () => {
      advBaselineRef.current = normalized
      setAdvBaseline(normalized)
      setAdvDraft(normalized)
      api.updateQuotaPillSettings?.({
        placement: normalized.quotaPillPlacement,
        style: normalized.quotaPillStyle,
      })
      if (ops.some((op) => op.path[0] === 'acpBackend' || op.path[0] === 'agyCliPath')) {
        setCliRefreshVersion((v) => v + 1)
      }
    })
  }

  return (
    <ProviderShell
      className="antigravity-settings-card"
      activeTab={tab}
      onTabChange={setTab}
      tablistAriaLabel={t('settings.tablist')}
      tabs={[
        {
          id: 'account',
          label: t('settings.tab.account'),
          keepMounted: true,
          content: (
            <AccountsTab
              api={api}
              backend={advBaseline.acpBackend}
              active={tab === 'account'}
              cliRefreshVersion={cliRefreshVersion}
              onCliStateChange={setCliState}
              t={t}
              localize={localize}
            />
          ),
        },
        {
          id: 'models',
          label: t('settings.tab.models'),
          keepMounted: true,
          content: (
            <>
              {status ? <Notice kind={status.kind}>{localize(status.text)}</Notice> : null}
              {catalogError ? <Notice kind="error">{localize(catalogError)}</Notice> : null}
              {cliState && !cliState.cliInstalled ? (
                <div className="dpui-row" style={{ marginBottom: '8px' }}>
                  <CliInstallAction
                    cliInstalled={cliState.cliInstalled}
                    cliAutoInstallAvailable={cliState.cliAutoInstallAvailable}
                    cliDownloadUrl={cliState.cliDownloadUrl}
                    installing={installingCli}
                    disabled={saving}
                    onInstall={() => { void handleInstallCliFromModels() }}
                    t={t}
                  />
                </div>
              ) : null}
              <ModelsTab
                models={models}
                hiddenModels={draft}
                disabled={!writable || saving}
                refreshing={refreshingModels}
                onToggle={toggleModel}
                onRefresh={() => { void loadModels(true) }}
                t={t}
              />
              <DirtyBar
                dirty={modelsDirty}
                saving={saving}
                saveLabel={t('settings.saveModels')}
                savingLabel={t('settings.saving')}
                discardLabel={t('settings.discard')}
                onSave={saveModels}
                onDiscard={() => setDraft(baseline)}
              />
            </>
          ),
        },
        {
          id: 'advanced',
          label: t('settings.tab.advanced'),
          keepMounted: true,
          content: (
            <>
              {status ? <Notice kind={status.kind}>{localize(status.text)}</Notice> : null}
              {!writable ? <Notice kind="busy">{t('settings.readonly')}</Notice> : null}
              <AdvancedTab
                draft={advDraft}
                disabled={!writable || saving}
                onChange={setAdvDraft}
                t={t}
              />
              <DirtyBar
                dirty={advDirty}
                saving={saving}
                canSave={advValid && writable}
                saveLabel={t('settings.saveAdvanced')}
                savingLabel={t('settings.saving')}
                discardLabel={t('settings.discard')}
                onSave={saveAdvanced}
                onDiscard={() => setAdvDraft(advBaseline)}
              />
            </>
          ),
        },
      ]}
    />
  )
}
