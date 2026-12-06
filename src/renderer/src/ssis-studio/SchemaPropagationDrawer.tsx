// One-Click Downstream Schema Propagation review drawer for SSIS Studio Data Flow (PR 7A).
// Zero inline <svg>, zero Unicode arrows/symbols (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useEffect, useMemo, useState } from 'react'
import type {
  SsisSchemaPropagationChangeDto,
  SsisSchemaPropagationChangeKind,
  SsisSchemaPropagationPlanDto,
  SsisSchemaPropagationSeverity
} from '../../../shared/ssis-studio/dataflow'
import Icon from '../Icon'

export interface SchemaPropagationDrawerProps {
  readonly plan: SsisSchemaPropagationPlanDto
  readonly applying: boolean
  readonly error: string
  readonly onApply: (selectedChangeIds: readonly string[]) => void
  readonly onClose: () => void
  readonly onFocusComponent: (componentId: string) => void
}

interface HopGroup {
  readonly key: string
  readonly hopOrder: number
  readonly componentId: string
  readonly componentName: string
  readonly componentKind: string
  readonly componentRole: string
  readonly changes: readonly SsisSchemaPropagationChangeDto[]
}

function severityLabel(sev: SsisSchemaPropagationSeverity): string {
  if (sev === 'safe') return 'Safe'
  if (sev === 'warning') return 'Warning'
  return 'Breaking'
}

function severityTone(sev: SsisSchemaPropagationSeverity): string {
  if (sev === 'safe') return 'ok'
  if (sev === 'warning') return 'warn'
  return 'err'
}

function changeKindLabel(kind: SsisSchemaPropagationChangeKind): string {
  switch (kind) {
    case 'syncInputColumn': return 'Input Sync'
    case 'syncOutputColumn': return 'Output Sync'
    case 'typeNarrowing': return 'Type Narrowing'
    case 'unionAllMismatch': return 'Union All Parity'
    case 'mergeJoinSortWarning': return 'Merge Join Sort'
    case 'aggregateTypeUpdate': return 'Aggregate / Pivot'
    case 'dataConversionCastWarning': return 'Data Conversion'
    case 'lookupMismatch': return 'Lookup Parity'
    case 'scriptRebuildWarning': return 'Script Rebuild'
    case 'derivedExpressionReview': return 'Expression Review'
    case 'destinationMetadataDrift': return 'Destination Drift'
    case 'breakingRemovedColumn': return 'Removed Column'
  }
}

export function buildDefaultSelectedChangeIds(plan: SsisSchemaPropagationPlanDto): ReadonlySet<string> {
  const next = new Set<string>()
  for (const ch of plan.changes) {
    if (ch.defaultSelected && ch.canApply && ch.severity === 'safe') {
      next.add(ch.changeId)
    }
  }
  return next
}

export function groupChangesByHop(changes: readonly SsisSchemaPropagationChangeDto[]): readonly HopGroup[] {
  const ordered = [...changes].sort((a, b) => {
    if (a.hopOrder !== b.hopOrder) return a.hopOrder - b.hopOrder
    return a.componentName.localeCompare(b.componentName)
  })
  const groups: HopGroup[] = []
  const byKey = new Map<string, SsisSchemaPropagationChangeDto[]>()
  for (const ch of ordered) {
    const key = `${ch.hopOrder}:${ch.componentId}`
    let bucket = byKey.get(key)
    if (!bucket) {
      bucket = []
      byKey.set(key, bucket)
      groups.push({
        key,
        hopOrder: ch.hopOrder,
        componentId: ch.componentId,
        componentName: ch.componentName,
        componentKind: ch.componentKind,
        componentRole: ch.componentRole,
        changes: bucket
      })
    }
    bucket.push(ch)
  }
  return groups
}

export default function SchemaPropagationDrawer({
  plan,
  applying,
  error,
  onApply,
  onClose,
  onFocusComponent
}: SchemaPropagationDrawerProps) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => buildDefaultSelectedChangeIds(plan))
  const [severityFilter, setSeverityFilter] = useState<'all' | SsisSchemaPropagationSeverity>('all')

  // Reset default selection whenever the plan identity/change set updates
  const planSignature = useMemo(
    () => plan.changes.map(c => c.changeId).join('|'),
    [plan.changes]
  )
  useEffect(() => {
    setSelectedIds(buildDefaultSelectedChangeIds(plan))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planSignature])

  const applicableChanges = useMemo(
    () => plan.changes.filter(c => c.canApply && c.severity !== 'breaking'),
    [plan.changes]
  )

  const filteredChanges = useMemo(
    () => (severityFilter === 'all' ? plan.changes : plan.changes.filter(c => c.severity === severityFilter)),
    [plan.changes, severityFilter]
  )

  const hopGroups = useMemo(() => groupChangesByHop(filteredChanges), [filteredChanges])

  const selectedCount = useMemo(() => {
    let n = 0
    for (const ch of applicableChanges) {
      if (selectedIds.has(ch.changeId)) n++
    }
    return n
  }, [applicableChanges, selectedIds])

  const toggleChange = (changeId: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(changeId)) next.delete(changeId)
      else next.add(changeId)
      return next
    })
  }

  const toggleHopGroup = (group: HopGroup) => {
    const hopApplicable = group.changes.filter(c => c.canApply && c.severity !== 'breaking')
    if (hopApplicable.length === 0) return
    const allSelected = hopApplicable.every(c => selectedIds.has(c.changeId))
    setSelectedIds(prev => {
      const next = new Set(prev)
      for (const ch of hopApplicable) {
        if (allSelected) next.delete(ch.changeId)
        else next.add(ch.changeId)
      }
      return next
    })
  }

  const selectSafeOnly = () => {
    setSelectedIds(buildDefaultSelectedChangeIds(plan))
  }

  const selectAllApplicable = () => {
    setSelectedIds(new Set(applicableChanges.map(c => c.changeId)))
  }

  const clearSelection = () => {
    setSelectedIds(new Set())
  }

  const handleApplyClick = () => {
    const orderedIds = applicableChanges
      .filter(c => selectedIds.has(c.changeId))
      .map(c => c.changeId)
    if (orderedIds.length === 0) return
    onApply(orderedIds)
  }

  return <section
    className="ssis-prop-drawer"
    role="region"
    aria-label="Downstream Schema Propagation Preview"
  >
    <header className="ssis-prop-head">
      <div className="ssis-prop-title-wrap">
        <Icon name="sync" />
        <strong className="ssis-prop-title">Downstream Schema Propagation</strong>
        {plan.refreshedComponentName && <span className="ssis-pill info">
          From {plan.refreshedComponentName}
        </span>}
        <span className="ssis-pill ok">{plan.safeCount} safe</span>
        {plan.warningCount > 0 && <span className="ssis-pill warn">{plan.warningCount} {plan.warningCount === 1 ? 'warning' : 'warnings'}</span>}
        {plan.breakingCount > 0 && <span className="ssis-pill err">{plan.breakingCount} breaking</span>}
      </div>
      <button
        type="button"
        className="ui-button icon-button"
        title="Close Schema Propagation Preview"
        aria-label="Close Schema Propagation Preview"
        onClick={onClose}
      >
        <Icon name="close" />
      </button>
    </header>

    {plan.warnings.length > 0 && <div className="ssis-prop-alerts" role="alert">
      {plan.warnings.map((w, idx) => <div key={idx} className="ssis-prop-alert-row">
        <Icon name="warning" />
        <span>{w}</span>
      </div>)}
    </div>}

    {error && <div className="ssis-prop-error" role="alert">
      <Icon name="error" />
      <span>{error}</span>
    </div>}

    <div className="ssis-prop-toolbar">
      <div className="ssis-prop-filters" role="group" aria-label="Filter propagation changes by severity">
        <button
          type="button"
          className={`ssis-prop-filter-btn${severityFilter === 'all' ? ' is-active' : ''}`}
          aria-pressed={severityFilter === 'all'}
          onClick={() => setSeverityFilter('all')}
        >
          All ({plan.totalCount})
        </button>
        <button
          type="button"
          className={`ssis-prop-filter-btn${severityFilter === 'safe' ? ' is-active' : ''}`}
          aria-pressed={severityFilter === 'safe'}
          onClick={() => setSeverityFilter('safe')}
        >
          Safe ({plan.safeCount})
        </button>
        <button
          type="button"
          className={`ssis-prop-filter-btn${severityFilter === 'warning' ? ' is-active' : ''}`}
          aria-pressed={severityFilter === 'warning'}
          onClick={() => setSeverityFilter('warning')}
        >
          Warnings ({plan.warningCount})
        </button>
        <button
          type="button"
          className={`ssis-prop-filter-btn${severityFilter === 'breaking' ? ' is-active' : ''}`}
          aria-pressed={severityFilter === 'breaking'}
          onClick={() => setSeverityFilter('breaking')}
        >
          Breaking ({plan.breakingCount})
        </button>
      </div>

      <div className="ssis-prop-bulk-actions">
        <button type="button" className="ssis-lineage-clear-link" onClick={selectSafeOnly}>
          Safe only
        </button>
        <button type="button" className="ssis-lineage-clear-link" onClick={selectAllApplicable}>
          All applicable ({applicableChanges.length})
        </button>
        <button type="button" className="ssis-lineage-clear-link" onClick={clearSelection}>
          None
        </button>
      </div>
    </div>

    <div className="ssis-prop-body">
      {hopGroups.length === 0 ? <div className="ssis-lineage-empty">
        <Icon name="pass" />
        <span>No downstream schema changes match the current filter.</span>
      </div> : hopGroups.map(group => {
        const hopApplicable = group.changes.filter(c => c.canApply && c.severity !== 'breaking')
        const hopSelectedCount = hopApplicable.filter(c => selectedIds.has(c.changeId)).length
        return <div key={group.key} className="ssis-prop-hop-card">
          <div className="ssis-prop-hop-head">
            <span className="ssis-prop-hop-badge">Hop {group.hopOrder}</span>
            <button
              type="button"
              className="ssis-prop-hop-comp-btn"
              title={`Focus ${group.componentName} on Data Flow canvas`}
              onClick={() => onFocusComponent(group.componentId)}
            >
              <strong>{group.componentName}</strong>
              <span className="ssis-prop-hop-kind">{group.componentKind}</span>
            </button>
            <span className="ssis-prop-hop-count">
              {group.changes.length} {group.changes.length === 1 ? 'item' : 'items'}
            </span>
            {hopApplicable.length > 0 && <button
              type="button"
              className="ssis-lineage-clear-link"
              onClick={() => toggleHopGroup(group)}
            >
              {hopSelectedCount === hopApplicable.length ? 'Uncheck hop' : 'Check hop'}
            </button>}
          </div>

          <div className="ssis-prop-change-list" role="list">
            {group.changes.map(ch => {
              const selectable = ch.canApply && ch.severity !== 'breaking'
              const checked = selectable && selectedIds.has(ch.changeId)
              return <label
                key={ch.changeId}
                role="listitem"
                className={`ssis-prop-change-row sev-${ch.severity}${selectable ? '' : ' is-advisory'}`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!selectable || applying}
                  aria-label={`${ch.componentName} ${ch.columnName} ${changeKindLabel(ch.changeKind)}`}
                  onChange={() => { if (selectable) toggleChange(ch.changeId) }}
                />
                <div className="ssis-prop-change-content">
                  <div className="ssis-prop-change-top">
                    <span className={`ssis-pill ${severityTone(ch.severity)}`}>
                      <Icon name={ch.severity === 'safe' ? 'pass' : ch.severity === 'warning' ? 'warning' : 'error'} />
                      <span>{severityLabel(ch.severity)}</span>
                    </span>
                    <span className="ssis-prop-kind-tag">{changeKindLabel(ch.changeKind)}</span>
                    <code className="ssis-prop-col">{ch.columnName}</code>
                    {ch.targetEndpointName && <span className="ssis-prop-endpoint">{ch.targetEndpointName}</span>}
                    {!selectable && <span className="ssis-pill neutral">
                      {ch.severity === 'breaking' ? 'Manual fix required' : 'Review only'}
                    </span>}
                    {(ch.beforeType || ch.afterType) && <span className="ssis-prop-diff">
                      {ch.beforeType && <code className="ssis-hop-prev">{ch.beforeType}</code>}
                      {ch.beforeType && ch.afterType && <Icon name="arrow-right" />}
                      {ch.afterType && <code className="ssis-prop-after">{ch.afterType}</code>}
                    </span>}
                  </div>
                  <div className="ssis-prop-summary">{ch.summary}</div>
                  {ch.detail && <div className="ssis-prop-detail">{ch.detail}</div>}
                </div>
              </label>
            })}
          </div>
        </div>
      })}
    </div>

    <footer className="ssis-prop-footer">
      <div className="ssis-prop-footer-note">
        <Icon name="history" />
        <span>
          {selectedCount} of {applicableChanges.length} applicable changes selected · Applies in memory as 1 atomic Undo step (no disk write until Save)
        </span>
      </div>
      <div className="ssis-prop-footer-actions">
        <button
          type="button"
          className="ui-button"
          data-control-variant="secondary"
          disabled={applying}
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          type="button"
          className="ui-button primary"
          disabled={applying || selectedCount === 0}
          onClick={handleApplyClick}
        >
          <Icon name={applying ? 'loading' : 'check'} spin={applying} />
          <span>{applying ? 'Applying…' : `Apply Selected (${selectedCount})`}</span>
        </button>
      </div>
    </footer>
  </section>
}
