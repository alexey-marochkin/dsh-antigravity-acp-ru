/**
 * 设置页「模型」标签（`ModelList` + `Notice.action` + `EmptyState`）。
 */

import type { ModelItem } from 'dsh-provider-ui'
import { Button, EmptyState, ModelList, Notice, Stack } from 'dsh-provider-ui'
import { compareModelDisplayGroups, type ModelDisplayGroup, modelDisplayGroup } from '../../shared/model-groups.js'
import type { ModelRowView } from '../../shared/rpc-contract.js'
import { createStaticTranslator, type TranslateFn } from '../i18n.js'

const DEFAULT_T = createStaticTranslator()

export function ModelsTab({
  models,
  hiddenModels,
  disabled,
  noAccount = false,
  loading = false,
  refreshing,
  saveError,
  onRetrySave,
  onDismissSaveError,
  onGoToAccounts,
  onToggle,
  onBatchToggle,
  onRefresh,
  t = DEFAULT_T,
}: {
  models: readonly ModelRowView[]
  hiddenModels: readonly string[]
  disabled: boolean
  noAccount?: boolean
  loading?: boolean
  refreshing: boolean
  saveError?: string | null
  onRetrySave?: () => void
  onDismissSaveError?: () => void
  onGoToAccounts?: () => void
  onToggle: (id: string, enabled: boolean) => void
  onBatchToggle?: (ids: readonly string[], enabled: boolean) => void
  onRefresh: () => void
  t?: TranslateFn
}) {
  const hiddenSet = new Set(hiddenModels)
  const known = new Set(models.map((m) => m.id))
  const rows: Array<ModelRowView & { inCatalog: boolean }> = [
    ...models.map((m) => ({ ...m, inCatalog: true })),
    ...hiddenModels.filter((id) => !known.has(id)).map((id) => ({ id, name: id, inCatalog: false })),
  ]

  const otherName = t('models.otherFamily')
  const grouped = new Map<string, { meta: ModelDisplayGroup; rows: Array<ModelRowView & { inCatalog: boolean }> }>()
  for (const row of rows) {
    const meta = modelDisplayGroup(row.id, otherName)
    const existing = grouped.get(meta.key)
    if (existing) existing.rows.push(row)
    else grouped.set(meta.key, { meta, rows: [row] })
  }

  const orderedGroups = [...grouped.values()].sort((a, b) => compareModelDisplayGroups(a.meta, b.meta))
  const items: ModelItem[] = []
  const enabledIds = new Set<string>()
  for (const { meta, rows: groupRows } of orderedGroups) {
    for (const row of groupRows) {
      const enabled = !hiddenSet.has(row.id)
      if (enabled) enabledIds.add(row.id)
      items.push({
        id: row.id,
        name: row.name,
        group: meta.name,
        tags: row.inCatalog ? undefined : [{ label: t('models.notInCatalog'), tone: 'warn' }],
        disabled,
      })
    }
  }

  const allHidden = models.length > 0 && enabledIds.size === 0
  // Сохранённые исключения видны и без каталога, поэтому пустое состояние списка может не появиться.
  const onlyExceptions = models.length === 0 && rows.length > 0 && !noAccount && !loading && !refreshing

  return (
    <Stack gap="10px">
      {saveError ? (
        <Notice
          kind="error"
          dismissible={Boolean(onDismissSaveError)}
          onDismiss={onDismissSaveError}
          action={
            onRetrySave ? (
              <Button size="sm" onClick={onRetrySave}>
                {t('ui.retry')}
              </Button>
            ) : undefined
          }
        >
          {saveError}
        </Notice>
      ) : null}
      {allHidden ? <Notice kind="warn">{t('models.allHiddenWarn')}</Notice> : null}
      {onlyExceptions ? <Notice kind="info">{t('models.empty')}</Notice> : null}
      {noAccount && models.length === 0 && !loading ? (
        <EmptyState
          surface="card"
          align="start"
          compact
          title={t('models.noAccountTitle')}
          description={t('models.noAccountDesc')}
          action={
            onGoToAccounts ? (
              <Button variant="primary" size="sm" onClick={onGoToAccounts}>
                {t('models.goToAccounts')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <ModelList
          models={items}
          enabledIds={enabledIds}
          searchable={rows.length > 6}
          searchPlaceholder={t('models.searchPlaceholder')}
          showEnabledFilter={rows.length > 6 || hiddenModels.length > 0}
          enabledOnlyLabel={t('ui.enabledOnly')}
          collapsibleGroups
          loading={loading}
          onToggle={onToggle}
          onBatchToggle={disabled ? undefined : onBatchToggle}
          onRefresh={onRefresh}
          refreshing={refreshing}
          refreshLabel={t('models.refresh')}
          refreshingLabel={t('models.refreshing')}
          enableAllLabel={t('models.selectAll')}
          disableAllLabel={t('models.selectNone')}
          emptyState={<EmptyState surface="plain" compact title={t('models.empty')} />}
        />
      )}
    </Stack>
  )
}
