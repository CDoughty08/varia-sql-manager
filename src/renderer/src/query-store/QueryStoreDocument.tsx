import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  queryStoreLimits,
  queryStoreMetricSpecs,
  queryStoreRegressedHistoryMinutes,
  queryStoreStateLabel,
  queryStoreStatisticLabels,
  queryStoreViewSpecs,
  queryStoreViews,
  queryStoreWindowSpecs,
  type QueryStoreAction,
  type QueryStoreMetric,
  type QueryStoreRegressedWindow,
  type QueryStoreStatistic,
  type QueryStoreView,
  type QueryStoreWindow
} from '../../../shared/query-store/catalog'
import type { LocalTableData } from '../../../shared/results/local-table'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import { DocumentHeader } from '../kit/DocumentFrame'
import ScrollStrip from '../kit/ScrollStrip'
import EmptyState from '../kit/EmptyState'
import InlineError from '../kit/InlineError'
import { SplitSash } from '../kit/ResizableSplit'
import ScriptDrawer from '../kit/ScriptDrawer'
import StateChipPopover, { type StateChipTone } from '../kit/StateChipPopover'
import StatusPill from '../kit/StatusPill'
import { useHeldFocus } from '../kit/held-focus'
import SearchField from '../kit/SearchField'
import { chartLimits } from '../live/ChartView'
import PlanStage, { type StagedPlan } from './PlanStage'
import QueryStoreChart from './QueryStoreChart'
import { useSectionSizes } from './section-sizes'
import { focusQueryStorePage, formatQueryStoreMetricValue, formatQueryStoreNumericCell, queryStoreFocus, queryStoreSource, type QueryStoreDocumentState } from './QueryStoreService'

function stateTone(actualState: number | undefined): StateChipTone {
  if (actualState === 2) return 'success'
  if (actualState === 1) return 'warning'
  if (actualState === 3) return 'error'
  return 'info'
}

function metricUnitHeaderSuffix(metric: QueryStoreMetric): string {
  const unit = queryStoreMetricSpecs[metric].unit
  if (unit === 'ms') return ' (ms)'
  if (unit === 'kb') return ' (KB)'
  if (unit === 'pages') return ' (pages)'
  return ''
}

export function buildRankedTable(doc: QueryStoreDocumentState): LocalTableData {
  const metricLabel = `${queryStoreStatisticLabels[doc.statistic]} ${queryStoreMetricSpecs[doc.metric].label}`
  const deltaLabel = `Delta${metricUnitHeaderSuffix(doc.metric)}`
  const isRegressed = doc.view === 'regressed'
  const columns: LocalTableData['columns'] = [
    { name: 'Query ID', kind: 'number' },
    { name: 'Object' },
    { name: 'SQL Preview' },
    { name: 'Executions', kind: 'number' },
    { name: metricLabel, kind: 'number' },
    ...isRegressed ? [{ name: deltaLabel, kind: 'number' as const }] : [],
    { name: 'Plans', kind: 'number' },
    { name: 'Plan State' }
  ]
  const rows = doc.rows.map(row => [
    String(row.queryId),
    row.objectName ?? '(ad-hoc)',
    row.sqlPreview,
    row.executions.toLocaleString('en-US'),
    formatQueryStoreNumericCell(doc.metric, row.metricValue),
    ...isRegressed ? [row.regressionDelta !== undefined ? `${row.regressionDelta >= 0 ? '+' : ''}${formatQueryStoreNumericCell(doc.metric, row.regressionDelta)}` : '—'] : [],
    String(row.planCount),
    row.hasForceFailure ? 'Force Failed' : row.hasForcedPlan ? 'Forced' : 'Auto'
  ])
  return { columns, rows }
}

function buildOverviewOptionsTable(doc: QueryStoreDocumentState): LocalTableData {
  const opt = doc.options
  if (!opt) return { columns: [{ name: 'Option' }, { name: 'Value' }], rows: [] }
  const rows: (string | null)[][] = [
    ['Operation Mode (Actual)', opt.actualStateDesc],
    ['Operation Mode (Desired)', opt.desiredStateDesc],
    ['Storage Used', `${opt.currentStorageSizeMb.toLocaleString()} MB / ${opt.maxStorageSizeMb.toLocaleString()} MB`],
    ['Query Capture Mode', opt.queryCaptureModeDesc],
    ['Size-Based Cleanup Mode', opt.sizeBasedCleanupModeDesc],
    ['Data Flush Interval', `${opt.flushIntervalSeconds.toLocaleString()} s`],
    ['Statistics Collection Interval', `${opt.intervalLengthMinutes.toLocaleString()} min`],
    ['Stale Query Threshold', `${opt.staleQueryThresholdDays.toLocaleString()} days`],
    ['Max Plans Per Query', opt.maxPlansPerQuery.toLocaleString()],
    ...opt.waitStatsCaptureModeDesc ? [['Wait Stats Capture Mode', opt.waitStatsCaptureModeDesc]] : []
  ]
  return { columns: [{ name: 'Option' }, { name: 'Value' }], rows }
}

type PlanWrite = 'queryStoreForcePlan' | 'queryStoreUnforcePlan' | 'queryStoreRemovePlan'
interface PlanActionTarget {
  readonly action: PlanWrite; readonly queryId: number; readonly planId: number
  /** The pressed button, which the question belongs to. */
  readonly button: HTMLElement
}

/** Asks before a plan is removed, and before any plan change in a production database, from the button that was pressed. */
function PlanActionQuestion({ action, queryId, planId, button, production, onRun, onScript, onCancel }: PlanActionTarget & {
  /** The database's name when it is a production one. */
  readonly production?: string
  readonly onRun: () => void; readonly onScript: () => void; readonly onCancel: () => void
}) {
  const textId = useId()
  const remove = action === 'queryStoreRemovePlan', label = remove ? 'Remove Plan' : action === 'queryStoreForcePlan' ? 'Force Plan' : 'Unforce Plan'
  return <StateChipPopover open anchor={() => button} onOpenChange={open => { if (!open) onCancel() }} tone="warning" placement="below" align="end" autoFocusPopover
    popoverRole="alertdialog" popoverAriaLabel={label} popoverAriaDescribedBy={textId}>
    {dismiss => <div className="qs-confirm-popover">
      <p id={textId}>
        {remove ? `Remove plan #${planId} and its runtime statistics from Query Store?` : `${action === 'queryStoreForcePlan' ? 'Force' : 'Unforce'} plan #${planId} for query #${queryId}?`}
        {production !== undefined && ` ${production} is a production database.`}
      </p>
      {/* The safe answer has focus, so a stray Enter never changes a plan. */}
      <div className="qs-confirm-actions">
        <button type="button" className={remove ? 'ui-button danger' : 'ui-button primary'} onClick={onRun}>{label}</button>
        <button type="button" className="ui-button" data-control-variant="secondary" onClick={() => { dismiss(); onScript() }}>Script Instead</button>
        <button type="button" className="ui-button" data-control-variant="secondary" data-autofocus="" onClick={dismiss}>Cancel</button>
      </div>
    </div>}
  </StateChipPopover>
}

export default function QueryStoreDocument({ documentId }: { readonly documentId: string }) {
  const { queryStore, documents } = useWorkbench()
  const doc = useServiceSelector(queryStore, s => s.documents[documentId])
  const root = useRef<HTMLDivElement>(null)
  // Query Store being off and a refused or failed read take the list away: the View has the focus then.
  const heldFocus = useHeldFocus(root, () => queryStoreFocus(root.current))
  const sections = useSectionSizes()
  const measure = sections.root
  const attach = useCallback((element: HTMLDivElement | null) => {
    root.current = element
    const stop = measure(element)
    return () => { root.current = null; stop?.() }
  }, [measure])
  const [statusPopoverOpen, setStatusPopoverOpen] = useState(false)
  const [errorPopoverOpen, setErrorPopoverOpen] = useState(false)
  const [truncationPopoverOpen, setTruncationPopoverOpen] = useState(false)
  const planWrap = useRef<HTMLDivElement>(null)
  const lastPlanHeight = useRef<number | undefined>(undefined)
  const wasScriptOpen = useRef(false)
  const scriptOpen = Boolean(doc?.script.open)
  // Remember the plan viewer's height while the Script drawer is closed so opening Script keeps the plan's size and zoom.
  // Let it go if the container or window resizes while the drawer is open, or was resized while another tab was in front.
  useLayoutEffect(() => {
    const justOpened = scriptOpen && !wasScriptOpen.current
    wasScriptOpen.current = scriptOpen
    const release = () => queryStore.keepPlanHeight(documentId, undefined)
    if (scriptOpen) {
      const container = root.current
      if (justOpened && lastPlanHeight.current) queryStore.keepPlanHeight(documentId, { height: lastPlanHeight.current, pageWidth: container?.clientWidth ?? 0, pageHeight: container?.clientHeight ?? 0 })
      const check = () => {
        const kept = queryStore.getSnapshot().documents[documentId]?.script.keptPlan
        // A page not laid out yet has no size to compare.
        if (kept && container?.clientHeight && (container.clientHeight !== kept.pageHeight || container.clientWidth !== kept.pageWidth)) release()
      }
      check()
      const observer = container && typeof ResizeObserver === 'function' ? new ResizeObserver(check) : undefined
      if (container) observer?.observe(container)
      window.addEventListener('resize', release)
      return () => {
        observer?.disconnect()
        window.removeEventListener('resize', release)
      }
    }
    release()
    const el = planWrap.current
    if (!el) return
    const record = () => { if (el.clientHeight > 0) lastPlanHeight.current = el.clientHeight }
    record()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(record) : undefined
    observer?.observe(el)
    return () => observer?.disconnect()
  }, [scriptOpen, doc?.view, doc?.selectedQueryId, documentId, queryStore])
  // Let the height go when the user resizes the list or the chart (the service does for the drawer); coming back to the tab is no resize.
  const givenSizes = [sections.list.own, sections.chart.own]
  const lastSizes = useRef(givenSizes)
  useEffect(() => {
    if (givenSizes.every((size, index) => size === lastSizes.current[index])) return
    lastSizes.current = givenSizes
    queryStore.keepPlanHeight(documentId, undefined)
  }, givenSizes)
  const selectedPlan = useMemo(() => doc?.detail?.plans.find(p => p.planId === doc.selectedPlanId), [doc?.detail, doc?.selectedPlanId])
  const [confirmAction, setConfirmAction] = useState<PlanActionTarget | undefined>()

  const canWrite = Boolean(doc && !doc.disconnected && !doc.awaitingPlanRefresh && doc.capabilities?.canWrite)

  // Reset pending confirmation and truncation popovers whenever the active query, plan, view, connection, or write capability changes.
  useEffect(() => {
    setConfirmAction(undefined)
    setTruncationPopoverOpen(false)
  }, [doc?.selectedQueryId, doc?.selectedPlanId, selectedPlan?.isForcedPlan, doc?.view, doc?.disconnected, canWrite])

  const primaryError = doc ? (doc.overviewError ?? doc.rankedError) : undefined
  // Open zero-shift refresh error popover whenever an error arrives while stale rows are displayed (M2).
  useEffect(() => {
    setErrorPopoverOpen(Boolean(primaryError && doc?.rows.length))
  }, [primaryError, doc?.rows.length])

  const rankedTable = useMemo(() => doc ? buildRankedTable(doc) : { columns: [], rows: [] }, [doc?.rows, doc?.metric, doc?.statistic, doc?.view])
  const rankedRowKeys = useMemo(() => doc?.rows.map(r => String(r.queryId)) ?? [], [doc?.rows])
  const overviewTable = useMemo(() => doc ? buildOverviewOptionsTable(doc) : { columns: [], rows: [] }, [doc?.options])

  const availableMetrics = useMemo(() => doc ? queryStore.availableMetrics(documentId) : [], [doc?.capabilities, doc?.serverMajor, doc?.engineEdition, documentId, queryStore])
  const availableWindows = useMemo(() => doc ? queryStore.availableWindows(documentId) : [], [doc?.view, documentId, queryStore])
  const availableStatistics = useMemo(() => doc ? queryStore.availableStatistics(documentId) : [], [doc?.metric, documentId, queryStore])

  const stagedPlan = useMemo<StagedPlan | undefined>(() => {
    if (
      !doc?.planXml
      || doc.selectedQueryId === undefined
      || doc.selectedPlanId === undefined
      || doc.planXmlQueryId !== doc.selectedQueryId
      || doc.planXmlPlanId !== doc.selectedPlanId
    ) return undefined
    const xml = doc.planXml
    return {
      key: `queryStore:${documentId}:${doc.selectedQueryId}:${doc.selectedPlanId}`,
      sources: [{
        key: `qs:${documentId}:${doc.selectedQueryId}:${doc.selectedPlanId}`,
        label: `Plan #${doc.selectedPlanId}`,
        read: async () => xml
      }]
    }
  }, [doc?.planXml, doc?.planXmlQueryId, doc?.planXmlPlanId, doc?.selectedQueryId, doc?.selectedPlanId, documentId])

  // A refresh that failed, as after a reconnect, leaves the selected query without what was never read: nothing more is on its way.
  const settled = !!primaryError && !doc?.loadingOverview && !doc?.loadingRanked && !doc?.loadingDetail
  const detailUnread = settled && !doc?.detail
  const planUnread = settled && !doc?.loadingPlanXml && (!doc?.detail || doc.selectedPlanId !== undefined && doc.planXml === undefined)

  // The last query's plans and timeline stay, dimmed and out of reach, until the selected one's arrive, as its plan does (PlanStage).
  const answered = useRef<Pick<QueryStoreDocumentState, 'detail' | 'selectedQueryId' | 'selectedPlanId' | 'comparePlanId'> | undefined>(undefined)
  if (!doc || doc.disconnected || doc.view === 'overview' || doc.selectedQueryId === undefined || doc.detailError || detailUnread) answered.current = undefined
  else if (doc.detail) answered.current = doc

  if (!doc) {
    return (
      <div className="qs-root" data-query-store={documentId}>
        <EmptyState icon="graph" title="Query Store unavailable" detail="This Query Store document is no longer open." />
      </div>
    )
  }

  const modeTone = doc.disconnected ? 'info' : stateTone(doc.options?.actualState)
  const modeLabel = doc.disconnected ? 'Disconnected' : queryStoreStateLabel(doc.options?.actualState) ?? (doc.loadingOverview ? 'Loading…' : 'Unknown')
  const isProd = queryStore.isProduction(documentId)
  const needsRefresh = doc.awaitingPlanRefresh ? 'Refresh plan details before scripting or modifying this plan.' : undefined
  const writeReason = doc.disconnected ? 'Connection lost.' : needsRefresh ?? doc.capabilities?.writeBlockedReason
  const shown = answered.current ?? doc
  const noDetail = !doc.detail, previous = noDetail && !!answered.current
  const noDetailReason = !noDetail ? undefined : detailUnread ? 'This query\'s plans were not loaded. Refresh to try again.' : 'Loading this query\'s plans…'
  const shownPlan = shown.detail?.plans.find(p => p.planId === shown.selectedPlanId)
  const allPlans = shown.detail?.plans ?? []
  const hasMultiplePlans = allPlans.length >= 2
  const hasOverflowPlans = allPlans.length > chartLimits.series
  const otherPlans = allPlans.filter(p => p.planId !== shown.selectedPlanId)
  const truncationReasons: string[] = []
  if (shown.detail?.sqlTruncated) truncationReasons.push(`SQL text truncated at ${queryStoreLimits.maxSqlTextChars.toLocaleString('en-US')} characters.`)
  if (shown.detail?.plansTruncated) truncationReasons.push(`Plans list capped at the top ${queryStoreLimits.maxPlansPerQuery.toLocaleString('en-US')} plans for this query.`)
  if (shown.detail?.intervalsTruncated) truncationReasons.push(`Timeline capped to the latest ${queryStoreLimits.maxIntervals.toLocaleString('en-US')} statistics intervals.`)

  const handlePlanWrite = (action: PlanWrite, button: HTMLElement) => {
    if (doc.selectedQueryId === undefined || doc.selectedPlanId === undefined) return
    if (queryStore.isProduction(documentId) || action === 'queryStoreRemovePlan') {
      setConfirmAction({ action, queryId: doc.selectedQueryId, planId: doc.selectedPlanId, button })
      return
    }
    void queryStore.executePlanAction(documentId, action, doc.selectedQueryId, doc.selectedPlanId)
  }

  const confirmAndRun = () => {
    if (!confirmAction) return
    const target = confirmAction
    setConfirmAction(undefined)
    // The button may be gone with its plan; the queries stay.
    focusQueryStorePage(documentId)
    void queryStore.executePlanAction(documentId, target.action, target.queryId, target.planId)
  }

  const qsOff = doc.options?.actualState === 0
  // A refresh reads the overview before the queries, so the list is still on its way during both.
  const ranking = doc.loadingOverview || doc.loadingRanked

  return (
    <div ref={attach} className="qs-root document-frame" data-query-store={documentId} {...heldFocus}>
      {/* Single-row zero-shift toolbar */}
      <ScrollStrip className="qs-toolbar" label="Query Store controls" arrows="between" overlapSteps end={<>
        <StateChipPopover
          open={statusPopoverOpen}
          onOpenChange={setStatusPopoverOpen}
          tone={modeTone}
          placement="below"
          align="end"
          triggerAriaLabel={`Query Store status: ${modeLabel}`}
          triggerTitle={modeLabel}
          triggerContent={
            <StatusPill
              tone={modeTone === 'error' ? 'critical' : modeTone === 'info' ? 'neutral' : modeTone}
              icon={modeTone === 'info' ? 'info' : undefined}
              label={modeLabel}
              size="small"
            />
          }
          popoverAriaLabel="Query Store status details"
        >
          <div className="qs-status-popover">
            <strong>{queryStoreSource(doc.serverLabel, doc.database)}</strong>
            <p>Mode: {doc.disconnected ? modeLabel : doc.options?.actualStateDesc ?? modeLabel}</p>
            {!doc.disconnected && doc.options && (
              <p>Storage: {doc.options.currentStorageSizeMb.toLocaleString()} / {doc.options.maxStorageSizeMb.toLocaleString()} MB</p>
            )}
            {doc.capabilities && !doc.capabilities.supportsWaitStats && (
              <p>Wait Time statistics are unavailable on SQL Server 2016 (requires SQL Server 2017+ or Azure SQL).</p>
            )}
            {writeReason && <p>{writeReason}</p>}
          </div>
        </StateChipPopover>

        <button
          type="button"
          className="document-verb"
          onClick={() => void queryStore.refresh(documentId)}
          disabled={doc.disconnected || ranking}
          title={doc.disconnected ? 'Connection lost' : 'Refresh Query Store data'}
        >
          <Icon name="refresh" />
          <span className="document-verb-label">Refresh</span>
        </button>
      </>}>
        <div className="qs-toolbar-group" onFocus={event => {
          // Chromium may leave a partly visible select clipped when Tab moves to it.
          if (event.target.matches(':focus-visible')) event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }}>
          {/* First, so a narrow pane that scrolls the controls still opens on the server they act on. */}
          <DocumentHeader id={documentId} title="Query Store" crumbs={[{ label: doc.serverLabel }, { label: doc.database }]} />

          <label className="qs-control">
            <span className="qs-control-label">View</span>
            <select
              aria-label="Query Store View"
              value={doc.view}
              onChange={e => queryStore.setView(documentId, e.target.value as QueryStoreView)}
            >
              {queryStoreViews.map(v => (
                <option key={v} value={v}>{queryStoreViewSpecs[v].label}</option>
              ))}
            </select>
          </label>

          {doc.view !== 'overview' && (
            <>
              <label className="qs-control">
                <span className="qs-control-label">Window</span>
                <select
                  aria-label="Time Window"
                  value={doc.window}
                  onChange={e => queryStore.setWindow(documentId, e.target.value as QueryStoreWindow)}
                >
                  {availableWindows.map(w => (
                    <option key={w} value={w}>{queryStoreWindowSpecs[w].label}</option>
                  ))}
                </select>
              </label>

              <label className="qs-control">
                <span className="qs-control-label">Metric</span>
                <select
                  aria-label="Metric"
                  value={doc.metric}
                  onChange={e => queryStore.setMetric(documentId, e.target.value as QueryStoreMetric)}
                >
                  {availableMetrics.map(m => (
                    <option key={m} value={m}>{queryStoreMetricSpecs[m].label}</option>
                  ))}
                </select>
              </label>

              <label className="qs-control">
                <span className="qs-control-label">Statistic</span>
                <select
                  aria-label="Statistic"
                  value={doc.statistic}
                  onChange={e => queryStore.setStatistic(documentId, e.target.value as QueryStoreStatistic)}
                >
                  {availableStatistics.map(s => (
                    <option key={s} value={s}>{queryStoreStatisticLabels[s]}</option>
                  ))}
                </select>
              </label>
            </>
          )}
        </div>
      </ScrollStrip>

      {/* Main dashboard surface */}
      <div className="qs-body">
        {doc.disconnected ? (
          <div className="qs-empty-surface">
            <EmptyState
              icon="graph"
              title="Connection lost"
              detail={`Query Store for ${doc.database} is disconnected. Reconnect to ${doc.serverLabel} to inspect Query Store data or manage forced plans.`}
            />
          </div>
        ) : qsOff && !doc.overviewError && doc.view !== 'overview' ? (
          <div className="qs-empty-surface">
            <EmptyState
              icon="graph"
              title="Query Store is Off"
              detail={`Query Store is currently disabled for ${doc.database}. Enable Query Store in Database Properties or via ALTER DATABASE [${doc.database.replaceAll(']', ']]')}] SET QUERY_STORE = ON to capture runtime statistics and execution plans.`}
              actions={[{ label: 'View Overview', primary: true, run: () => queryStore.setView(documentId, 'overview') }]}
            />
          </div>
        ) : primaryError && !doc.rows.length && doc.view !== 'overview' ? (
          <div className="qs-empty-surface">
            <InlineError
              message={primaryError.message}
              code={primaryError.code}
              actions={primaryError.retryable ? [{ label: 'Retry', run: () => { void queryStore.refresh(documentId) } }] : []}
            />
          </div>
        ) : doc.view === 'overview' ? (
          <section className="qs-overview" aria-label="Query Store Overview">
            {doc.overviewError ? (
              <div className="qs-empty-surface">
                <InlineError message={doc.overviewError.message} code={doc.overviewError.code} actions={doc.overviewError.retryable ? [{ label: 'Retry', run: () => { void queryStore.refresh(documentId) } }] : []} />
              </div>
            ) : (
              <>
                <div className="qs-kpi-strip">
                  <div className="qs-kpi-card">
                    <span className="qs-kpi-label">Operation Mode</span>
                    <strong className="qs-kpi-value">{modeLabel}</strong>
                    <span className="qs-kpi-sub">Desired: {doc.options?.desiredStateDesc ?? '—'}</span>
                  </div>
                  <div className="qs-kpi-card">
                    <span className="qs-kpi-label">Storage Used</span>
                    <strong className="qs-kpi-value">
                      {doc.options ? `${doc.options.currentStorageSizeMb.toLocaleString()} MB` : '—'}
                    </strong>
                    <span className="qs-kpi-sub">
                      {doc.options ? `of ${doc.options.maxStorageSizeMb.toLocaleString()} MB max` : '—'}
                    </span>
                  </div>
                  <div className="qs-kpi-card">
                    <span className="qs-kpi-label">Tracked Queries</span>
                    <strong className="qs-kpi-value">{doc.summary ? doc.summary.totalQueries.toLocaleString() : '—'}</strong>
                    <span className="qs-kpi-sub">{doc.summary ? `${doc.summary.totalPlans.toLocaleString()} plans stored` : '—'}</span>
                  </div>
                  <div className="qs-kpi-card">
                    <span className="qs-kpi-label">Forced Plans</span>
                    <strong className="qs-kpi-value">{doc.summary ? doc.summary.forcedPlans.toLocaleString() : '—'}</strong>
                    <span className="qs-kpi-sub">
                      {doc.summary && doc.summary.failedForcedPlans > 0
                        ? `${doc.summary.failedForcedPlans.toLocaleString()} with force failures`
                        : doc.summary ? 'No force failures' : '—'}
                    </span>
                  </div>
                </div>

                <div className="qs-overview-tools">
                  <div className="qs-overview-jumps" role="group" aria-label="Open Query Store view">
                    {(['regressed', 'topResource', 'tracked', 'forcedPlans'] as const).map(v => (
                      <button key={v} type="button" className="qs-btn" disabled={qsOff || doc.disconnected} onClick={() => queryStore.setView(documentId, v)}>
                        {queryStoreViewSpecs[v].label}
                      </button>
                    ))}
                  </div>
                  {ranking && <span className="qs-pane-meta">Loading…</span>}
                </div>

                <div className="qs-overview-grid">
                  <LocalGrid
                    table={overviewTable}
                    label="Query Store configuration"
                    preset="page"
                    sortable={false}
                    empty={doc.loadingOverview ? 'Loading Query Store options…' : 'No Query Store options available.'}
                    suggestedName={`QueryStore_Options_${doc.database}`}
                  />
                </div>
              </>
            )}
          </section>
        ) : (
          <div className="qs-split">
            {/* Ranked queries pane using virtual GridView (LocalGrid) */}
            <section className="qs-ranked-pane" aria-label="Ranked queries" style={{ height: sections.list.size }}>
              <div className="qs-pane-head">
                <div className="qs-pane-head-left">
                  <span className="qs-pane-title">{queryStoreViewSpecs[doc.view].label}</span>
                  {doc.view === 'tracked' && (
                    <form
                      className="qs-search-form"
                      onSubmit={e => { e.preventDefault(); queryStore.submitTrackedSearch(documentId) }}
                    >
                      <SearchField
                        className="qs-search-field"
                        label="Query ID or SQL Text"
                        placeholder="Query ID or SQL Text"
                        maxLength={queryStoreLimits.maxSearchChars}
                        value={doc.searchText}
                        onChange={text => queryStore.setSearchText(documentId, text)}
                      />
                      <button type="submit" className="qs-btn">Find</button>
                    </form>
                  )}
                </div>
                <div className="qs-plan-bar-actions">
                  {primaryError && doc.rows.length > 0 && (
                    <StateChipPopover
                      open={errorPopoverOpen}
                      onOpenChange={setErrorPopoverOpen}
                      tone="error"
                      placement="below"
                      align="end"
                      triggerAriaLabel={`Query Store refresh error: ${primaryError.message}`}
                      triggerContent={<StatusPill tone="critical" label="Refresh failed" size="small" />}
                      popoverAriaLabel="Query Store refresh error details"
                    >
                      <InlineError
                        message={primaryError.message}
                        code={primaryError.code}
                        actions={primaryError.retryable ? [{ label: 'Retry', run: () => { setErrorPopoverOpen(false); void queryStore.refresh(documentId) } }] : []}
                      />
                    </StateChipPopover>
                  )}
                  <span className="qs-pane-meta">
                    {ranking ? 'Loading…' : `${doc.rows.length.toLocaleString()} ${doc.rows.length === 1 ? 'query' : 'queries'}${doc.rowsTruncated ? ' (top 200 cap)' : ''}`}
                  </span>
                </div>
              </div>
              <div className="qs-grid-wrap">
                <LocalGrid
                  table={rankedTable}
                  label="Query Store ranked queries"
                  preset="page"
                  fill
                  sortable
                  filterable
                  state={queryStore.gridState(documentId)}
                  rowKeys={rankedRowKeys}
                  empty={ranking
                    ? 'Loading Query Store queries…'
                    : doc.view === 'regressed'
                      && doc.options?.staleQueryThresholdDays
                      && doc.window in queryStoreRegressedHistoryMinutes
                      && (queryStoreWindowSpecs[doc.window].minutes + queryStoreRegressedHistoryMinutes[doc.window as QueryStoreRegressedWindow]) > doc.options.staleQueryThresholdDays * 1440
                      ? `No matching queries in the selected time window. Query Store retention (STALE_QUERY_THRESHOLD_DAYS) is ${doc.options.staleQueryThresholdDays.toLocaleString('en-US')} days, so older baseline history may have been purged.`
                      : 'No matching queries in the selected time window.'}
                  suggestedName={`QueryStore_${doc.view}_${doc.database}`}
                  onActiveRow={(index: number | undefined) => {
                    if (index !== undefined && doc.rows[index]) {
                      queryStore.selectQuery(documentId, doc.rows[index].queryId)
                    }
                  }}
                />
              </div>
            </section>

            <SplitSash side="top" label="Resize Ranked queries" {...sections.list.sash} />

            {/* Detail pane: Plan Timeline ChartView + Plan Actions + Embedded PlanViewer */}
            <section className="qs-detail-pane" aria-label="Selected query plans and execution plan">
              {doc.selectedQueryId === undefined ? (
                <div className="qs-empty-surface">
                  {ranking ? <EmptyState icon="loading" title="Loading queries…" />
                    : <EmptyState icon="execution-plan" title="No query selected" detail="Choose a query from the ranked list to inspect its execution plans, timeline, and force plan controls." />}
                </div>
              ) : doc.detailError ? (
                <div className="qs-empty-surface">
                  <InlineError message={doc.detailError.message} code={doc.detailError.code} actions={doc.detailError.retryable ? [{ label: 'Retry', run: () => { void queryStore.loadDetail(documentId, doc.selectedQueryId!) } }] : []} />
                </div>
              ) : (
                <>
                  <section className="qs-chart-section" aria-label="Plan timeline" style={{ height: sections.chart.size }}>
                    <QueryStoreChart
                      plans={shown.detail?.plans ?? []}
                      intervals={shown.detail?.intervals ?? []}
                      asOf={shown.detail?.asOf}
                      showDates={queryStoreWindowSpecs[doc.window].minutes > 1440}
                      loading={noDetail && !detailUnread}
                      unread={detailUnread}
                      metric={doc.metric}
                      selectedPlanId={shown.selectedPlanId}
                      onSelectPlan={planId => queryStore.selectPlan(documentId, planId)}
                    />
                  </section>
                  <SplitSash side="top" label="Resize Plan timeline" {...sections.chart.sash} />

                  {/* Plan action bar */}
                  <ScrollStrip className="qs-plan-bar" label="Plan actions">
                    <div className="qs-plan-bar-left" data-previous={previous ? '' : undefined} inert={previous}>
                      <span className="qs-plan-summary">
                        <strong>Query #{shown.selectedQueryId}</strong>
                        {shown.detail?.objectName && <span className="qs-muted"> · {shown.detail.objectName}</span>}
                        {shownPlan && (
                          <span className="qs-muted">
                            {' '}· Plan #{shownPlan.planId} ({shownPlan.executions.toLocaleString()} execs, avg {formatQueryStoreMetricValue('duration', shownPlan.avgDurationMs)})
                          </span>
                        )}
                      </span>
                      {shownPlan?.isForcedPlan && <StatusPill tone="success" label="Forced" size="small" />}
                      {shownPlan && shownPlan.forceFailureCount > 0 && (
                        <StatusPill
                          tone="critical"
                          label={`Force Failed (${shownPlan.forceFailureCount})`}
                          title={shownPlan.lastForceFailureReasonDesc}
                          size="small"
                        />
                      )}
                      {truncationReasons.length > 0 && (
                        <StateChipPopover
                          open={truncationPopoverOpen}
                          onOpenChange={setTruncationPopoverOpen}
                          tone="warning"
                          placement="below"
                          align="start"
                          triggerAriaLabel={`Query Store detail truncated (${truncationReasons.length})`}
                          triggerContent={<StatusPill tone="warning" label="Truncated" size="small" />}
                          popoverAriaLabel="Query Store truncation details"
                        >
                          <div className="qs-status-popover">
                            <strong>Detail limits applied</strong>
                            {truncationReasons.map(reason => <p key={reason}>{reason}</p>)}
                          </div>
                        </StateChipPopover>
                      )}
                    </div>

                    <div className="qs-plan-bar-actions" data-previous={previous ? '' : undefined}>
                      {hasOverflowPlans && (
                        <label className="qs-compare-picker">
                          <span className="qs-control-label">Plan</span>
                          <select
                            aria-label="Selected Plan"
                            value={shown.selectedPlanId ?? ''}
                            disabled={noDetail}
                            onChange={e => { if (e.target.value) queryStore.selectPlan(documentId, Number(e.target.value)) }}
                          >
                            {allPlans.map(p => (
                              <option key={p.planId} value={p.planId}>
                                Plan #{p.planId}{p.isForcedPlan ? ' (Forced)' : ''}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}

                      {hasMultiplePlans && (
                        <label className="qs-compare-picker">
                          <span className="qs-control-label">vs</span>
                          <select
                            aria-label="Plan to Compare Against"
                            value={shown.comparePlanId ?? ''}
                            disabled={noDetail}
                            onChange={e => queryStore.setComparePlan(documentId, e.target.value ? Number(e.target.value) : undefined)}
                          >
                            {otherPlans.map(p => (
                              <option key={p.planId} value={p.planId}>
                                Plan #{p.planId}{p.isForcedPlan ? ' (Forced)' : ''}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}

                      <button
                        type="button"
                        className="qs-btn qs-btn-primary"
                        disabled={noDetail || !hasMultiplePlans || doc.selectedPlanId === undefined || doc.comparePlanId === undefined}
                        title={noDetailReason ?? (hasMultiplePlans ? 'Compare the two plans side by side' : 'Requires at least 2 plans for this query')}
                        onClick={() => void queryStore.comparePlans(documentId)}
                      >
                        <Icon name="git-compare" />
                        <span>Compare Plans…</span>
                      </button>

                      <button
                        type="button"
                        className="qs-btn"
                        disabled={!doc.detail?.sqlText}
                        onClick={() => queryStore.openSqlInQueryTab(documentId)}
                        title={noDetailReason ?? 'Open this query\'s SQL text in a new query tab'}
                      >
                        <Icon name="file-code" />
                        <span>Open SQL</span>
                      </button>

                      {shownPlan && (
                        shownPlan.isForcedPlan ? (
                          <button
                            type="button"
                            className="qs-btn"
                            disabled={noDetail || !canWrite || doc.executingAction}
                            title={noDetailReason ?? writeReason ?? `Let SQL Server choose the plan for query #${doc.selectedQueryId} again`}
                            aria-haspopup={isProd ? 'dialog' : undefined} onClick={event => handlePlanWrite('queryStoreUnforcePlan', event.currentTarget)}
                          >
                            <Icon name="unlock" />
                            <span>Unforce Plan</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="qs-btn"
                            disabled={noDetail || !canWrite || doc.executingAction}
                            title={noDetailReason ?? writeReason ?? `Make SQL Server use plan #${shownPlan.planId} for query #${doc.selectedQueryId}`}
                            aria-haspopup={isProd ? 'dialog' : undefined} onClick={event => handlePlanWrite('queryStoreForcePlan', event.currentTarget)}
                          >
                            <Icon name="pass" />
                            <span>Force Plan</span>
                          </button>
                        )
                      )}

                      {shownPlan && (
                        <button
                          type="button"
                          className="qs-btn"
                          disabled={noDetail || !canWrite || doc.executingAction}
                          title={noDetailReason ?? writeReason ?? `Remove plan #${shownPlan.planId} and its runtime statistics from Query Store`}
                          aria-haspopup="dialog" onClick={event => handlePlanWrite('queryStoreRemovePlan', event.currentTarget)}
                        >
                          <Icon name="trash" />
                          <span>Remove Plan</span>
                        </button>
                      )}

                      {shownPlan && (
                        <button
                          type="button"
                          className="qs-btn"
                          aria-pressed={doc.script.open}
                          disabled={!doc.script.open && (noDetail || doc.disconnected || doc.executingAction || doc.awaitingPlanRefresh)}
                          onClick={() => {
                            if (doc.script.open) { queryStore.toggleScriptDrawer(documentId); return }
                            const action: QueryStoreAction = shownPlan.isForcedPlan ? 'queryStoreUnforcePlan' : 'queryStoreForcePlan'
                            void queryStore.previewActionScript(documentId, action, doc.selectedQueryId!, shownPlan.planId)
                          }}
                          title={doc.script.open ? 'Hide the Script drawer' : noDetailReason ?? needsRefresh ?? 'Show the T-SQL in the Script drawer'}
                        >
                          <Icon name="code" />
                          <span>Script</span>
                        </button>
                      )}
                    </div>
                  </ScrollStrip>
                  {confirmAction && <PlanActionQuestion
                    key={`${confirmAction.action}:${confirmAction.planId}`}
                    {...confirmAction}
                    production={isProd ? doc.database : undefined}
                    onRun={confirmAndRun}
                    onScript={() => {
                      setConfirmAction(undefined)
                      void queryStore.previewActionScript(documentId, confirmAction.action, confirmAction.queryId, confirmAction.planId)
                    }}
                    onCancel={() => setConfirmAction(undefined)}
                  />}

                  {/* Embedded native Pixi PlanViewer */}
                  <div ref={planWrap} className="qs-plan-viewer-wrap" style={doc.script.keptPlan ? { minHeight: doc.script.keptPlan.height } : undefined}>
                    {doc.planXmlError ? (
                      <div className="qs-empty-surface">
                        <InlineError message={doc.planXmlError.message} code={doc.planXmlError.code}
                          actions={doc.planXmlError.retryable ? [{ label: 'Retry', run: () => { if (doc.selectedQueryId !== undefined && doc.selectedPlanId !== undefined) void queryStore.loadPlanXml(documentId, doc.selectedQueryId, doc.selectedPlanId) } }] : []} />
                      </div>
                    ) : planUnread ? (
                      <div className="qs-empty-surface">
                        <EmptyState icon="execution-plan" title="Execution plan not loaded" detail="The last refresh failed. Refresh to try again." />
                      </div>
                    ) : (
                      <PlanStage
                        plan={stagedPlan}
                        waiting={!!doc.loadingDetail || !!doc.loadingPlanXml || !doc.detail || doc.selectedPlanId !== undefined && doc.planXml === undefined}
                        viewer={{
                          scope: documentId,
                          connectionId: doc.connectionId,
                          database: doc.database,
                          openQueryTab: (sql, target) => {
                            documents.newQuery(sql, target.title, target.connectionId ?? doc.connectionId, target.database ?? doc.database, false)
                            documents.focusActive()
                          }
                        }}
                      />
                    )}
                  </div>
                </>
              )}
            </section>
          </div>
        )}
      </div>

      {/* Docked ActionService T-SQL ScriptDrawer */}
      <ScriptDrawer
        id={documentId}
        open={doc.script.open}
        size={doc.script.size}
        autoSize={doc.script.autoSize}
        content={doc.script.content}
        notice={doc.script.notice}
        onToggle={() => queryStore.toggleScriptDrawer(documentId)}
        onResize={size => queryStore.resizeScriptDrawer(documentId, size)}
        onDeliver={dest => void queryStore.deliverActionScript(documentId, dest)}
      />
    </div>
  )
}
