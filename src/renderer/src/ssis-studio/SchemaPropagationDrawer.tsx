// One-Click Downstream Schema Propagation review drawer for SSIS Studio Data Flow (PR 7A).
// Zero inline <svg>, zero Unicode arrows/symbols (tests/icons.test.ts), zero raw DOM HTML sinks (tests/grid-lint.test.ts).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  SsisSchemaPropagationChangeDto,
  SsisSchemaPropagationChangeKind,
  SsisSchemaPropagationPlanDto,
  SsisSchemaPropagationSeverity
} from '../../../shared/ssis-studio/dataflow'
import ResizableDock from '../kit/ResizableDock'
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
  const [confirmHiddenApply, setConfirmHiddenApply] = useState(false)
  const applyRef = useRef<HTMLButtonElement>(null), backRef = useRef<HTMLButtonElement>(null), wentBack = useRef(false)
  // Asking and going back each remove the focused button. A check box that closes the question keeps its focus.
  useLayoutEffect(() => {
    if (confirmHiddenApply) backRef.current?.focus()
    else if (wentBack.current) applyRef.current?.focus()
    wentBack.current = false
  }, [confirmHiddenApply])

  // Reset default selection whenever the plan identity/change set updates
  const planSignature = useMemo(
    () => plan.changes.map(c => c.changeId).join('|'),
    [plan.changes]
  )
  useEffect(() => {
    setSelectedIds(buildDefaultSelectedChangeIds(plan))
    setSeverityFilter('all')
    setConfirmHiddenApply(false)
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

  const visibleApplicableChanges = useMemo(
    () => filteredChanges.filter(c => c.canApply && c.severity !== 'breaking'),
    [filteredChanges]
  )

  const hopGroups = useMemo(() => groupChangesByHop(filteredChanges), [filteredChanges])

  const selectedCount = useMemo(() => {
    let n = 0
    for (const ch of applicableChanges) {
      if (selectedIds.has(ch.changeId)) n++
    }
    return n
  }, [applicableChanges, selectedIds])

  const visibleSelectedCount = useMemo(() => {
    let n = 0
    for (const ch of visibleApplicableChanges) {
      if (selectedIds.has(ch.changeId)) n++
    }
    return n
  }, [visibleApplicableChanges, selectedIds])

  const hiddenSelectedCount = Math.max(0, selectedCount - visibleSelectedCount)

  const toggleChange = (changeId: string) => {
    setConfirmHiddenApply(false)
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
    setConfirmHiddenApply(false)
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
    setConfirmHiddenApply(false)
    setSelectedIds(buildDefaultSelectedChangeIds(plan))
  }

  const selectAllApplicable = () => {
    setConfirmHiddenApply(false)
    const scope = severityFilter === 'all' ? applicableChanges : visibleApplicableChanges
    setSelectedIds(prev => {
      if (severityFilter === 'all') return new Set(scope.map(c => c.changeId))
      const next = new Set(prev)
      for (const ch of scope) next.add(ch.changeId)
      return next
    })
  }

  const clearSelection = () => {
    setConfirmHiddenApply(false)
    if (severityFilter === 'all') {
      setSelectedIds(new Set())
      return
    }
    setSelectedIds(prev => {
      const next = new Set(prev)
      for (const ch of visibleApplicableChanges) next.delete(ch.changeId)
      return next
    })
  }

  const uncheckHiddenSelected = () => {
    setConfirmHiddenApply(false)
    const visibleSet = new Set(visibleApplicableChanges.map(c => c.changeId))
    setSelectedIds(prev => {
      const next = new Set<string>()
      for (const id of prev) {
        if (visibleSet.has(id)) next.add(id)
      }
      return next
    })
  }

  const handleApplyClick = () => {
    const orderedIds = applicableChanges
      .filter(c => selectedIds.has(c.changeId))
      .map(c => c.changeId)
    if (orderedIds.length === 0) return
    // P1-26: Never silently apply hidden filtered-out changes without explicit user confirmation.
    if (hiddenSelectedCount > 0 && !confirmHiddenApply) {
      setConfirmHiddenApply(true)
      return
    }
    setConfirmHiddenApply(false)
    onApply(orderedIds)
  }

  const handleApplyVisibleOnly = () => {
    const orderedVisibleIds = visibleApplicableChanges
      .filter(c => selectedIds.has(c.changeId))
      .map(c => c.changeId)
    if (orderedVisibleIds.length === 0) return
    setConfirmHiddenApply(false)
    onApply(orderedVisibleIds)
  }

  return <ResizableDock
    as="section"
    side="bottom"
    className="ssis-prop-drawer"
    sashClassName="ssis-prop-drawer-sash"
    role="region"
    aria-label="Downstream Schema Propagation Preview"
    label="Resize Downstream Schema Propagation Preview"
    storageKey="ssis.df.schemaProp"
    defaultSize={300}
    minSize={180}
    maxSize={680}
    minOtherSize={140}
    maxShare={0.7}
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
          onClick={() => { setSeverityFilter('all'); setConfirmHiddenApply(false) }}
        >
          All ({plan.totalCount})
        </button>
        <button
          type="button"
          className={`ssis-prop-filter-btn${severityFilter === 'safe' ? ' is-active' : ''}`}
          aria-pressed={severityFilter === 'safe'}
          onClick={() => { setSeverityFilter('safe'); setConfirmHiddenApply(false) }}
        >
          Safe ({plan.safeCount})
        </button>
        <button
          type="button"
          className={`ssis-prop-filter-btn${severityFilter === 'warning' ? ' is-active' : ''}`}
          aria-pressed={severityFilter === 'warning'}
          onClick={() => { setSeverityFilter('warning'); setConfirmHiddenApply(false) }}
        >
          Warnings ({plan.warningCount})
        </button>
        <button
          type="button"
          className={`ssis-prop-filter-btn${severityFilter === 'breaking' ? ' is-active' : ''}`}
          aria-pressed={severityFilter === 'breaking'}
          onClick={() => { setSeverityFilter('breaking'); setConfirmHiddenApply(false) }}
        >
          Breaking ({plan.breakingCount})
        </button>
      </div>

      <div className="ssis-prop-bulk-actions">
        <button type="button" className="ssis-lineage-clear-link" onClick={selectSafeOnly}>
          Safe only
        </button>
        <button type="button" className="ssis-lineage-clear-link" onClick={selectAllApplicable}>
          {severityFilter === 'all' ? `All applicable (${applicableChanges.length})` : `All visible (${visibleApplicableChanges.length})`}
        </button>
        <button type="button" className="ssis-lineage-clear-link" onClick={clearSelection}>
          {severityFilter === 'all' ? 'None' : 'Clear visible'}
        </button>
      </div>
    </div>

    {hiddenSelectedCount > 0 && <div className="ssis-prop-alerts" role="status">
      <div className="ssis-prop-alert-row">
        <Icon name="warning" />
        <span>
          {hiddenSelectedCount} selected {hiddenSelectedCount === 1 ? 'change is' : 'changes are'} hidden by the active severity filter.
        </span>
        <button type="button" className="ssis-lineage-clear-link" onClick={() => { setSeverityFilter('all'); setConfirmHiddenApply(false) }}>
          Show all
        </button>
        <button type="button" className="ssis-lineage-clear-link" onClick={uncheckHiddenSelected}>
          Uncheck hidden
        </button>
      </div>
    </div>}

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
          {confirmHiddenApply
            ? `Confirm applying all ${selectedCount} selected changes (including ${hiddenSelectedCount} hidden by filter)?`
            : hiddenSelectedCount > 0
              ? `${selectedCount} selected (${hiddenSelectedCount} hidden by filter) · Applies in memory as 1 atomic Undo step`
              : `${selectedCount} of ${applicableChanges.length} applicable changes selected · Applies in memory as 1 atomic Undo step (no disk write until Save)`}
        </span>
      </div>
      <div className="ssis-prop-footer-actions">
        {/* These open under the pointer: the second click of a double-click on Apply Selected must not answer the question. */}
        {confirmHiddenApply ? <>
          {visibleSelectedCount > 0 && <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={applying}
            onClick={event => { if (event.detail < 2) handleApplyVisibleOnly() }}
          >
            <span>Apply Visible Only ({visibleSelectedCount})</span>
          </button>}
          <button
            type="button"
            className="ui-button primary"
            disabled={applying}
            onClick={event => { if (event.detail < 2) handleApplyClick() }}
          >
            <Icon name={applying ? 'loading' : 'check'} spin={applying} />
            <span>{applying ? 'Applying…' : `Confirm Apply All (${selectedCount})`}</span>
          </button>
          <button
            ref={backRef}
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={applying}
            onClick={() => { wentBack.current = true; setConfirmHiddenApply(false) }}
          >
            Back
          </button>
        </> : <>
          <button
            ref={applyRef}
            type="button"
            className="ui-button primary"
            disabled={applying || selectedCount === 0}
            onClick={handleApplyClick}
          >
            <Icon name={applying ? 'loading' : 'check'} spin={applying} />
            <span>{applying ? 'Applying…' : hiddenSelectedCount > 0 ? `Apply Selected (${selectedCount}, ${hiddenSelectedCount} hidden)` : `Apply Selected (${selectedCount})`}</span>
          </button>
          <button
            type="button"
            className="ui-button"
            data-control-variant="secondary"
            disabled={applying}
            onClick={onClose}
          >
            Cancel
          </button>
        </>}
      </div>
    </footer>
  </ResizableDock>
}
