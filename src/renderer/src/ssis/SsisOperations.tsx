import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import { liveProbes } from '../../../shared/live/catalog'
import type { LocalTableData } from '../../../shared/results/local-table.ts'
import { messageTypeOf, operationKinds, operationKindSpecs, operationStatuses, operationTiles, runCountTypes, ssisLimits, ssisRunHistoryCounts, type SsisRunHistoryCount } from '../../../shared/ssis/catalog'
import {
  durationText, executionRunning, executionSeconds, executionText, firstError, isProblems, messageEventName, problemCount, problemTypes, statusLabel, statusTone,
  sourceTypeLabel, toggleType, totalMessages, typeCounts, usualSeconds
} from '../../../shared/ssis/execution.ts'
import { findPreviousSucceededRun } from '../../../shared/ssis/execution-compare.ts'
import { canGoBack, canGoForward, placeName, type SsisComparePlace, type SsisExecutionPlace, type SsisPackagePlace, type SsisPlace } from '../../../shared/ssis/navigation.ts'
import { operationStatusOrder, operationsPresetSpecs, operationsTitle, operationsWindows, windowLabel } from '../../../shared/ssis/operations'
import type { SsisExecutionMessage, SsisExecutionModel } from '../../../shared/ssis/schema.ts'
import type { StatusTone } from '../../../shared/theme/tones'
import type { CommandId } from '../core/types'
import { findInWindows } from '../core/focus'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import { Chip, ChipGroup } from '../kit/Chip'
import DocumentFrame, { type Fact, type Verb } from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import InlineError, { type ErrorAction } from '../kit/InlineError'
import { LivePill, StaleBadge } from '../kit/LivePill'
import Segmented from '../kit/Segmented'
import Skeleton from '../kit/Skeleton'
import StatusPill from '../kit/StatusPill'
import Tile, { tileName } from '../kit/Tile'
import { LiveGridPane } from '../live/LiveGridPane'
import type { LiveSnapshot } from '../live/LiveService'
import { probePillStatus } from '../live/status'
import { useMenuTarget } from '../menus/useMenuTarget'
import { gridTarget } from '../grid/anchor'
import { formatCount } from '../results/status'
import {
  canFilterRunLocally, emptyDetail, executionIntervals, executionLiveProbe, filterBounds, filtered, filterRunMessages, operationsProbe, operationsText, tilePressed, toggleKind, toggleStatus, toggleTile, withText,
  type SsisOperationsEnd, type SsisOperationsFilters, type SsisOperationsState, type TextFilter
} from './SsisOperationsService'
import type { SsisCompareState, SsisPackageState, SsisPlaceError, SsisRunState } from './SsisPlacesService'
import { ssisTime } from './properties-view'
import { Legend, PackageRunHistory, RunHistoryChart, runVerdict } from './RunHistory'
import SsisExecutionCompare from './SsisExecutionCompare'
import { dataFlowsTable, messagesTable, nameList, overviewRows, parametersTable, runHistory, runsTable, timeline, timelineRows, type RunHistory as RunHistoryModel } from './run-page'
import { parameterOverrideKey } from './SsisExecutePackageService'
import type { LiveGrid } from '../live/LiveGrid'

const probeSpec = liveProbes[operationsProbe]
const textFields: readonly { readonly field: TextFilter; readonly label: string }[] = [
  { field: 'folder', label: 'Folder' }, { field: 'project', label: 'Project' }, { field: 'package', label: 'Package' }, { field: 'caller', label: 'Caller' }
]
const statusChips = operationStatusOrder.map(code => operationStatuses.find(status => status.code === code)!)
const noSubscribe = () => () => {}
const noLive: LiveSnapshot = { status: 'connecting', probes: {}, connectionId: '' }
const noLiveSnapshot = () => noLive
const windowFieldId = (documentId: string) => `${documentId}-filter-window`

/**
 * A name filter: typing changes nothing until Enter or leaving the field (each change filters the window); Escape puts
 * back what applies.
 */
function TextField({ id, field, label, value, draft, onDraft, onCommit }: {
  readonly id: string; readonly field: TextFilter; readonly label: string; readonly value: string; readonly draft: string
  readonly onDraft: (text: string) => void; readonly onCommit: (text: string) => void
}) {
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') { event.preventDefault(); onCommit(draft) }
    else if (event.key === 'Escape' && draft !== value) { event.preventDefault(); event.stopPropagation(); onDraft(value) }
  }
  const inputId = `${id}-filter-${field}`
  return <span className="ssis-filter-field">
    <label htmlFor={inputId}>{label}</label>
    <input id={inputId} type="text" spellCheck={false} value={draft} maxLength={filterBounds[field]} onChange={event => onDraft(event.target.value)} onKeyDown={keyDown}
      onBlur={() => { if (draft !== value) onCommit(draft) }} />
  </span>
}

/** A row of chips under a label drawn for sight; the group carries the same name for assistive technology. */
function ChipRow({ label, onMouseDown, children }: { readonly label: string; readonly onMouseDown?: (event: MouseEvent<HTMLDivElement>) => void; readonly children: ReactNode }) {
  return <div className="ssis-filter-row" onMouseDown={onMouseDown}>
    <span className="ssis-filter-label" aria-hidden="true">{label}</span>
    <ChipGroup label={label}>{children}</ChipGroup>
  </div>
}

const emptyDrafts = (filters: SsisOperationsFilters): Record<TextFilter, string> => ({
  folder: filters.folder ?? '', project: filters.project ?? '', package: filters.package ?? '', caller: filters.caller ?? ''
})

const preventBlur = (event: { preventDefault(): void }) => event.preventDefault()

/** The filter bar: kinds and statuses as chips (statuses in the tiles' order, open ones first), the names, the window and Clear filters. */
function Filters({ state, drafts, onDraft, onChange, onChangeWithDrafts, onClear }: {
  readonly state: SsisOperationsState; readonly drafts: Record<TextFilter, string>
  readonly onDraft: (field: TextFilter, text: string) => void
  readonly onChange: (change: (filters: SsisOperationsFilters) => SsisOperationsFilters) => void
  readonly onChangeWithDrafts: (change: (filters: SsisOperationsFilters) => SsisOperationsFilters) => void
  readonly onClear: () => void
}) {
  const { filters, id } = state
  const hasDraft = textFields.some(({ field }) => drafts[field] !== (filters[field] ?? ''))
  const windowId = windowFieldId(id)
  const windows = operationsWindows.some(choice => choice.hours === filters.windowHours) ? operationsWindows : [...operationsWindows, { hours: filters.windowHours, label: windowLabel(filters.windowHours) }].sort((a, b) => a.hours - b.hours)
  return <div className="ssis-filters" role="group" aria-label="Filters">
    <ChipRow label="Kind" onMouseDown={preventBlur}>
      {operationKinds.map(kind => <Chip key={kind} label={operationKindSpecs[kind].label} pressed={!!filters.kinds?.includes(kind)} onToggle={() => onChangeWithDrafts(current => toggleKind(current, kind))} />)}
    </ChipRow>
    <ChipRow label="Status" onMouseDown={preventBlur}>
      {statusChips.map(status => <Chip key={status.code} label={status.label} pressed={!!filters.statuses?.includes(status.code)} onToggle={() => onChangeWithDrafts(current => toggleStatus(current, status.code))} />)}
    </ChipRow>
    <div className="ssis-filter-fields">
      {textFields.map(({ field, label }) => <TextField key={field} id={id} field={field} label={label} value={filters[field] ?? ''} draft={drafts[field]}
        onDraft={text => onDraft(field, text)}
        onCommit={text => onChange(current => withText(current, field, text))} />)}
      <label className="checkbox-label ssis-filter-prefix"><input type="checkbox" checked={!!filters.prefix} onChange={event => { const prefix = event.target.checked; onChangeWithDrafts(current => ({ ...current, prefix })) }} /><span>Names start with</span></label>
      <span className="ssis-filter-field">
        <label htmlFor={windowId}>Window</label>
        <select id={windowId} value={filters.windowHours} onChange={event => { const hours = Number(event.target.value); onChangeWithDrafts(current => ({ ...current, windowHours: hours })) }}>
          {windows.map(choice => <option key={choice.hours} value={choice.hours}>{choice.label}</option>)}
        </select>
      </span>
      <button type="button" className="ssis-filter-clear" disabled={!filtered(filters) && !hasDraft} onMouseDown={preventBlur}
        onClick={onClear}><Icon name="clear-all" />Clear filters</button>
    </div>
  </div>
}

/** Stop Operation's question, in the document: Escape or Keep running leaves the operation alone. */
function StopConfirm({ state, onAnswer }: { readonly state: SsisOperationsState; readonly onAnswer: (stop: boolean) => void }) {
  const keep = useRef<HTMLButtonElement>(null)
  // The safe answer has focus, so a stray Enter never stops a package.
  useEffect(() => keep.current?.focus(), [state.confirm?.id])
  if (!state.confirm) return null
  const textId = `${state.id}-stop-question`
  return <div className="ssis-confirm" role="alertdialog" aria-label="Stop Operation" aria-describedby={textId}
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onAnswer(false) } }}>
    <Icon name="warning" />
    <p id={textId}>{operationsText.stopQuestion(displayText(state.confirm.name))} {displayText(state.label)}
      {state.label !== state.server && ` (${displayText(state.server)})`} · {state.confirm.expectedExecution ? 'Execution' : 'Operation'} #{state.confirm.id}
      {state.confirm.expectedExecution && ` · ${displayText(state.confirm.expectedExecution.folder)} / ${displayText(state.confirm.expectedExecution.project)}`}
    </p>
    <button type="button" className="danger" onClick={() => onAnswer(true)}>Stop Operation</button>
    <button type="button" ref={keep} onClick={() => onAnswer(false)}>Keep running</button>
  </div>
}

/** In-flight Stop Operation requests: lets the user cancel a stop waiting on SSISDB locks. */
function StoppingBar({ stopping, canCancel, onCancel }: {
  readonly stopping: readonly number[]
  readonly canCancel: (operationId: number) => boolean
  readonly onCancel: (operationId: number) => void
}) {
  if (stopping.length === 0) return null
  return <>
    {stopping.map(operationId => <div key={operationId} className="ssis-notice" role="status">
      <Icon name="loading" spin />
      <span className="ssis-notice-text">{operationsText.stoppingOperation(operationId)}</span>
      {canCancel(operationId) && <button type="button" className="ssis-tool" aria-label={`Cancel stopping operation ${operationId}`} title={`Cancel stopping operation ${operationId}`} onClick={() => onCancel(operationId)}>Cancel</button>}
    </div>)}
  </>
}

/** Why the view stopped, in place of its tiles, filters and rows: no catalog (nothing to retry here), or a failure Retry may get past. */
function Ended({ end, onRetry }: { readonly end: SsisOperationsEnd; readonly onRetry: () => void }) {
  return <div className="ssis-operations-ended">
    {end.missing
      ? <div role="status"><EmptyState icon="warning" title="No SSIS Catalog" detail={end.message} /></div>
      : <InlineError role="status" message={end.message} code={end.code} actions={[{ label: 'Retry', run: onRetry }]} />}
  </div>
}

/**
 * The list: the header (where, what opened it, the live pill and the verbs), the tiles, the filter bar and the live grid of
 * operations, newest first. An execution's row opens its run page here (Open, a double-click).
 */
function ListPage({ documentId, state }: { readonly documentId: string; readonly state: SsisOperationsState }) {
  const workbench = useWorkbench()
  const service = workbench.operations
  const handle = service.handle(documentId)
  const [clearSeq, setClearSeq] = useState(0)
  const [drafts, setDrafts] = useState<Record<TextFilter, string>>(() => emptyDrafts(state.filters))
  useEffect(() => { setDrafts(emptyDrafts(state.filters)) }, [state.filters.folder, state.filters.project, state.filters.package, state.filters.caller, clearSeq])
  const applyDrafts = (current: SsisOperationsFilters): SsisOperationsFilters =>
    textFields.reduce((next, { field }) => drafts[field] !== (state.filters[field] ?? '') ? withText(next, field, drafts[field]) : next, current)
  const updateWithDrafts = (change: (current: SsisOperationsFilters) => SsisOperationsFilters) => service.update(documentId, current => change(applyDrafts(current)))
  const clearAll = () => { setDrafts({ folder: '', project: '', package: '', caller: '' }); setClearSeq(seq => seq + 1); service.clearFilters(documentId) }
  const live = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noLiveSnapshot, handle?.getSnapshot ?? noLiveSnapshot)
  const menuTarget = useMenuTarget<HTMLDivElement>(() => ({ kind: 'ssisOperations', tabId: documentId }))
  if (!handle) return <EmptyState className="workspace-empty" icon="pulse" title={operationsTitle} detail="This document has closed." />
  const probe = live.probes[operationsProbe]
  const table = handle.table(operationsProbe, 0)
  const rows = table?.descriptor.rowsAvailable
  const end = service.ended(documentId)
  const failure = !end && probe?.state === 'failing' ? probe.error?.message : undefined
  const unavailable = probe?.state === 'unavailable' ? probe.note ?? 'Integration Services Operations is not available on this server.' : undefined
  const verbs = [
    { command: 'ssis.stopOperation' as const, args: { tabId: documentId }, emphasis: 'danger' as const },
    { command: 'ssis.openExecution' as const, args: { tabId: documentId }, label: 'Open' },
    { command: 'ssis.openRunTab' as const, args: { tabId: documentId }, label: 'Open in tab' },
    { command: 'ssis.openRunBeside' as const, args: { tabId: documentId }, label: 'Open beside' },
    { command: 'ssis.refreshOperations' as const, args: { tabId: documentId }, label: 'Refresh' },
    { command: 'ssis.pauseOperations' as const, args: { tabId: documentId }, label: 'Pause' }
  ]
  // The pill says the view is live; the badge speaks only while its data is out of date, so the header keeps room for where it is.
  const stale = !end && (probe?.state === 'stale' || probe?.state === 'failing') ? { since: probe.lastSampleAt ?? Date.now() } : undefined
  const isFiltered = filtered(state.filters)
  return <DocumentFrame id={`ssis-operations-${documentId}`} title={operationsTitle} subtitle={operationsPresetSpecs[state.preset].title}
    state={<LivePill {...probePillStatus(live, operationsProbe, probeSpec.intervalMs.default)} />}
    tools={stale && <StaleBadge updatedAt={probe?.lastSampleAt} stale={stale} />} verbs={verbs} attributes={{ 'data-ssis-operations': documentId }}>
    <div className="ssis-operations">
      {state.notice && (state.notice.tone === 'error'
        ? <InlineError message={state.notice.text} code={state.notice.code} actions={[{ label: 'Dismiss', run: () => service.dismissNotice(documentId) }]} />
        : <div className="ssis-notice" role="status"><Icon name="info" /><span className="ssis-notice-text">{state.notice.text}</span><button type="button" aria-label="Dismiss notice" onClick={() => service.dismissNotice(documentId)}><Icon name="close" /></button></div>)}
      {end ? <Ended end={end} onRetry={() => service.refresh(documentId)} /> : <>
        {failure && <InlineError role="status" message={failure} code={probe?.error?.code} actions={[{ label: 'Retry', run: () => service.refresh(documentId) }]} />}
        <div className="ssis-tiles" role="group" aria-label="Operation counts">
          {operationTiles.map((tile, index) => {
            const count = state.counts?.[index]
            const value = count === null || count === undefined ? undefined : formatCount(count)
            const context = tile.lastHours ? `Last ${tile.lastHours} hours` : 'Now'
            const pressed = tilePressed(state.filters, tile)
            return <button key={tile.series} type="button" className="ssis-tile" aria-pressed={pressed} aria-label={tileName({ caption: tile.label, value, context })}
              title={pressed ? `Show every status` : `Show only ${tile.label.toLowerCase()} operations`} onMouseDown={preventBlur}
              onClick={() => updateWithDrafts(filters => toggleTile(filters, tile))}>
              <Tile caption={tile.label} value={value} context={context} />
            </button>
          })}
        </div>
        <Filters state={state} drafts={drafts} onDraft={(field, text) => setDrafts(prev => prev[field] === text ? prev : { ...prev, [field]: text })}
          onChange={change => service.update(documentId, change)} onChangeWithDrafts={updateWithDrafts} onClear={clearAll} />
        <div className="ssis-operations-grid" ref={menuTarget}
          onPointerDownCapture={event => {
            const root = (event.target as Element).closest('[role="grid"]')
            if (root && root.ownerDocument.elementsFromPoint(event.clientX, event.clientY).some(element => root.contains(element) && gridTarget(root, element).target?.row !== undefined))
              service.choosePreview(documentId, event.button === 0)
          }}
          onKeyDownCapture={event => {
            if (event.key === 'Enter' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
              && !(event.target as Element).closest('input, textarea, button, [contenteditable="true"]')) {
              event.preventDefault()
              event.stopPropagation()
              if (!event.repeat) void workbench.commands.execute('ssis.openExecution', { tabId: documentId }, 'toolbar')
              return
            }
            if (['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', ' '].includes(event.key)) service.choosePreview(documentId)
          }}
          onDoubleClick={event => {
          // An execution's row opens its run page; only a row (GridView's own hit test, through its pointer layer), not a header or the area below.
          const root = (event.target as Element).closest('[role="grid"]')
          const onRow = !!root && root.ownerDocument.elementsFromPoint(event.clientX, event.clientY).some(element => root.contains(element) && gridTarget(root, element).target?.row !== undefined)
          if (onRow) void workbench.commands.execute('ssis.openExecution', { tabId: documentId }, 'toolbar')
        }}>
          {unavailable ? <EmptyState icon="pulse" title="Operations are not available" detail={unavailable} />
            : <>
              <LiveGridPane live={handle} probe={operationsProbe} label="Operations" contextMenu={false} sortable={false} state={service.gridState(documentId)} onGrid={grid => service.attachGrid(documentId, grid)} />
              {rows === 0 && <EmptyState className="ssis-operations-empty" icon="pulse"
                title={isFiltered ? 'No operations match the filters' : `No operations in the ${windowLabel(state.filters.windowHours).toLowerCase()}`}
                detail={emptyDetail(state.filters)}
                actions={isFiltered ? [{ label: 'Clear filters', run: clearAll, primary: true }]
                  : [{ label: 'Choose window', run: () => findInWindows(`#${CSS.escape(windowFieldId(documentId))}`)?.focus() }]} />}
            </>}
        </div>
      </>}
    </div>
  </DocumentFrame>
}

// --- Navigation --------------------------------------------------------------------------------------------------------

const runTone = (status: number): StatusTone => executionRunning(status) ? 'running' : statusTone(status) === 'error' ? 'critical' : statusTone(status) === 'warning' ? 'warning' : statusTone(status) === 'muted' ? 'neutral' : 'success'
const pathText = (...parts: readonly string[]) => parts.map(part => displayText(part)).join(' \\ ')

/**
 * Back and Forward, and where the document is: SSISDB, the package (its folder and project as text) and the run. A step
 * before the shown one is a button that goes there, as a new step after it.
 */
function NavBar({ documentId, state, run, compare }: {
  readonly documentId: string; readonly state: SsisOperationsState; readonly run?: SsisExecutionModel
  readonly compare?: { readonly left: SsisExecutionModel; readonly right: SsisExecutionModel }
}) {
  const { operations, commands } = useWorkbench()
  const canNavigate = operations.canNavigate(documentId)
  const { trail } = state
  const place = trail.places[trail.at]!
  const previous = canGoBack(trail) ? trail.places[trail.at - 1] : undefined, next = canGoForward(trail) ? trail.places[trail.at + 1] : undefined
  const step = (command: CommandId) => { void commands.execute(command, { tabId: documentId }, 'toolbar') }
  const crumb = (key: string, label: string, title: string, go?: () => void) => <li key={key} title={title}>
    {go && canNavigate ? <button type="button" className="link-button ssis-crumb" onClick={go}>{label}</button> : <span className="ssis-crumb" aria-current={key === 'here' ? 'page' : undefined}>{label}</span>}
  </li>
  const crumbs = [crumb('server', displayText(state.label), state.server)]
  crumbs.push(place.kind === 'list' ? crumb('here', 'SSISDB', 'SSISDB, the Integration Services Catalog') : crumb('catalog', 'SSISDB', 'Go to the catalog\'s operations', () => operations.go(documentId, { kind: 'list' })))
  const compareOverview = compare?.right.overview ?? compare?.left.overview
  const where = place.kind === 'package'
    ? place
    : run
      ? { folder: run.overview.folder, project: run.overview.project, package: run.overview.package }
      : compareOverview
        ? { folder: compareOverview.folder, project: compareOverview.project, package: compareOverview.package }
        : undefined
  if (where) {
    crumbs.push(crumb('folder', displayText(where.folder), where.folder), crumb('project', displayText(where.project), where.project))
    crumbs.push(place.kind === 'package' ? crumb('here', displayText(where.package), where.package)
      : crumb('package', displayText(where.package), `Go to ${where.package}'s runs`, () => operations.go(documentId, { kind: 'package', folder: where.folder, project: where.project, package: where.package })))
  }
  if (place.kind === 'execution') crumbs.push(crumb('here', `Execution ${place.executionId}`, `Execution ${place.executionId}`))
  if (place.kind === 'compare') crumbs.push(crumb('here', `Compare #${place.leftExecutionId} vs #${place.rightExecutionId}`, `Compare Execution ${place.leftExecutionId} vs ${place.rightExecutionId}`))
  return <nav className="ssis-navbar" aria-label="Integration Services history">
    <button type="button" className="ssis-nav-button" aria-label="Back" disabled={!previous} title={previous ? `Back to ${placeName(previous)}` : 'Back'} onClick={() => step('ssis.goBack')}><Icon name="arrow-left" /></button>
    <button type="button" className="ssis-nav-button" aria-label="Forward" disabled={!next} title={next ? `Forward to ${placeName(next)}` : 'Forward'} onClick={() => step('ssis.goForward')}><Icon name="arrow-right" /></button>
    <ol className="ssis-crumbs" aria-label="Location">{crumbs.flatMap((item, index) => index === 0 ? [item] : [<li key={`sep-${index}`} className="ssis-crumb-separator" aria-hidden="true"><Icon name="chevron-right" /></li>, item])}</ol>
    <span className="ssis-nav-position">{trail.at + 1} of {trail.places.length}</span>
  </nav>
}

/** A page read's state in the header: reading, gone, failed, out of date, or what it shows (`shown`). */
function readState(read: SsisRunState | SsisPackageState | SsisCompareState | undefined, connected: boolean, shown?: ReactNode): ReactNode {
  if (!read || (read.loading && !read.model)) return <StatusPill tone="running" label="Loading" />
  if (read.loading) return <StatusPill tone="running" label="Refreshing" />
  if (read.gone) return <StatusPill tone="critical" label={read.error?.code === 'CATALOG_MISSING' ? 'Catalog missing' : read.error?.code === 'NOT_SUPPORTED' ? 'Not supported' : 'Not found'} title={read.error?.message} />
  if (!connected) return <StatusPill tone="warning" label="Disconnected" />
  if (read.error && read.model && read.loadedAt !== undefined) return <StaleBadge updatedAt={read.loadedAt} stale={{ since: read.loadedAt }} />
  if (read.error) return <StatusPill tone="critical" label="Failed" title={read.error.message} />
  return shown
}
/** Why a page has nothing (or old rows) to show, with Retry where a second read may get past it and Back where it cannot. */
function ReadProblem({ error, gone, connected, server, context, onRetry, onBack }: {
  readonly error?: SsisPlaceError; readonly gone: boolean; readonly connected: boolean; readonly server: string; readonly context: string; readonly onRetry: () => void; readonly onBack?: () => void
}) {
  if (!connected) return <p className="ssis-properties-note" role="status">{executionText.disconnected(server)}</p>
  if (!error) return null
  const actions: ErrorAction[] = gone ? onBack ? [{ label: 'Back', run: onBack }] : [] : error.retryable ? [{ label: 'Retry', run: onRetry }] : []
  return <InlineError message={error.code === 'CATALOG_MISSING' ? executionText.noCatalog : error.message} code={error.code} details={error.details} context={context} actions={actions} role="status" />
}

// --- The task timeline ----------------------------------------------------------------------------------------------------

const percent = (fraction: number) => `${(fraction * 100).toFixed(2)}%`
/** The run's tasks against its time: each bar from its start to its end, the dashed tick at its usual end; a task's name
 *  filters the messages to it. */
function Timeline({ all, source, onTask, onOpenInStudio }: {
  readonly all: readonly ReturnType<typeof timeline>[number][]
  readonly source?: string
  readonly onTask: (name: string) => void
  readonly onOpenInStudio?: (row: ReturnType<typeof timeline>[number]) => void
}) {
  const [expanded, setExpanded] = useState(false)
  if (all.length === 0) return <p className="ssis-properties-note">The catalog recorded no tasks for this run. Its logging level may be None.</p>
  // The failed, running and chosen tasks always show; the rest up to the cap, in the order they ran.
  const rows = expanded || all.length <= timelineRows ? all : all.filter((row, index) => index < timelineRows || row.failed || row.running || row.name === source)
  const hidden = all.length - rows.length
  return <div className="ssis-timeline-wrap"><div className={`ssis-timeline${onOpenInStudio ? ' has-studio-col' : ''}`} role="table" aria-label="Tasks">
    <div role="row" className="ssis-timeline-head">
      <span role="columnheader">Task</span><span role="columnheader">Timeline (dashed: usual end)</span><span role="columnheader">This run</span><span role="columnheader">Against usual</span>
      {onOpenInStudio && <span role="columnheader" className="ssis-timeline-studio-head">Studio</span>}
    </div>
    {rows.map((row, index) => <div key={`${row.path}:${index}`} role="row" className="ssis-timeline-row" data-failed={row.failed ? '' : undefined} data-running={row.running ? '' : undefined}>
      <span role="cell" className="ssis-task-cell" style={{ paddingInlineStart: `${row.depth * 12}px` }}>
        <button type="button" className="ssis-task" aria-pressed={source === row.name} title={source === row.name ? 'Show every task\'s messages' : `Show only ${row.name}'s messages`} onClick={() => onTask(row.name)}>
          {row.running && <Icon name="sync" />}
          {displayText(row.name)}{row.runs > 1 && <span className="ssis-task-runs" title={`Ran ${row.runs} times`}>{row.runs} runs</span>}
        </button>
      </span>
      <span role="cell" className="ssis-track">
        {row.left !== undefined && <i data-running={row.running ? '' : undefined} style={{ left: percent(row.left), width: percent(Math.max(row.width ?? 0, 0.004)) }} />}
        {row.usualEnd !== undefined && <b style={{ left: percent(row.usualEnd) }} />}
      </span>
      <span role="cell" className="ssis-task-duration">{row.left === undefined ? 'Not run' : row.duration}</span>
      <span role="cell" className="ssis-task-delta" data-tone={row.failed ? 'error' : row.running ? 'running' : row.slower ? 'warning' : undefined}>{row.delta}</span>
      {onOpenInStudio && <span role="cell" className="ssis-task-studio">
        <button type="button" className="ssis-tool ssis-task-studio-btn" title={`Open ${row.name} in SSIS Studio with Heat Map overlay`} aria-label={`Open ${row.name} in SSIS Studio`} onClick={() => onOpenInStudio(row)}>
          <Icon name="ssis-package" />
        </button>
      </span>}
    </div>)}
  </div>
  {(hidden > 0 || expanded) && all.length > timelineRows && <button type="button" className="link-button ssis-timeline-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
    {expanded ? 'Show fewer tasks' : `Show all ${all.length.toLocaleString('en-US')} tasks`}
  </button>}
  </div>
}

type DisplayMessage = SsisExecutionMessage & { readonly sourceTypeText?: string }

/** The selected message whole, beside the grid: the grid's row shows one line, and a real message is often a paragraph. */
function MessagePane({ message, onShowErrors }: { readonly message?: DisplayMessage; readonly onShowErrors?: () => void }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => setCopied(false), [message])
  if (!message) return <section className="ssis-message-pane" aria-label="Message">
    <p className="ssis-message-empty" role="status">Select a message to read it whole.</p>
  </section>
  const icon = eventIcon(message.type)
  const sourceType = message.sourceTypeText ?? sourceTypeLabel(message.sourceType)
  const meta = [message.source && displayText(message.source), message.path && displayText(message.path), sourceType, message.code !== undefined && message.code !== null ? `Code ${message.code}` : ''].filter(Boolean).join(' · ')
  const copy = () => { void window.varia.writeClipboardText(message.message).then(result => setCopied(result.ok), () => setCopied(false)) }
  return <section className="ssis-message-pane" aria-label="Message">
    <div className="ssis-message-head">
      {icon && <Icon name={icon} />}
      <strong>{messageEventName(message.type)}</strong>
      <span className="ssis-message-time">{ssisTime(message.time)}</span>
      <button type="button" className="ssis-tool" onClick={copy} aria-label="Copy the message" title="Copy the message"><Icon name={copied ? 'check' : 'copy'} />{copied ? 'Copied' : 'Copy'}</button>
    </div>
    {meta && <p className="ssis-message-meta">{meta}</p>}
    <pre className="ssis-message-text" tabIndex={0} aria-label="Message text">{message.message || '(No message)'}</pre>
    {onShowErrors && <button type="button" className="link-button ssis-message-more" onClick={onShowErrors}>Show only errors</button>}
  </section>
}

// --- The package page ----------------------------------------------------------------------------------------------------

const tables = new WeakMap<object, LocalTableData>()
const histories = new WeakMap<object, RunHistoryModel>()
/** A run page's run history, once per read: a re-render (a snapshot elsewhere) keeps the same bars and any open card. */
function historyOf(model: SsisExecutionModel): RunHistoryModel {
  let history = histories.get(model)
  if (!history) histories.set(model, history = runHistory(model.runs, model.overview.id, model.overview.now))
  return history
}
const tableOf = (owner: object, build: () => LocalTableData): LocalTableData => {
  let table = tables.get(owner)
  if (!table) tables.set(owner, table = build())
  return table
}

/** One package's runs: its facts, the run history and every run the catalog keeps in a core grid; a row opens its run here. */
function PackagePage({ documentId, state, place }: { readonly documentId: string; readonly state: SsisOperationsState; readonly place: SsisPackagePlace }) {
  const { operations, ssisPlaces, ssisExecute, documents, settings, commands } = useWorkbench()
  const read = ssisPlaces.package(place.key)
  const connected = operations.connected(documentId)
  const model = read?.model
  const open = (executionId: number) => operations.go(documentId, { kind: 'execution', executionId })
  const compareRuns = (leftId: number, rightId: number) => operations.go(documentId, { kind: 'compare', leftExecutionId: leftId, rightExecutionId: rightId })
  const choice = useServiceSnapshot(settings).values['integrationServices.runHistoryRuns']
  const [activeRow, setActiveRow] = useState<number | undefined>(undefined)
  // The same runs while only the grid's cursor moves, so the chart is not worked out again on every arrow key.
  const charted = useMemo(() => !model ? [] : choice === 'all' ? model.runs : model.runs.slice(0, Number(choice)), [model, choice])
  const failed = model?.runs.filter(run => run.status === 4 || run.status === 6).length ?? 0
  const usual = model ? usualSeconds(model.runs) : undefined
  const last = model?.runs[0]
  const activeRun = activeRow !== undefined ? model?.runs[activeRow] : undefined
  const facts: Fact[] = model ? [
    { label: 'Runs', value: model.runs.length.toLocaleString('en-US') + (model.truncated ? '+' : '') }, { label: 'Failed', value: failed.toLocaleString('en-US') },
    { label: 'Usual duration', value: usual === undefined ? '—' : durationText(usual), title: `The median of the succeeded runs of all ${model.runs.length.toLocaleString('en-US')} read; the run history's Median covers the runs it shows` },
    ...last ? [{ label: 'Last execution', value: `${ssisTime(last.started ?? last.created)} ${statusLabel(last.status)}` }] : []
  ] : []
  const verbs: Verb[] = [{ command: 'ssis.refreshOperations', args: { tabId: documentId }, label: 'Refresh' }]
  const execute = () => {
    if (!state.connectionId || !connected) return
    ssisExecute.open({ connectionId: state.connectionId, folder: place.folder, project: place.project, package: place.package })
    documents.focusActive()
  }
  const tools = <>
    <button type="button" className="ssis-tool" disabled={!connected} onClick={execute} title={`Execute ${place.package}`}><Icon name="play" />Execute…</button>
    {model && model.runs.length >= 2 && <button type="button" className="ssis-tool" disabled={!connected}
      title={activeRun ? `Compare execution ${activeRun.id} with another run` : 'Compare two executions of this package'}
      onClick={() => { void commands.execute('ssis.compareExecutions', { tabId: documentId, ...(activeRun ? { ssisExecutionId: activeRun.id } : {}) }, 'toolbar') }}>
      <Icon name="git-compare" />Compare With…
    </button>}
    {last && <button type="button" className="ssis-tool" onClick={() => open(last.id)} title={`Open execution ${last.id}`}>Last execution<Icon name="arrow-right" /></button>}
  </>
  const body = <div className="ssis-page" data-ssis-page="package">
    <ReadProblem error={read?.error} gone={!!read?.gone} connected={connected} server={state.label} context={`Reading ${place.package}'s runs on ${state.label}`}
      onRetry={() => operations.refreshPlace(documentId)} onBack={canGoBack(state.trail) ? () => operations.step(documentId, -1) : undefined} />
    {!model ? !read?.gone && <Skeleton rows={6} label={`Reading ${place.package}'s runs`} /> : <>
      <PackageRunHistory runs={charted} now={model.now} packageName={place.package} onOpen={open} onCompare={connected ? compareRuns : undefined}
        selected={activeRow === undefined ? undefined : model.runs[activeRow]?.id} countControl={<RunsShown id={`ssis-runs-shown-${documentId}`} value={choice} all={model.runs.length}
          onChange={value => void settings.update({ 'integrationServices.runHistoryRuns': value })} />} />
      <div className="ssis-fill-grid">
        <LocalGrid table={tableOf(model, () => runsTable(model.runs))} label="Runs" preset="page" filterable empty={operationsText.noRuns(place.package)} suggestedName={`${place.package}-Runs`}
          state={read!.grid} onActiveRow={setActiveRow} onActivateRow={row => { const run = model.runs[row]; if (!run) return false; open(run.id); return true }} />
      </div>
      {model.truncated && <p className="ssis-properties-note" role="status">Showing the newest {model.runs.length.toLocaleString('en-US')} runs; older ones are left out.</p>}
    </>}
  </div>
  return <DocumentFrame id={`ssis-operations-${documentId}`} title={place.package} subtitle={pathText(place.folder, place.project)} state={readState(read, connected)}
    tools={tools} verbs={verbs} facts={facts} body={body} attributes={{ 'data-ssis-operations': documentId }} />
}
/** The package page's Runs control: the newest 20, 50 or 100 runs, or all it read (Settings › integrationServices.runHistoryRuns). */
function RunsShown({ id, value, all, onChange }: { readonly id: string; readonly value: SsisRunHistoryCount; readonly all: number; readonly onChange: (value: SsisRunHistoryCount) => void }) {
  return <span className="ssis-history-control">
    <span id={`${id}-label`} className="ssis-history-control-label">Runs</span>
    <Segmented id={id} labelledBy={`${id}-label`} segments={ssisRunHistoryCounts.map(count => ({ value: count, label: count === 'all' ? `All ${all.toLocaleString('en-US')}` : count }))} value={value}
      onChange={next => onChange(next as SsisRunHistoryCount)} />
  </span>
}
/** A run page section the user can fold to one line: its chevron and name, the line it folds to, and its tools. */
function RunSection({ name, expanded, onToggle, folded, tools, className, children }: {
  readonly name: string; readonly expanded: boolean; readonly onToggle: () => void; readonly folded: ReactNode; readonly tools?: ReactNode; readonly className?: string; readonly children: ReactNode
}) {
  return <section className={`ssis-run-section${className ? ` ${className}` : ''}`} aria-label={name} data-expanded={expanded ? '' : undefined}>
    <div className="ssis-run-section-head">
      <button type="button" className="ssis-run-section-toggle" aria-expanded={expanded} title={expanded ? `Fold ${name}` : `Show ${name}`} onClick={onToggle}>
        <Icon name={expanded ? 'chevron-down' : 'chevron-right'} /><span>{name}</span>
      </button>
      {!expanded && <span className="ssis-run-section-folded">{folded}</span>}
      {tools}
    </div>
    {expanded && children}
  </section>
}

// --- The run page ------------------------------------------------------------------------------------------------------

const sum = (model: SsisExecutionModel, types: readonly number[]) => model.counts.filter(item => types.includes(item.type)).reduce((total, item) => total + item.count, 0)
const eventIcon = (type: number) => type === 120 || type === 130 ? 'error' as const : type === 110 ? 'warning' as const : undefined

/**
 * One run on one screen (the page scrolls as one only when the messages would be under their least height): its facts; what
 * failed and its first error; this run against the package's recent runs over the task timeline (a task filters the messages); then
 * Messages, every message of the chosen SSIS events in a core grid filling the rest with the selected message whole beside
 * it, or Details, the run's details and the parameters it used. The chips, the task and the view are this step's, so Back
 * shows the page as it was left.
 */
function RunPage({ documentId, state, place }: { readonly documentId: string; readonly state: SsisOperationsState; readonly place: SsisExecutionPlace }) {
  const { operations, ssisPlaces, ssisExecute, ssisDbBridge, commands, documents, settings } = useWorkbench()
  const preview = state.preview?.key === place.key
  const frame = preview ? `ssis-preview-${documentId}` : `ssis-operations-${documentId}`
  const values = useServiceSnapshot(settings).values
  const read = ssisPlaces.run(place.key)
  const connected = operations.connected(documentId)
  const canNavigate = operations.canNavigate(documentId)
  const model = read?.model
  const execHandle = operations.executionHandle(documentId)
  const execLive = useSyncExternalStore(execHandle?.subscribe ?? noSubscribe, execHandle?.getSnapshot ?? noLiveSnapshot, execHandle?.getSnapshot ?? noLiveSnapshot)
  const [selected, setSelected] = useState<number | undefined>(undefined)
  const [liveGrid, setLiveGrid] = useState<LiveGrid | undefined>(undefined)
  const [liveMessage, setLiveMessage] = useState<DisplayMessage | undefined>(undefined)
  const set = (change: { readonly types?: readonly number[] | null; readonly source?: string | null }) => operations.setRunFilters(documentId, change)
  const open = (executionId: number) => operations.go(documentId, { kind: 'execution', executionId })

  // Read the full selected message from the live grid when the user picks a row while streaming.
  useEffect(() => {
    if (!liveGrid) { setLiveMessage(undefined); return }
    let seq = 0
    const sync = () => {
      const snap = liveGrid.getSnapshot()
      const row = snap.selection?.active.row, table = snap.table
      if (row === undefined || !table || !snap.activeKey) { seq++; setLiveMessage(undefined); return }
      setLiveMessage(previous => String(previous?.id) === snap.activeKey ? previous : undefined)
      const current = ++seq
      void table.handle.getWindow(row, 1, { colStart: 0, colEnd: 10, display: false, maxCellChars: ssisLimits.executionMessageChars }).then(win => {
        if (current !== seq) return
        if (win.count < 1) { setLiveMessage(undefined); return }
        const cell = (col: number) => (win.flags[col] & 1) ? undefined : win.text[col]
        const time = cell(0) ?? ''
        const source = cell(2)
        const text = cell(3) ?? ''
        const path = cell(4)
        const sourceTypeText = cell(5)
        const pkg = cell(6)
        const idText = cell(7)
        if (idText !== snap.activeKey) { setLiveMessage(undefined); return }
        const typeText = cell(8)
        const codeText = cell(9)
        const parsedCode = codeText !== undefined && codeText !== '' ? Number.parseInt(codeText, 10) : undefined
        setLiveMessage({
          id: Number.parseInt(idText || '0', 10) || row,
          time,
          type: Number.parseInt(typeText || '0', 10) || 0,
          message: text,
          ...source ? { source } : {},
          ...path ? { path } : {},
          ...sourceTypeText ? { sourceTypeText } : {},
          ...pkg ? { package: pkg } : {},
          ...parsedCode !== undefined && Number.isFinite(parsedCode) ? { code: parsedCode } : {}
        })
      }, () => { if (current === seq) setLiveMessage(undefined) })
    }
    sync()
    const stop = liveGrid.subscribe(sync)
    return () => { seq++; stop() }
  }, [liveGrid])

  const overlay = state.liveExecution?.executionId === place.executionId ? state.liveExecution : undefined
  const effectiveModel = useMemo<SsisExecutionModel | undefined>(() => {
    if (!model) return undefined
    if (!overlay) return model
    const usualByPath = new Map(model.tasks.map(task => [task.path, task.usualMs]))
    const guidByPath = new Map(model.tasks.map(task => [task.path, task.executableGuid]))
    const tasks = overlay.tasks
      ? overlay.tasks.map(task => {
          const usualMs = usualByPath.get(task.path)
          const executableGuid = task.executableGuid ?? guidByPath.get(task.path)
          return {
            ...task,
            ...(usualMs !== undefined ? { usualMs } : {}),
            ...(executableGuid !== undefined ? { executableGuid } : {})
          }
        })
      : model.tasks
    const overview = {
      ...model.overview,
      status: overlay.status,
      ...overlay.started ? { started: overlay.started } : {},
      ...overlay.ended ? { ended: overlay.ended } : {},
      ...overlay.stoppedBy ? { stoppedBy: overlay.stoppedBy } : {},
      ...overlay.now ? { now: overlay.now } : {}
    }
    const runAt = model.runs.findIndex(run => run.id === model.overview.id)
    const runs = runAt >= 0
      ? model.runs.map((run, index) => index !== runAt ? run : {
          ...run,
          status: overlay.status,
          ...overlay.started ? { started: overlay.started } : {},
          ...overlay.ended ? { ended: overlay.ended } : {},
          errors: overlay.errorCount,
          warnings: overlay.warningCount
        })
      : [{
          id: model.overview.id,
          status: overlay.status,
          created: model.overview.created,
          ...overview.started ? { started: overview.started } : {},
          ...overview.ended ? { ended: overview.ended } : {},
          caller: model.overview.caller,
          errors: overlay.errorCount,
          warnings: overlay.warningCount
        }, ...model.runs]
    return {
      ...model,
      overview,
      runs,
      tasks,
      dataFlows: overlay.dataFlows ?? model.dataFlows,
      counts: overlay.counts ?? model.counts,
      truncated: overlay.truncated,
      tasksTruncated: overlay.tasksTruncated
    }
  }, [model, overlay])

  const taskRows = useMemo(() => effectiveModel ? timeline(effectiveModel) : [], [effectiveModel])
  const streamEnded = state.failedStreamKey === place.key || (!!execHandle && execLive.status === 'ended')
  const isLive = !!execHandle && !streamEnded
  // A transferred, paused stream has no message table until Resume. Keep the snapshot readable.
  const pausedSnapshot = isLive && execLive.pausedBy === 'user' && !execHandle.table(executionLiveProbe, 0)
  const liveMessages = isLive && !pausedSnapshot
  const localMessages = useMemo(
    () => !liveMessages && effectiveModel ? filterRunMessages(effectiveModel.messages, place.types, place.source) : undefined,
    [liveMessages, effectiveModel?.messages, place.types, place.source]
  )
  const messages = useMemo(() => localMessages ? messagesTable(localMessages) : undefined, [localMessages])
  const dataFlows = useMemo(() => effectiveModel ? dataFlowsTable(effectiveModel.dataFlows ?? []) : undefined, [effectiveModel?.dataFlows])
  const parameters = useMemo(() => effectiveModel ? parametersTable(effectiveModel.parameters) : undefined, [effectiveModel?.parameters])
  const canStop = operations.stoppable(documentId)
  const verbs: Verb[] = [
    ...state.fixedExecutionId ? [] : [
      { command: 'ssis.openRunTab' as const, args: { tabId: documentId }, label: 'Open in tab' },
      { command: 'ssis.openRunBeside' as const, args: { tabId: documentId }, label: 'Open beside' }
    ],
    ...canStop ? [{ command: 'ssis.stopOperation' as const, args: { tabId: documentId }, label: 'Stop Operation', emphasis: 'danger' as const }] : [],
    ...isLive ? [{ command: 'ssis.pauseOperations' as const, args: { tabId: documentId }, label: operations.paused(documentId) ? 'Resume' : 'Pause' }] : [],
    { command: 'ssis.refreshOperations', args: { tabId: documentId }, label: 'Refresh' }
  ]
  if (!effectiveModel) {
    const body = <div className="ssis-page" data-ssis-page="execution">
      <ReadProblem error={read?.error} gone={!!read?.gone} connected={connected} server={state.label} context={`Reading execution ${place.executionId} on ${state.label}`}
        onRetry={() => operations.refreshPlace(documentId)} onBack={!preview && canGoBack(state.trail) ? () => operations.step(documentId, -1) : undefined} />
      {(!read || read.loading) && <Skeleton rows={8} label={`Reading execution ${place.executionId}`} />}
    </div>
    return <DocumentFrame id={frame} title={`Execution ${place.executionId}`} state={readState(read, connected)} verbs={preview ? [] : verbs} body={body} attributes={{ 'data-ssis-operations': documentId }} />
  }
  const { overview } = effectiveModel
  const at = effectiveModel.runs.findIndex(run => run.id === overview.id)
  const older = at >= 0 ? effectiveModel.runs[at + 1] : undefined
  const usual = usualSeconds(effectiveModel.runs, overview.id)
  const duration = durationText(executionSeconds(overview))
  const environment = overview.environment ? `${overview.environmentFolder ?? '.'}\\${overview.environment}` : ''
  const errors = sum(effectiveModel, runCountTypes.errors), warnings = sum(effectiveModel, runCountTypes.warnings)
  const totalTasks = taskRows.length
  const completedTasks = taskRows.filter(row => row.left !== undefined && !row.running).length
  const flowList = effectiveModel.dataFlows ?? []
  const totalRows = overlay ? overlay.totalRows : flowList.reduce((acc, item) => acc + item.rowsSent, 0)
  const facts: Fact[] = [
    { label: 'Started', value: ssisTime(overview.started ?? overview.created) || '—' },
    { label: 'Duration', value: (duration || '—') + (usual !== undefined && duration ? ` (usual ${durationText(usual)})` : '') },
    ...totalTasks > 0 ? [{ label: 'Tasks', value: `${completedTasks} of ${totalTasks}` }] : [],
    ...totalRows > 0 ? [{ label: 'Rows', value: formatCount(totalRows) }] : [],
    { label: 'Errors', value: errors.toLocaleString('en-US') }, { label: 'Warnings', value: warnings.toLocaleString('en-US') },
    { label: 'Caller', value: displayText(overview.caller), title: overview.caller },
    ...environment ? [{ label: 'Environment', value: displayText(environment), title: environment }] : []
  ]
  const rerun = () => {
    if (!state.connectionId || !connected || read?.error || read?.loading) return
    const overrides: Record<string, string> = {}
    let loggingLevel: number | undefined
    let customizedLoggingLevel: string | undefined
    for (const param of effectiveModel.parameters) {
      if (param.objectType === 50 && param.name === 'LOGGING_LEVEL' && param.value !== undefined) {
        const parsed = Number.parseInt(param.value, 10)
        if (Number.isFinite(parsed)) loggingLevel = parsed
      } else if (param.objectType === 50 && param.name === 'CUSTOMIZED_LOGGING_LEVEL' && param.value) {
        customizedLoggingLevel = param.value
      } else if (param.runtimeOverride && !param.sensitive && param.value !== undefined && (param.objectType === 20 || param.objectType === 30)) {
        overrides[parameterOverrideKey(param.objectType, param.name)] = param.value
      }
    }
    ssisExecute.open(
      { connectionId: state.connectionId, folder: overview.folder, project: overview.project, package: overview.package },
      {
        use32bit: overview.use32bit,
        ...loggingLevel !== undefined ? { loggingLevel } : {},
        ...customizedLoggingLevel ? { customizedLoggingLevel } : {},
        ...overview.environment ? { environmentFolder: overview.environmentFolder, environment: overview.environment } : {},
        overrides
      }
    )
    documents.focusActive()
  }
  const prevSucceeded = findPreviousSucceededRun(effectiveModel.runs, overview.id)
  const openInStudio = (extra?: { readonly taskDtsId?: string; readonly taskPath?: string; readonly taskName?: string }) => {
    void ssisDbBridge.openInStudio({
      folder: overview.folder,
      project: overview.project,
      package: overview.package,
      executionId: overview.id,
      ...(state.connectionId ? { connectionId: state.connectionId } : {}),
      serverLabel: state.label,
      execution: effectiveModel,
      ...extra,
      openTimeline: true
    })
  }
  const tools = <>
    {isLive && <select className="ssis-interval-select" aria-label="Live update interval" value={state.executionIntervalMs}
      onChange={event => operations.setExecutionInterval(documentId, Number(event.target.value))}>
      {executionIntervals.map(ms => <option key={ms} value={ms}>{`${ms / 1000} s`}</option>)}
    </select>}
    <button type="button" className="ssis-tool" disabled={!connected || !!read?.error || read?.loading} title={`Re-run ${overview.package} with this run's settings`} onClick={rerun}><Icon name="play" />Re-run…</button>
    <button type="button" className="ssis-tool" title={`Open ${overview.package} in SSIS Studio with Execution #${overview.id} Heat Map overlay`} onClick={() => openInStudio()}>
      <Icon name="ssis-package" />Open in SSIS Studio
    </button>
    <button type="button" className="ssis-tool" disabled={!canNavigate || !older} title={older ? `Execution ${older.id}, the run of ${overview.package} before this one` : 'No earlier run'} onClick={() => older && open(older.id)}><Icon name="arrow-left" />Older run</button>
    <button type="button" className="ssis-tool" disabled={!canNavigate || effectiveModel.newer === undefined} title={effectiveModel.newer === undefined ? 'No later run' : `Execution ${effectiveModel.newer}, the run of ${overview.package} after this one`} onClick={() => effectiveModel.newer !== undefined && open(effectiveModel.newer)}>Newer run<Icon name="arrow-right" /></button>
  </>
  const history = historyOf(effectiveModel)
  const lastRuns = `${effectiveModel.runs.length.toLocaleString('en-US')} ${effectiveModel.runs.length === 1 ? 'run' : 'runs'}`
  const verdict = runVerdict(history)
  const failedAt = taskRows.filter(row => row.failed && row.depth > 0).map(row => row.name)
  const notRun = taskRows.filter(row => row.left === undefined && row.depth > 0).map(row => row.name)
  const runningNow = executionRunning(overview.status)
  const runningTasks = taskRows.filter(row => row.running && row.depth > 0).map(row => row.name)
  const tasksFolded = runningNow
    ? [
        runningTasks.length ? `Running ${nameList(runningTasks)}` : '',
        totalTasks > 0 ? `${completedTasks.toLocaleString('en-US')} of ${totalTasks.toLocaleString('en-US')} ${totalTasks === 1 ? 'task' : 'tasks'}` : '0 tasks'
      ].filter(Boolean).join(' · ')
    : [
        failedAt.length ? `Failed at ${nameList(failedAt)}` : '',
        notRun.length ? `${notRun.length} did not run` : '',
        `${taskRows.length.toLocaleString('en-US')} ${taskRows.length === 1 ? 'task' : 'tasks'}`
      ].filter(Boolean).join(' · ')
  const failedRun = overview.status === 4 || overview.status === 6
  const counts = typeCounts(effectiveModel), total = totalMessages(effectiveModel), problems = problemCount(effectiveModel)
  const pinned = effectiveModel.firstError ?? (!effectiveModel.truncated && !place.types && !place.source ? firstError(effectiveModel.messages) : undefined)
  const shown = localMessages?.length ?? effectiveModel.messages.length
  const view = place.view ?? 'messages'
  const errorsOnly = place.types?.length === 1 && place.types[0] === 120
  const message = liveMessages ? liveMessage : (selected === undefined ? undefined : localMessages?.[selected])
  const canFilter = (types: readonly number[] | undefined, source: string | undefined) => connected || (!isLive && canFilterRunLocally(read, types, source))
  const showErrors = () => {
    operations.setRunView(documentId, undefined)
    set({ types: [120], source: null })
  }
  const headerState = streamEnded ? <StatusPill tone="warning" label="Live updates stopped" title="Refresh to retry live updates." /> : isLive
    ? <span className="ssis-run-state-pills"><StatusPill tone={runTone(overview.status)} label={statusLabel(overview.status)} /><LivePill {...probePillStatus(execLive, executionLiveProbe, state.executionIntervalMs)} /></span>
    : readState(read, connected, <StatusPill tone={runTone(overview.status)} label={statusLabel(overview.status)} />)
  const body = <div className="ssis-page ssis-run" data-ssis-page="execution">
    {!preview && <><StopConfirm state={state} onAnswer={stop => operations.answerStop(documentId, stop, state.confirm)} />
    <StoppingBar stopping={state.stopping} canCancel={operationId => operations.canCancelStop(documentId, operationId)} onCancel={operationId => operations.cancelStop(documentId, operationId)} />
    {state.notice && (state.notice.tone === 'error'
      ? <InlineError message={state.notice.text} code={state.notice.code} actions={[{ label: 'Dismiss', run: () => operations.dismissNotice(documentId) }]} />
      : <div className="ssis-notice" role="status"><Icon name="info" /><span className="ssis-notice-text">{state.notice.text}</span><button type="button" aria-label="Dismiss notice" onClick={() => operations.dismissNotice(documentId)}><Icon name="close" /></button></div>)}
    </>}
    <ReadProblem error={read!.error} gone={read!.gone} connected={connected} server={state.label} context={`Reading execution ${place.executionId} on ${state.label}`}
      onRetry={() => operations.refreshPlace(documentId)} onBack={!preview && canGoBack(state.trail) ? () => operations.step(documentId, -1) : undefined} />
    {failedRun && <div className="ssis-callout" role="note" data-tone="error">
      <Icon name="error" />
      <span className="ssis-callout-text">
        <b>{failedAt.length ? `Failed at ${nameList(failedAt)}` : statusLabel(overview.status)}</b>{duration && ` after ${duration}`} · {errors.toLocaleString('en-US')} {errors === 1 ? 'error' : 'errors'}{notRun.length > 0 && ` · ${nameList(notRun)} did not run.`}
        {pinned && <span className="ssis-callout-first" title={pinned.message}><span className="ssis-callout-where">First error · {ssisTime(pinned.time)} · {displayText(pinned.source ?? overview.package)}: </span>{displayText(pinned.message)}</span>}
      </span>
      {pinned && (!errorsOnly || !!place.source || view !== 'messages') && <button type="button" className="ssis-tool" disabled={!canFilter([120], undefined)} onClick={showErrors}>Show errors</button>}
      <button type="button" className="ssis-tool" title="Open the failing task in SSIS Studio with Heat Map overlay"
        onClick={() => {
          const firstFailed = taskRows.find(row => row.failed && row.depth > 0) ?? taskRows.find(row => row.failed)
          openInStudio({
            ...(firstFailed
              ? { ...(firstFailed.executableGuid ? { taskDtsId: firstFailed.executableGuid } : {}), taskPath: firstFailed.path, taskName: firstFailed.name }
              : pinned?.source ? { taskName: pinned.source } : {})
          })
        }}>
        <Icon name="ssis-package" />Open in SSIS Studio
      </button>
    </div>}
    {executionRunning(overview.status) && !isLive && <p className="ssis-properties-note" role="status">{executionText.running}</p>}
    <div className="ssis-run-summary">
      <RunSection name={`This run against the last ${lastRuns}`} className="ssis-run-history" expanded={values['integrationServices.runHistoryExpanded']}
        onToggle={() => void settings.toggle('integrationServices.runHistoryExpanded')} folded={verdict}
        tools={<span className="ssis-run-section-tools">
          {prevSucceeded && <button type="button" className="ssis-tool" disabled={!connected || !canNavigate}
            title={`Compare Execution ${overview.id} against previous succeeded Execution ${prevSucceeded.id}`}
            onClick={() => operations.go(documentId, { kind: 'compare', leftExecutionId: prevSucceeded.id, rightExecutionId: overview.id })}>
            <Icon name="git-compare" />Compare with Previous Succeeded
          </button>}
          <button type="button" className="ssis-tool" disabled={!connected || !canNavigate}
            title={`Compare Execution ${overview.id} with another execution`}
            onClick={() => { void commands.execute('ssis.compareExecutions', { tabId: documentId, ssisExecutionId: overview.id }, 'toolbar') }}>
            <Icon name="git-compare" />Compare With…
          </button>
          <button type="button" className="ssis-tool" disabled={!canNavigate} title={`Every run of ${overview.package}`} onClick={() => operations.go(documentId, { kind: 'package', folder: overview.folder, project: overview.project, package: overview.package })}>All runs<Icon name="arrow-right" /></button>
        </span>}>
        <div className="ssis-history-verdict-row"><p className="ssis-history-verdict">{verdict}</p><Legend history={history} /></div>
        <RunHistoryChart history={history} height={112} label={`This run against the last ${lastRuns} of ${overview.package}`} onOpen={canNavigate ? open : undefined} />
      </RunSection>
      <RunSection name="Tasks" className="ssis-run-tasks" expanded={values['integrationServices.runTasksExpanded']} onToggle={() => void settings.toggle('integrationServices.runTasksExpanded')}
        folded={tasksFolded}>
        <Timeline all={taskRows} source={place.source}
          onTask={name => { operations.setRunView(documentId, undefined); set({ source: place.source === name ? null : name }) }}
          onOpenInStudio={row => openInStudio({ ...(row.executableGuid ? { taskDtsId: row.executableGuid } : {}), taskPath: row.path, taskName: row.name })} />
        {effectiveModel.tasksTruncated && <p className="ssis-properties-note">Showing the first {effectiveModel.tasks.length.toLocaleString('en-US')} tasks.</p>}
      </RunSection>
    </div>
    <div className="ssis-filter-row ssis-run-bar">
      <div className="ssis-view-switch" role="tablist" aria-label="Run view">
        <button type="button" role="tab" aria-selected={view === 'messages'} onClick={() => operations.setRunView(documentId, undefined)}>Messages <span className="chip-count">{formatCount(total)}</span></button>
        <button type="button" role="tab" aria-selected={view === 'dataFlows'} onClick={() => operations.setRunView(documentId, 'dataFlows')}>Data Flows{flowList.length > 0 && <span className="chip-count">{formatCount(flowList.length)}</span>}</button>
        <button type="button" role="tab" aria-selected={view === 'details'} onClick={() => operations.setRunView(documentId, 'details')}>Details</button>
      </div>
      {view === 'messages' && <ChipGroup label="Message events" scroll>
        <Chip label="All" count={total} pressed={place.types === undefined} disabled={!canFilter(undefined, place.source)} onToggle={() => set({ types: null })} />
        {problems > 0 && <Chip label="Problems" count={problems} icon="warning" pressed={isProblems(place.types)} disabled={!canFilter(isProblems(place.types) ? undefined : problemTypes, place.source)} title="Warnings, errors and failed tasks"
          onToggle={() => set({ types: isProblems(place.types) ? null : problemTypes })} />}
        {counts.map(({ type, count }) => {
          const icon = eventIcon(type)
          return <Chip key={type} label={messageEventName(type)} count={count} {...icon ? { icon } : {}} pressed={place.types?.includes(messageTypeOf(type)) ?? false} disabled={!canFilter(toggleType(place.types, type), place.source)}
            title={`${messageEventName(type)} messages (message type ${type})`} onToggle={() => set({ types: toggleType(place.types, type) ?? null })} />
        })}
        {place.source && <Chip label={`Task: ${displayText(place.source)}`} pressed icon="close" disabled={!canFilter(place.types, undefined)} title="Show every task's messages" onToggle={() => set({ source: null })} />}
      </ChipGroup>}
    </div>
    {view === 'messages' ? <>
      <div className="ssis-run-messages">
        <div className="ssis-fill-grid">
          {liveMessages
            ? <LiveGridPane live={execHandle} probe={executionLiveProbe} table={0} label="Messages" contextMenu={false} sortable={false}
                newRowsLabel={count => `${formatCount(count)} new ${count === 1 ? 'message' : 'messages'} · Jump to latest`}
                state={operations.executionGridState(documentId, place.key)} onGrid={setLiveGrid} />
            : <LocalGrid table={messages!} label="Messages" preset="page" filterable empty={total === 0 ? executionText.noMessages : executionText.noMatch}
                suggestedName={`Execution ${overview.id}-Messages`} state={read!.grids.messages} onActiveRow={setSelected} />}
        </div>
        <MessagePane message={message} {...message && message.type !== 120 && pinned && (!errorsOnly || !!place.source) && canFilter([120], undefined) ? { onShowErrors: showErrors } : {}} />
      </div>
      <p className="ssis-properties-note ssis-run-note" role="status">
        {pausedSnapshot ? 'Showing cached messages. Resume to update them.' : isLive
          ? `Streaming live messages (${formatCount(total)} total), newest first.`
          : effectiveModel.truncated ? executionText.truncated(shown) : `${shown.toLocaleString('en-US')} ${shown === 1 ? 'message' : 'messages'}, newest first.`} {executionText.cut}
      </p>
    </> : view === 'dataFlows' ? <div className="ssis-run-dataflows">
      <div className="ssis-fill-grid">
        <LocalGrid table={dataFlows!} label="Data flows" preset="page" filterable
          empty="No data flow statistics were recorded for this run. Row counts appear at Verbose logging level (or a custom logging level that captures data statistics)."
          suggestedName={`Execution ${overview.id}-DataFlows`} state={read!.grids.dataFlows} />
      </div>
    </div> : <div className="ssis-run-details">
      <dl className="ssis-properties ssis-execution-overview" aria-label="Details">
        {overviewRows(overview, usual).map(([label, value]) => <div key={label}><dt>{label}</dt><dd title={value}><bdi>{value === '' ? <span className="ssis-properties-none"><span aria-hidden="true">—</span><span className="visually-hidden">None</span></span> : displayText(value)}</bdi></dd></div>)}
      </dl>
      <section className="ssis-run-parameters" aria-label="Parameters used">
        <h3 className="ssis-subsection-title">Parameters used</h3>
        {effectiveModel.parameters.length === 0 ? <p className="ssis-properties-note">The catalog recorded no parameter values for this run.</p>
          : <div className="ssis-fill-grid"><LocalGrid table={parameters!} label="Parameters used" preset="page" filterable suggestedName={`Execution ${overview.id}-Parameters`} state={read!.grids.parameters} /></div>}
      </section>
    </div>}
  </div>
  return <DocumentFrame id={frame} title={`Execution ${overview.id}`} subtitle={pathText(overview.folder, overview.project, overview.package)}
    state={headerState} tools={tools} verbs={preview ? [] : verbs} facts={facts} body={body}
    attributes={{ 'data-ssis-operations': documentId }} />
}

/** One Operations list and one transient detail, never a history step for each arrow key. */
function Monitor({ state }: { readonly state: SsisOperationsState }) {
  const { operations, ssisPlaces, commands } = useWorkbench()
  const { id, preview } = state
  const [picker, setPicker] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const node = root.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const resize = () => { if (node.clientWidth > 0) setCompact(node.clientWidth < 1040) }
    const observer = new ResizeObserver(resize)
    observer.observe(node)
    resize()
    return () => observer.disconnect()
  }, [])
  const showingRun = !!preview && compact && !picker
  useLayoutEffect(() => {
    if (compact && preview && !state.confirm) operations.focusPreview(id, showingRun, false)
  }, [operations, id, compact, showingRun, preview?.key, state.confirm])
  useLayoutEffect(() => { setPicker(false) }, [preview?.key])
  const focus = (detail: boolean) => operations.focusPreview(id, detail, !compact)
  const list = <ListPage documentId={id} state={state} />
  const read = ssisPlaces.run(preview?.key)
  const owned = operations.shadowed(id)
  const act = (command: CommandId) => {
    if (!preview || state.confirm || operations.get(id)?.preview?.key !== preview.key) return
    focus(true)
    // Focus may synchronously change the preview or restore list focus. Never send a preview verb to the row.
    if (operations.get(id)?.confirm || operations.actionPlace(id)?.key !== preview.key) return
    void commands.execute(command, { tabId: id }, 'toolbar')
  }
  const connected = operations.connected(id)
  const note = preview && operations.previewNote(id)
  return <div ref={root} className="ssis-monitor" data-preview={!!preview} data-picker={picker} data-compact={compact}
    onWheelCapture={() => operations.protect(id)} onKeyDownCapture={() => operations.protect(id)}
    onPointerDownCapture={() => operations.protect(id)}>
    <StopConfirm state={state} onAnswer={stop => operations.answerStop(id, stop, state.confirm)} />
    <StoppingBar stopping={state.stopping} canCancel={operationId => operations.canCancelStop(id, operationId)} onCancel={operationId => operations.cancelStop(id, operationId)} />
    {compact && <button type="button" className="ssis-tool ssis-preview-picker" disabled={!preview || !!state.confirm} aria-expanded={picker} onClick={() => setPicker(!picker)}>
      {!preview ? 'Select an execution to preview' : picker ? `Return to execution #${preview.executionId}` : 'Choose another execution'}
    </button>}
    <div className="ssis-monitor-body">
      <div className="ssis-monitor-list" inert={showingRun} onFocusCapture={() => focus(false)} onPointerDownCapture={() => focus(false)}>
        {list}
      </div>
      {preview && <section className="ssis-monitor-detail" aria-label={`Preview of execution ${preview.executionId}`}
        onPointerDownCapture={() => focus(true)} onFocusCapture={() => focus(true)}>
        <div className="ssis-preview-actions">
          <div className="ssis-preview-heading">
            <strong>Preview · #{preview.executionId}</strong>
            {note && <span className="field-note">{note}</span>}
          </div>
          {!owned && <button type="button" className="ssis-tool" disabled={!connected || !!state.confirm} onClick={() => operations.go(id, preview)}>Open</button>}
          <button type="button" className="ssis-tool" disabled={!connected || !!state.confirm} onClick={() => act('ssis.openRunTab')}>{owned ? 'Focus run' : 'Open in tab'}</button>
          {!owned && <>
            <button type="button" className="ssis-tool" disabled={!connected || !!state.confirm} onClick={() => act('ssis.openRunBeside')}>Open beside</button>
            <button type="button" className="ssis-tool" disabled={!operations.stoppable(id, true)}
              title={`Stop execution #${preview.executionId}`} onClick={() => act('ssis.stopOperation')}>Stop Operation</button>
            <button type="button" className="ssis-tool" disabled={!!state.confirm || !operations.pausable(id, true)} onClick={() => act('ssis.pauseOperations')}>
              {operations.executionHandle(id)?.getSnapshot().pausedBy === 'user' ? 'Resume run' : 'Pause run'}
            </button>
            <button type="button" className="ssis-tool" disabled={!connected || !!state.confirm || read?.loading} onClick={() => act('ssis.refreshOperations')}>Refresh run</button>
          </>}
          <button type="button" className="ssis-tool" aria-label="Close preview" title="Close preview"
            disabled={!!state.confirm} onClick={() => { operations.closePreview(id); operations.focus(id) }}><Icon name="close" /></button>
        </div>
        {owned ? <p className="field-note">This execution is open in its own tab.</p> : <RunPage key={preview.key} documentId={id} state={state} place={preview} />}
      </section>}
    </div>
  </div>
}

// --- The compare page ----------------------------------------------------------------------------------------------------

function ComparePage({ documentId, state, place }: { readonly documentId: string; readonly state: SsisOperationsState; readonly place: SsisComparePlace }) {
  const { operations, ssisPlaces, ssisDbBridge } = useWorkbench()
  const read = ssisPlaces.compare(place.key)
  const connected = operations.connected(documentId)
  const models = read?.model
  const verbs: Verb[] = useMemo(() => [{ command: 'ssis.refreshOperations', args: { tabId: documentId }, label: 'Refresh' }], [documentId])
  const handleRefresh = useCallback(() => { operations.refreshPlace(documentId) }, [operations, documentId])
  const handleSwap = useCallback(() => { operations.swapCompare(documentId) }, [operations, documentId])
  const handleOpenExecution = useCallback((id: number) => { operations.go(documentId, { kind: 'execution', executionId: id }) }, [operations, documentId])
  const handleOpenInStudio = useCallback((target: Parameters<typeof ssisDbBridge.openInStudio>[0]) => { void ssisDbBridge.openInStudio(target) }, [ssisDbBridge])
  const handleBack = useMemo(() => canGoBack(state.trail) ? () => operations.step(documentId, -1) : undefined, [state.trail, operations, documentId])

  if (!models) {
    const body = <div className="ssis-page ssis-compare-page" data-ssis-page="compare">
      <ReadProblem
        error={read?.error}
        gone={!!read?.gone}
        connected={connected}
        server={state.label}
        context={`Comparing executions ${place.leftExecutionId} and ${place.rightExecutionId} on ${state.label}`}
        onRetry={handleRefresh}
        onBack={handleBack}
      />
      {!read?.gone && connected && (!read || read.loading || !read.error) && <Skeleton rows={8} label={`Comparing execution ${place.leftExecutionId} and execution ${place.rightExecutionId}`} />}
    </div>
    return <DocumentFrame
      id={`ssis-operations-${documentId}`}
      title={`Compare #${place.leftExecutionId} vs #${place.rightExecutionId}`}
      state={readState(read, connected)}
      verbs={verbs}
      body={body}
      attributes={{ 'data-ssis-operations': documentId }}
    />
  }

  const body = <div className="ssis-page ssis-compare-page" data-ssis-page="compare">
    <ReadProblem
      error={read?.error}
      gone={!!read?.gone}
      connected={connected}
      server={state.label}
      context={`Comparing executions ${place.leftExecutionId} and ${place.rightExecutionId} on ${state.label}`}
      onRetry={handleRefresh}
      onBack={handleBack}
    />
    <SsisExecutionCompare
      leftModel={models.left}
      rightModel={models.right}
      connectionId={state.connectionId}
      serverLabel={state.label}
      refreshing={read?.loading}
      refreshDisabled={!connected}
      grids={read?.grids}
      onSwap={handleSwap}
      onRefresh={handleRefresh}
      onOpenExecution={handleOpenExecution}
      onOpenInStudio={handleOpenInStudio}
    />
  </div>

  return <DocumentFrame
    id={`ssis-operations-${documentId}`}
    title={`Compare #${place.leftExecutionId} vs #${place.rightExecutionId}`}
    subtitle={pathText(models.right.overview.folder, models.right.overview.project, models.right.overview.package)}
    state={readState(read, connected)}
    verbs={verbs}
    body={body}
    attributes={{ 'data-ssis-operations': documentId }}
  />
}

// --- The document ------------------------------------------------------------------------------------------------------

/**
 * An Integration Services document: one per connection, drilling in place from the catalog's operations (the list) to a
 * package's runs, one run's page, or side-by-side execution comparison, under a bar with Back, Forward and where it is.
 * Back and Forward also come from Alt+Left and Alt+Right (Cmd+[ and Cmd+] on macOS) and the mouse's back and forward
 * buttons. Its services keep every state; this only draws it.
 */
export default function SsisOperations({ documentId }: { readonly documentId: string }) {
  const workbench = useWorkbench()
  const service = workbench.operations
  const state = useServiceSelector(service, snapshot => snapshot.documents[documentId])
  const shadowed = useServiceSelector(service, () => service.shadowed(documentId))
  useServiceSelector(service.context, snapshot => snapshot.byDocument[documentId])
  const key = service.detailPlace(documentId)?.key
  useServiceSelector(workbench.ssisPlaces, snapshot => key ? snapshot.places[key] : undefined)
  if (!state) return <EmptyState className="workspace-empty" icon="pulse" title={operationsTitle} detail="This document has closed." />
  const place: SsisPlace = state.trail.places[state.trail.at]!
  const run = place.kind === 'execution' ? workbench.ssisPlaces.run(place.key)?.model : undefined
  const compare = place.kind === 'compare' ? workbench.ssisPlaces.compare(place.key)?.model : undefined
  // The mouse's back (3) and forward (4) buttons walk the history, as in a browser (gestures ssis.mouseBack, ssis.mouseForward).
  const mouseUp = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 3 && event.button !== 4) return
    event.preventDefault()
    void workbench.commands.execute(event.button === 3 ? 'ssis.goBack' : 'ssis.goForward', { tabId: documentId }, 'toolbar')
  }
  return <div className="ssis-document" data-ssis-place={place.kind} onMouseUp={mouseUp}>
    <NavBar documentId={documentId} state={state} run={run} compare={compare} />
    {place.kind === 'list' ? <Monitor state={state} />
      : place.kind === 'package' ? <PackagePage key={place.key} documentId={documentId} state={state} place={place} />
      : place.kind === 'compare' ? <ComparePage key={place.key} documentId={documentId} state={state} place={place} />
      : shadowed ? <DocumentFrame id={`ssis-operations-${documentId}`} title={`Execution ${place.executionId}`}
        attributes={{ 'data-ssis-operations': documentId }}>
        <p>This execution is open in its own tab.</p>
        <button type="button" className="ssis-tool" onClick={() => service.go(documentId, place)}>Focus run</button>
      </DocumentFrame>
      : <RunPage key={place.key} documentId={documentId} state={state} place={place} />}
  </div>
}
