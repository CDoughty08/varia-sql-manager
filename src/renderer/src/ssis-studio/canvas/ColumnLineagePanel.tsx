// Interactive Column Lineage & Diagnostics Inspector Panel for SSIS Studio Data Flow (PR 3B).
// Zero inline <svg> and zero Unicode symbol/arrow glyphs (renders all icons via <Icon /> per tests/icons.test.ts).
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import type {
  SsisColumnTraceDto,
  SsisDataFlowComponentDto,
  SsisDataFlowDiagnosticDto,
  SsisLineageHopDto,
  SsisSchemaPropagationPlanDto
} from '../../../../shared/ssis-studio/dataflow'
import Icon from '../../Icon'
import SearchField from '../../kit/SearchField'
import TabLabel from '../../kit/TabLabel'
import { formatCount, plural } from '../../results/status'
import PaneKeyboard from '../properties/PaneKeyboard'
import { componentCount } from './lineage-count'

export interface ColumnLineagePanelProps {
  readonly taskKey?: string
  /** The Data Flow has not arrived, or could not be read: nothing below says that it has no columns or no problems. */
  readonly unread?: 'loading' | 'failed'
  readonly components: readonly SsisDataFlowComponentDto[]
  readonly tracesByLineageId: Readonly<Record<string, SsisColumnTraceDto>>
  readonly diagnostics: readonly SsisDataFlowDiagnosticDto[]
  readonly activeLineageId: string | null
  readonly selectedComponentId: string | null
  readonly onSelectLineage: (lineageId: string | null) => void
  readonly onFocusComponent: (componentId: string) => void
  readonly propagationPlan?: SsisSchemaPropagationPlanDto | null
  readonly onOpenPropagationDrawer?: () => void
  readonly onDismissPropagationBanner?: () => void
  readonly width?: number
}

function hopBadgeLabel(hopKind: SsisLineageHopDto['hopKind']): string {
  switch (hopKind) {
    case 'origin': return 'Origin'
    case 'transform': return 'Transform'
    case 'rename': return 'Renamed'
    case 'typeChange': return 'Type Cast'
    case 'errorBranch': return 'Error Branch'
    case 'destination': return 'Destination'
    default: return 'Pass-through'
  }
}

function hopToneClass(hopKind: SsisLineageHopDto['hopKind']): string {
  switch (hopKind) {
    case 'origin': return 'info'
    case 'transform': return 'accent'
    case 'rename': return 'warn'
    case 'typeChange': return 'warn'
    case 'errorBranch': return 'err'
    case 'destination': return 'ok'
    default: return 'neutral'
  }
}

/** In a list's place until the Data Flow is read; the canvas beside it says why one could not be. */
function UnreadLine({ unread, what }: { readonly unread: 'loading' | 'failed'; readonly what: string }) {
  return <div className="ssis-lineage-empty" role="status">
    {unread === 'loading' ? <><Icon name="loading" spin /><span>{`Loading ${what}…`}</span></> : <span>{`This Data Flow could not be loaded, so its ${what} are not known.`}</span>}
  </div>
}

function ColumnDetails({ type, trace, children }: { readonly type: string; readonly trace?: SsisColumnTraceDto; readonly children?: ReactNode }) {
  return <span className="ssis-lineage-item-meta">
    <span className="ssis-lineage-col-type" title={type}>{type}</span>
    {children}
    {trace
      ? <span className="ssis-lineage-component-count">{componentCount(trace)}</span>
      : <span className="ssis-pill neutral">Untraced</span>}
  </span>
}

const ColumnLineagePanel = memo(function ColumnLineagePanel({
  taskKey,
  unread,
  components,
  tracesByLineageId,
  diagnostics,
  activeLineageId,
  selectedComponentId,
  onSelectLineage,
  onFocusComponent,
  propagationPlan,
  onOpenPropagationDrawer,
  onDismissPropagationBanner,
  width
}: ColumnLineagePanelProps) {
  const [filter, setFilter] = useState('')
  const [panelTab, setPanelTab] = useState<'lineage' | 'diagnostics'>('lineage')

  // M-14: Reset stale column search filter when switching Data Flow tasks.
  useEffect(() => {
    setFilter('')
  }, [taskKey])

  const activeTrace = activeLineageId ? tracesByLineageId[activeLineageId] ?? null : null

  const totalTraceCount = useMemo(() => Object.keys(tracesByLineageId).length, [tracesByLineageId])

  const allTraces = useMemo(() => {
    const q = filter.trim().toLowerCase()
    const list = Object.values(tracesByLineageId)
    const filtered = q
      ? list.filter(tr =>
          tr.columnName.toLowerCase().includes(q)
          || tr.originComponentName.toLowerCase().includes(q)
          || tr.formattedType.toLowerCase().includes(q)
          || tr.lineageId.toLowerCase().includes(q)
          || tr.hops.some(h =>
            h.columnName.toLowerCase().includes(q)
            || (h.previousColumnName?.toLowerCase().includes(q) ?? false)
            || h.componentName.toLowerCase().includes(q)
            || h.dataType.toLowerCase().includes(q)
          )
        )
      : list
    // Sort: active first, then broken diagnostics, then most highlighted components, then alphabetical
    return [...filtered].sort((a, b) => {
      if (a.lineageId === activeLineageId) return -1
      if (b.lineageId === activeLineageId) return 1
      const aErr = a.diagnostics.some(d => d.severity === 'error') ? 1 : 0
      const bErr = b.diagnostics.some(d => d.severity === 'error') ? 1 : 0
      if (aErr !== bErr) return bErr - aErr
      if (a.highlightedComponentIds.length !== b.highlightedComponentIds.length) {
        return b.highlightedComponentIds.length - a.highlightedComponentIds.length
      }
      return a.columnName.localeCompare(b.columnName)
    })
  }, [tracesByLineageId, filter, activeLineageId])

  const selectedComp = useMemo(
    () => (selectedComponentId ? components.find(c => c.id === selectedComponentId) ?? null : null),
    [components, selectedComponentId]
  )

  const filteredSelectedColumns = useMemo(() => {
    if (!selectedComp) return []
    const q = filter.trim().toLowerCase()
    if (!q) return selectedComp.columns
    return selectedComp.columns.filter(col =>
      col.name.toLowerCase().includes(q)
      || (col.formattedType ?? '').toLowerCase().includes(q)
      || (col.lineageId ?? '').toLowerCase().includes(q)
      || (col.originalName?.toLowerCase().includes(q) ?? false)
    )
  }, [selectedComp, filter])

  const errorCount = diagnostics.filter(d => d.severity === 'error').length
  const warnCount = diagnostics.filter(d => d.severity === 'warning').length

  return <aside
    className="ssis-lineage-panel"
    aria-label="Column Lineage Inspector"
    style={width !== undefined ? { width: `${width}px` } : undefined}
  >
    <PaneKeyboard pane="columnLineage" />
    {/* No icons and short names: both tabs, with their counts, fit the dock at its narrowest, so choosing one never scrolls them. */}
    <div className="ssis-lineage-header">
      <div className="ssis-lineage-tabs" role="tablist" aria-label="Data Flow inspector tabs">
        <button
          type="button"
          role="tab"
          aria-selected={panelTab === 'lineage'}
          className="page-tab"
          onClick={() => setPanelTab('lineage')}
        >
          <TabLabel text="Lineage" />
          {/* An unread Data Flow has no count, but its room is kept, so Diagnostics stays put when the count comes. */}
          <span className="ssis-sub-tab-count" data-room={unread ? 'empty' : ''} aria-hidden={unread ? true : undefined}>{unread ? '' : Object.keys(tracesByLineageId).length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={panelTab === 'diagnostics'}
          className="page-tab"
          onClick={() => setPanelTab('diagnostics')}
        >
          <TabLabel text="Diagnostics" />
          {diagnostics.length > 0 && <span className={`ssis-sub-tab-count${errorCount > 0 ? ' is-err' : ''}`}
            title={`${errorCount} ${errorCount === 1 ? 'error' : 'errors'}, ${warnCount} ${warnCount === 1 ? 'warning' : 'warnings'}`}>
            {diagnostics.length}
          </span>}
        </button>
      </div>
    </div>

    {propagationPlan && propagationPlan.totalCount > 0 && <div
      className={`ssis-prop-banner${propagationPlan.breakingCount > 0 ? ' is-breaking' : propagationPlan.warningCount > 0 ? ' is-warn' : ''}`}
      role="status"
      aria-live="polite"
    >
      <div className="ssis-prop-banner-top">
        <span className="ssis-prop-banner-title">
          <Icon name={propagationPlan.breakingCount > 0 ? 'error' : propagationPlan.warningCount > 0 ? 'warning' : 'sync'} />
          <span>
            {propagationPlan.totalCount} downstream schema {propagationPlan.totalCount === 1 ? 'change' : 'changes'} detected
          </span>
        </span>
        {onDismissPropagationBanner && <button
          type="button"
          className="ui-button icon-button"
          title="Dismiss schema propagation notice"
          aria-label="Dismiss schema propagation notice"
          onClick={onDismissPropagationBanner}
        >
          <Icon name="close" />
        </button>}
      </div>
      <div className="ssis-prop-banner-meta">
        <span className="ssis-pill ok">{propagationPlan.safeCount} safe</span>
        {propagationPlan.warningCount > 0 && <span className="ssis-pill warn">{propagationPlan.warningCount} {propagationPlan.warningCount === 1 ? 'warning' : 'warnings'}</span>}
        {propagationPlan.breakingCount > 0 && <span className="ssis-pill err">{propagationPlan.breakingCount} breaking</span>}
      </div>
      {onOpenPropagationDrawer && <button
        type="button"
        className="ui-button primary ssis-prop-banner-cta"
        onClick={onOpenPropagationDrawer}
      >
        <Icon name="sync" />
        <span>Review &amp; Propagate</span>
      </button>}
    </div>}

    {panelTab === 'lineage' ? <div className="ssis-lineage-body">
      {/* M-14: Keep column search visible at the top of the Lineage tab so wide selected components never push it off-screen */}
      <div className="ssis-toolbox-search-row">
        <SearchField label="Search pipeline columns" placeholder="Search columns or origin…" value={filter} onChange={setFilter} />
      </div>

      {/* Active Trace Summary & Ordered Hop-by-Hop Chain */}
      {activeTrace && <section className="ssis-lineage-trace-card" aria-label="Active Column Lineage trace">
        <div className="ssis-lineage-trace-top">
          <div className="ssis-lineage-trace-title">
            <Icon name="type-hierarchy" />
            <code>{activeTrace.columnName}</code>
            <span className="ssis-pill info">{activeTrace.formattedType}</span>
          </div>
          <button
            type="button"
            className="ui-button icon-button"
            title="Clear Lineage Trace"
            aria-label="Clear Lineage Trace"
            onClick={() => onSelectLineage(null)}
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="ssis-lineage-trace-meta">
          <span>Origin: <strong>{activeTrace.originComponentName}</strong></span>
          <span>{componentCount(activeTrace)}</span>
          <span>{formatCount(activeTrace.highlightedPathIds.length)} {plural(activeTrace.highlightedPathIds.length, 'path')}</span>
          {activeTrace.errorBranchPathIds.length > 0 && <span className="ssis-pill err">
            {formatCount(activeTrace.errorBranchPathIds.length)} {activeTrace.errorBranchPathIds.length === 1 ? 'error branch' : 'error branches'}
          </span>}
        </div>

        {activeTrace.diagnostics.length > 0 && <div className="ssis-lineage-trace-diags" role="alert">
          {activeTrace.diagnostics.map((d, idx) => <div key={`${d.code}-${idx}`} className={`ssis-lineage-diag-row sev-${d.severity}`}>
            <Icon name={d.severity === 'error' ? 'error' : 'warning'} />
            <span>{d.message}</span>
          </div>)}
        </div>}

        <div className="ssis-lineage-hops" role="list" aria-label="Column lineage hops">
          {activeTrace.hops.map((hop, index) => <div key={`${hop.componentId}-${hop.lineageId}-${index}`} className="ssis-lineage-hop-wrap" role="listitem">
            {index > 0 && <div className={`ssis-lineage-hop-connector${hop.isErrorBranch ? ' is-err' : ''}`} aria-hidden="true">
              <Icon name="arrow-down" />
            </div>}
            <button
              type="button"
              className={`ssis-lineage-hop role-${hop.componentRole.toLowerCase()}${hop.direction === 'selected' ? ' is-selected' : ''}${hop.isErrorBranch ? ' is-error-branch' : ''}`}
              onClick={() => onFocusComponent(hop.componentId)}
              title={`Focus ${hop.componentName} on canvas`}
            >
              <div className="ssis-lineage-hop-head">
                <span className="ssis-lineage-hop-comp">{hop.componentName}</span>
                <span className={`ssis-pill ${hopToneClass(hop.hopKind)}`}>{hopBadgeLabel(hop.hopKind)}</span>
              </div>
              <div className="ssis-lineage-hop-col">
                {hop.previousColumnName ? <>
                  <code className="ssis-hop-prev">{hop.previousColumnName}</code>
                  <Icon name="arrow-right" />
                  <code>{hop.columnName}</code>
                </> : <code>{hop.columnName}</code>}
                <span className="ssis-hop-type">
                  {hop.previousDataType ? <>
                    <span className="ssis-hop-prev">{hop.previousDataType}</span>
                    <Icon name="arrow-right" />
                    <span>{hop.dataType}</span>
                  </> : hop.dataType}
                </span>
              </div>
              {hop.expression && <div className="ssis-lineage-hop-expr">
                <Icon name="ssis-expression" />
                <code>{hop.expression}</code>
              </div>}
              {hop.externalColumnName && <div className="ssis-lineage-hop-note">
                <Icon name="table" />
                <span>External column: <code>{hop.externalColumnName}</code></span>
              </div>}
              {hop.note && <div className="ssis-lineage-hop-note">
                <Icon name="info" />
                <span>{hop.note}</span>
              </div>}
            </button>
          </div>)}
        </div>
      </section>}

      {/* Selected Component Quick Column List (filtered by active search, L-04 defined count pill) */}
      {selectedComp && <section className="ssis-lineage-section" aria-label={`Columns in ${selectedComp.name}`}>
        <div className="ssis-lineage-sec-head">
          <span>Selected: {selectedComp.name}</span>
          <span className="ssis-toolbox-count">
            {filter.trim() ? `${filteredSelectedColumns.length}/${selectedComp.columns.length}` : selectedComp.columns.length}
          </span>
        </div>
        {selectedComp.columns.length === 0 ? <div className="ssis-lineage-empty">No columns declared on this component.</div>
          : filteredSelectedColumns.length === 0 ? <div className="ssis-lineage-empty">No matching columns on {selectedComp.name}.</div>
            : <div className="ssis-lineage-list">
              {filteredSelectedColumns.map(col => {
                const isActive = activeLineageId === col.lineageId
                const trace = tracesByLineageId[col.lineageId]
                return <button
                  key={`${selectedComp.id}:${col.lineageId}`}
                  type="button"
                  disabled={!trace}
                  title={trace ? `Trace lineage for ${col.name}` : `No lineage trace available for ${col.name}`}
                  className={`ssis-lineage-item${isActive ? ' is-active' : ''}${col.hasBrokenLineage ? ' is-broken' : ''}`}
                  onClick={() => { if (trace) onSelectLineage(isActive ? null : col.lineageId) }}
                >
                  <span className="ssis-lineage-item-main">
                    <code className="ssis-lineage-col-name">{col.name}</code>
                  </span>
                  <ColumnDetails type={col.formattedType} trace={trace}>
                    {col.hasBrokenLineage && <span className="ssis-pill err">Broken</span>}
                    {col.isErrorColumn && <span className="ssis-pill err">Error</span>}
                    {col.isRenamed && <span className="ssis-pill warn">Alias</span>}
                  </ColumnDetails>
                </button>
              })}
            </div>}
      </section>}

      {/* All Pipeline Columns Explorer */}
      <section className="ssis-lineage-section" aria-label="All pipeline columns">
        <div className="ssis-lineage-sec-head">
          <span>Pipeline Columns</span>
          {activeLineageId && <button
            type="button"
            className="ssis-lineage-clear-link"
            onClick={() => onSelectLineage(null)}
          >
            Clear
          </button>}
        </div>
        <div className="ssis-lineage-list">
          {unread ? <UnreadLine unread={unread} what="columns" /> : allTraces.length === 0 ? (totalTraceCount > 0 && filter.trim() ? <div className="ssis-lineage-empty">
            <span>No columns match &ldquo;{filter.trim()}&rdquo;.</span>
            <button type="button" className="ssis-lineage-clear-link" onClick={() => setFilter('')}>
              Clear search
            </button>
          </div> : <div className="ssis-lineage-empty">
            No columns in this Data Flow yet. Add a Source or run Metadata Refresh in a Trusted Workspace.
          </div>) : allTraces.map(trace => {
            const isActive = activeLineageId === trace.lineageId
            const hasErr = trace.diagnostics.some(d => d.severity === 'error')
            return <button
              key={trace.lineageId}
              type="button"
              className={`ssis-lineage-item${isActive ? ' is-active' : ''}${hasErr ? ' is-broken' : ''}`}
              onClick={() => onSelectLineage(isActive ? null : trace.lineageId)}
            >
              <span className="ssis-lineage-item-main">
                <code className="ssis-lineage-col-name" title={trace.columnName}>{trace.columnName}</code>
                <span className="ssis-lineage-item-origin" title={trace.originComponentName}>{trace.originComponentName}</span>
              </span>
              <ColumnDetails type={trace.formattedType} trace={trace}>
                {hasErr && <Icon name="error" />}
                {trace.errorBranchPathIds.length > 0 && <span className="ssis-pill err">Err</span>}
              </ColumnDetails>
            </button>
          })}
        </div>
      </section>
    </div> : unread ? <div className="ssis-lineage-body" aria-label="Data Flow diagnostics">
      <UnreadLine unread={unread} what="diagnostics" />
    </div> : <div className="ssis-lineage-body" aria-label="Data Flow diagnostics">
      <div className="ssis-lineage-diag-summary">
        <span className={`ssis-pill ${errorCount > 0 ? 'err' : 'ok'}`}>
          <Icon name={errorCount > 0 ? 'error' : 'pass'} />
          <span>{errorCount} {errorCount === 1 ? 'error' : 'errors'}</span>
        </span>
        <span className={`ssis-pill ${warnCount > 0 ? 'warn' : 'neutral'}`}>
          <Icon name="warning" />
          <span>{warnCount} {warnCount === 1 ? 'warning' : 'warnings'}</span>
        </span>
      </div>
      {diagnostics.length === 0 ? <div className="ssis-lineage-empty">
        <Icon name="pass" />
        <span>All lineage IDs, paths, and column mappings resolved cleanly with zero diagnostics.</span>
      </div> : <div className="ssis-lineage-diag-list" role="list">
        {diagnostics.map((diag, idx) => <button
          key={`${diag.code}-${idx}`}
          type="button"
          className={`ssis-lineage-diag-card sev-${diag.severity}`}
          onClick={() => {
            if (diag.lineageId && tracesByLineageId[diag.lineageId]) {
              onSelectLineage(diag.lineageId)
              setPanelTab('lineage')
            }
            if (diag.componentId) onFocusComponent(diag.componentId)
          }}
        >
          <div className="ssis-lineage-diag-top">
            <Icon name={diag.severity === 'error' ? 'error' : diag.severity === 'warning' ? 'warning' : 'info'} />
            <strong className="ssis-lineage-diag-code">{diag.code}</strong>
          </div>
          <div className="ssis-lineage-diag-msg">{diag.message}</div>
        </button>)}
      </div>}
    </div>}
  </aside>
})

export default ColumnLineagePanel
