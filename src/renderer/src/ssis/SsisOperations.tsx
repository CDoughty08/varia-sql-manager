import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode, type RefCallback, type RefObject } from 'react'
import { displayText } from '../../../shared/explorer/refs.ts'
import { liveProbes } from '../../../shared/live/catalog'
import type { LocalTableData } from '../../../shared/results/local-table.ts'
import { messageTypeOf, operationKinds, operationKindSpecs, operationStatuses, operationTiles, runCountTypes, ssisLimits, ssisRunHistoryCounts, type SsisRunHistoryCount } from '../../../shared/ssis/catalog'
import {
  durationText, executionOperationType, executionRunning, executionSeconds, executionText, firstError, isProblems, messageEventName, messageTone, problemCount, problemTypes, statusLabel, statusTone,
  sourceTypeLabel, toggleType, totalMessages, typeCounts, usualSeconds
} from '../../../shared/ssis/execution.ts'
import { findPreviousSucceededRun } from '../../../shared/ssis/execution-compare.ts'
import { canGoBack, canGoForward, placeName, type SsisComparePlace, type SsisExecutionPlace, type SsisPackagePlace, type SsisPlace } from '../../../shared/ssis/navigation.ts'
import { operationStatusOrder, operationsFilterSubtitle, operationsTitle, operationsWindows, windowLabel } from '../../../shared/ssis/operations'
import type { SsisExecutionMessage, SsisExecutionModel } from '../../../shared/ssis/schema.ts'
import type { StatusTone } from '../../../shared/theme/tones'
import type { CommandId } from '../core/types'
import { findInWindows } from '../core/focus'
import { observeResize, windows } from '../core/windows'
import { useServiceSelector, useServiceSnapshot, useWorkbench } from '../core/WorkbenchContext'
import { GrownGrid, LocalGrid } from '../grid/LocalGrid'
import Icon from '../Icon'
import { Chip, ChipGroup, ChipTag } from '../kit/Chip'
import DocumentFrame, { type Fact, type Verb } from '../kit/DocumentFrame'
import EmptyState from '../kit/EmptyState'
import FactGrid from '../kit/FactGrid'
import { formatClock, staleLabel } from '../kit/format'
import InlineError, { type ErrorAction } from '../kit/InlineError'
import { LivePill, StaleBadge } from '../kit/LivePill'
import Segmented from '../kit/Segmented'
import Skeleton from '../kit/Skeleton'
import StateChipPopover, { type StateChipTone } from '../kit/StateChipPopover'
import StatusPill, { toneIcons } from '../kit/StatusPill'
import TabLabel from '../kit/TabLabel'
import Tile, { failureTone, tileName } from '../kit/Tile'
import { LiveGridPane } from '../live/LiveGridPane'
import type { LiveSnapshot } from '../live/LiveService'
import { probePillStatus } from '../live/status'
import { useMenuTarget } from '../menus/useMenuTarget'
import { gridTarget } from '../grid/anchor'
import { gridLimits } from '../grid/constants'
import { typeScale } from '../../../shared/theme/metrics'
import { compactCount, formatCount } from '../results/status'
import {
  canFilterRunLocally, emptyDetail, executionIntervals, executionLiveProbe, filterBounds, filterCount, filtered, filterRunMessages, firstWorkingControl, focusOperations, operationsProbe, operationsText, tilePressed, toggleKind, toggleStatus, toggleTile, withText,
  type SsisArrival, type SsisOperationsFilters, type SsisOperationsState, type SsisStepFrom, type TextFilter
} from './SsisOperationsService'
import { freshEnterOnly } from './CatalogPanel'
import CatalogProblem from './CatalogProblem'
import type { SsisCompareState, SsisPackageState, SsisPlaceError, SsisRunState } from './SsisPlacesService'
import { factItems, ssisTime } from './properties-view'
import { Legend, PackageRunHistory, RunHistoryChart, runVerdict } from './RunHistory'
import SsisExecutionCompare from './SsisExecutionCompare'
import {
  dataFlowsTable, longestStatus, messagesMost, messagesTable, messagesWidest, nameList, overviewRows, parametersTable, runHistory, runHistoryTitle, runsTable, runsWidest, timeline, timelineRows, wholeTime,
  type RunHistory as RunHistoryModel
} from './run-page'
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
/** The list's first rows may all be running, with no end yet. */
const operationsWidest = { status: longestStatus, start: wholeTime, end: wholeTime, duration: '00:00:00.000' }
const operationsStale = 'Operations are out of date'
const windowFieldId = (documentId: string) => `${documentId}-filter-window`

/**
 * A name filter: typing changes nothing until Enter or leaving the field (each change filters the window); Escape puts
 * back what applies. A field turned off with the connection was not left: what was typed waits in it.
 */
function TextField({ id, field, label, value, draft, disabled, onDraft, onCommit }: {
  readonly id: string; readonly field: TextFilter; readonly label: string; readonly value: string; readonly draft: string; readonly disabled: boolean
  readonly onDraft: (text: string) => void; readonly onCommit: (text: string) => void
}) {
  const keyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') { event.preventDefault(); onCommit(draft) }
    else if (event.key === 'Escape' && draft !== value) { event.preventDefault(); event.stopPropagation(); onDraft(value) }
  }
  const inputId = `${id}-filter-${field}`
  return <span className="ssis-filter-field">
    <label htmlFor={inputId}>{label}</label>
    <input id={inputId} type="text" spellCheck={false} disabled={disabled} value={draft} maxLength={filterBounds[field]} onChange={event => onDraft(event.target.value)} onKeyDown={keyDown}
      onBlur={() => { if (!disabled && draft !== value) onCommit(draft) }} />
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

/** The filter bar: kinds and statuses as chips (statuses in the tiles' order, open ones first), the names, the window
 *  and Clear filters. `disabled` while there is no server to read under them. */
function Filters({ state, disabled, drafts, root, onDraft, onChange, onChangeWithDrafts, onClear }: {
  readonly state: SsisOperationsState; readonly disabled: boolean; readonly drafts: Record<TextFilter, string>; readonly root: RefCallback<HTMLDivElement>
  readonly onDraft: (field: TextFilter, text: string) => void
  readonly onChange: (change: (filters: SsisOperationsFilters) => SsisOperationsFilters) => void
  readonly onChangeWithDrafts: (change: (filters: SsisOperationsFilters) => SsisOperationsFilters) => void
  readonly onClear: () => void
}) {
  const { filters, id } = state
  const hasDraft = textFields.some(({ field }) => drafts[field] !== (filters[field] ?? ''))
  const nothing = !filtered(filters) && !hasDraft
  const windowId = windowFieldId(id)
  const windows = operationsWindows.some(choice => choice.hours === filters.windowHours) ? operationsWindows : [...operationsWindows, { hours: filters.windowHours, label: windowLabel(filters.windowHours) }].sort((a, b) => a.hours - b.hours)
  return <div ref={root} className="ssis-filters" role="group" aria-label="Filters">
    <ChipRow label="Kind" onMouseDown={preventBlur}>
      {operationKinds.map(kind => <Chip key={kind} label={operationKindSpecs[kind].label} disabled={disabled} pressed={!!filters.kinds?.includes(kind)} onToggle={() => onChangeWithDrafts(current => toggleKind(current, kind))} />)}
    </ChipRow>
    <ChipRow label="Status" onMouseDown={preventBlur}>
      {statusChips.map(status => <Chip key={status.code} label={status.label} disabled={disabled} pressed={!!filters.statuses?.includes(status.code)} onToggle={() => onChangeWithDrafts(current => toggleStatus(current, status.code))} />)}
    </ChipRow>
    <div className="ssis-filter-fields">
      {textFields.map(({ field, label }) => <TextField key={field} id={id} field={field} label={label} value={filters[field] ?? ''} draft={drafts[field]} disabled={disabled}
        onDraft={text => onDraft(field, text)}
        onCommit={text => onChange(current => withText(current, field, text))} />)}
      <label className="checkbox-label ssis-filter-prefix"><input type="checkbox" disabled={disabled} checked={!!filters.prefix} onChange={event => { const prefix = event.target.checked; onChangeWithDrafts(current => ({ ...current, prefix })) }} /><span>Names start with</span></label>
      <span className="ssis-filter-field">
        <label htmlFor={windowId}>Window</label>
        <select id={windowId} disabled={disabled} value={filters.windowHours} onChange={event => { const hours = Number(event.target.value); onChangeWithDrafts(current => ({ ...current, windowHours: hours })) }}>
          {windows.map(choice => <option key={choice.hours} value={choice.hours}>{choice.label}</option>)}
        </select>
      </span>
      {/* Focusable with nothing left to clear, so the focus that cleared them stays here. */}
      <button type="button" className="ssis-filter-clear" disabled={disabled} aria-disabled={nothing || undefined} onMouseDown={preventBlur}
        onClick={() => { if (!nothing) onClear() }}><Icon name="clear-all" />Clear filters</button>
    </div>
  </div>
}

/** Whether a press is on a row of the grid under it, not on its header or the area below its rows. */
function rowPressed(event: { readonly target: EventTarget; readonly clientX: number; readonly clientY: number }): boolean {
  const root = (event.target as Element).closest('[role="grid"]')
  return !!root && root.ownerDocument.elementsFromPoint(event.clientX, event.clientY).some(element => root.contains(element) && gridTarget(root, element).target?.row !== undefined)
}
/** Whether `element` is drawn (not in a hidden list, tab or workspace). */
const drawn = (element: Element | null | undefined): element is HTMLElement => !!element && element.getClientRects().length > 0
/**
 * Stop Operation's question, over the page beside the button that asks it, so nothing under it moves: Escape, Keep running,
 * a press elsewhere or another tab over the document leaves the operation alone. `root` is the document, drawn.
 */
function StopQuestion({ state, root }: { readonly state: SsisOperationsState; readonly root: HTMLDivElement }) {
  const { operations } = useWorkbench()
  const { confirm, id } = state
  // A hidden tab's document is unmounted, and the question with it: it does not stay pending where nobody can answer it.
  useEffect(() => () => operations.answerStop(id, false), [operations, id])
  return confirm ? <StopPopover key={`${confirm.placeKey}:${confirm.id}`} state={state} confirm={confirm} root={root} /> : null
}
function StopPopover({ state, confirm, root }: { readonly state: SsisOperationsState; readonly confirm: NonNullable<SsisOperationsState['confirm']>; readonly root: HTMLDivElement }) {
  const { operations } = useWorkbench()
  const { id } = state
  // However the question ends (answered, or withdrawn when a refresh takes its operation away), a focus in it goes to the
  // page, which stays as it was scrolled: Stop Operation is off while it is asked. For a press elsewhere it goes at once,
  // so that what is pressed takes it next; a count or a chip, which takes none, leaves it there.
  const pressed = useRef(false)
  useLayoutEffect(() => () => {
    if (!windows.activeElement()?.closest('.ssis-stop-popover')) return
    if (pressed.current) focusOperations(id, { preventScroll: true })
    else operations.focus(id, { preventScroll: true })
  }, [operations, id])
  const textId = `${id}-stop-question`
  const answer = (stop: boolean) => operations.answerStop(id, stop, confirm)
  // The header's button, or the preview's: whichever the question is about. One that is not drawn leaves the header to hold it.
  const anchor = () => {
    const previewed = operations.actionPlace(id)?.key === state.preview?.key
    const buttons = [...root.querySelectorAll<HTMLElement>('[data-command="ssis.stopOperation"]')].filter(drawn)
    return buttons.find(button => !!button.closest('.ssis-monitor-detail') === previewed) ?? buttons[0]
      ?? [...root.querySelectorAll<HTMLElement>('.document-header')].find(drawn) ?? root
  }
  return <StateChipPopover open anchor={anchor} tone="warning" placement="below" onOpenChange={(open, outside) => { if (open) return; pressed.current = !!outside; answer(false) }}
    dismissOnModal={false} autoFocusPopover popoverClassName="ssis-stop-popover" popoverRole="alertdialog" popoverAriaLabel="Stop Operation" popoverAriaDescribedBy={textId}>
    <div className="ssis-stop-question">
      <Icon name="warning" className="state-chip-popover-icon" />
      <p id={textId}>{operationsText.stopQuestion(displayText(confirm.name))} {displayText(state.label)}
        {state.label !== state.server && ` (${displayText(state.server)})`} · {confirm.expectedExecution ? 'Execution' : 'Operation'} #{confirm.id}
        {confirm.expectedExecution && ` · ${displayText(confirm.expectedExecution.folder)} / ${displayText(confirm.expectedExecution.project)}`}
      </p>
      {/* The safe answer has focus, so a stray Enter never stops a package. */}
      <div className="ssis-stop-actions">
        <button type="button" className="danger" onClick={() => answer(true)}>Stop Operation</button>
        <button type="button" data-autofocus="" onClick={() => answer(false)}>Keep running</button>
      </div>
    </div>
  </StateChipPopover>
}

/** A header's chip: a state's words where a pill would be, with the rest of it in a popover. */
function HeaderChip({ documentId, tone, icon, spin, fill, label, name, children }: {
  readonly documentId: string
  readonly tone: 'info' | 'warning' | 'critical'; readonly icon?: 'loading'; readonly spin?: boolean; readonly label: string
  /** Whether it takes the room left in the heading, its words cut to it, rather than its words' width. */
  readonly fill?: boolean
  /** The popover's accessible name. */
  readonly name: string; readonly children: ReactNode | ((dismiss: () => void) => ReactNode)
}) {
  const { operations } = useWorkbench()
  const [open, setOpen] = useState(false)
  // The chip goes with its state (Retry worked, the last stop was answered): focus on it goes to the page, as it is scrolled, not nowhere.
  const chip = useId(), own = { 'data-header-chip': chip }
  useLayoutEffect(() => () => {
    if (windows.activeElement()?.closest('[data-header-chip]')?.getAttribute('data-header-chip') === chip) operations.focus(documentId, { preventScroll: true })
  }, [operations, documentId, chip])
  const tones: Record<typeof tone, StateChipTone> = { info: 'info', warning: 'warning', critical: 'error' }
  const glyph = icon ?? toneIcons[tone]
  return <StateChipPopover open={open} onOpenChange={setOpen} tone={tones[tone]} placement="below" align="start" autoFocusOnKeyboard tabCloses
    triggerClassName={`status-pill ssis-state-chip${fill ? ' fill' : ''}`} triggerTitle={fill ? `${label}: ${name}` : name} triggerDataAttributes={{ ...own, 'data-pill': tone }} popoverDataAttributes={own}
    triggerContent={<>{glyph && <Icon name={glyph} spin={spin} />}<span className="status-pill-label">{label}</span><Icon name="chevron-down" /></>}
    popoverClassName="ssis-state-popover" popoverAriaLabel={name}>{children}</StateChipPopover>
}

/** In-flight Stop Operation requests, in the header: its popover cancels one that waits on SSISDB's locks. It takes only room
 *  nothing else has, and its least width is kept while there is none, so one that comes or goes moves nothing beside it. */
function StoppingChip({ state }: { readonly state: SsisOperationsState }) {
  const { operations } = useWorkbench()
  const { id, stopping } = state
  const count = stopping.length
  const label = count === 1 ? operationsText.stoppingOperation(stopping[0]!) : `Stopping ${count.toLocaleString('en-US')} operations…`
  return <>
    <span className="visually-hidden" role="status">{count > 0 && label}</span>
    {count === 0 ? <span className="ssis-stopping-room" aria-hidden="true" /> : <HeaderChip documentId={id} tone="info" icon="loading" spin fill label={label} name="Operations being stopped">
      <ul className="ssis-stopping">{stopping.map(operationId => <li key={operationId}>
        <span>{operationsText.stoppingOperation(operationId)}</span>
        {operations.canCancelStop(id, operationId) && <button type="button" aria-label={`Cancel stopping operation ${operationId}`} title={`Cancel stopping operation ${operationId}`} onClick={() => operations.cancelStop(id, operationId)}>Cancel</button>}
      </li>)}</ul>
    </HeaderChip>}
  </>
}

/**
 * The list: the header (where, what opened it, the live pill and the verbs), the tiles, the filter bar and the live grid of
 * operations, newest first. An execution's row opens its run page here (Open, a double-click). In a narrow tab (`compact`)
 * the filters fold behind a button, so the rows have most of the height; `back`, the way to the run previewed, shares that
 * button's row, so the rows stay where they are as it comes and goes. The same row holds it while the view has stopped.
 */
function ListPage({ documentId, state, compact, back }: { readonly documentId: string; readonly state: SsisOperationsState; readonly compact: boolean; readonly back?: ReactNode }) {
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
  const [unfolded, setUnfolded] = useState<'filters' | 'window' | undefined>(undefined)
  const focusWindow = useCallback(() => findInWindows(`[id="${windowFieldId(documentId)}"]`)?.focus(), [documentId])
  useLayoutEffect(() => { if (unfolded === 'window') focusWindow() }, [unfolded, focusWindow])
  /** Whether a press on the list opens its menu, and so previews nothing behind it: a right press, or Control+click on macOS. */
  const opensMenu = (event: MouseEvent) => event.button === 2 || (event.button === 0 && workbench.gestures.matches('grid.secondaryClick', event))
  const connected = service.connected(documentId), page = useRef<HTMLDivElement>(null)
  // The preview can narrow the list as the monitor grows. All five tiles have the same space for their figures.
  const [countRoom, setCountRoom] = useState(Infinity)
  const measureCounts = useCallback((row: HTMLDivElement | null) => {
    const figure = row?.querySelector<HTMLElement>('.tile-value')
    if (!figure) return
    // Allow for wide tabular digits in the platform font. Group separators use the same allowance.
    const digit = Math.ceil(typeScale.xl.size * 0.7)
    const measure = () => { if (figure.clientWidth) setCountRoom(Math.floor(figure.clientWidth / digit)) }
    measure()
    return observeResize(figure, measure).dispose
  }, [])
  // The tiles and filters stop with the connection, and the popover closes with its button: focus on one goes to the list, not nowhere.
  useLayoutEffect(() => {
    if (connected) return
    const active = windows.activeElement()
    if (page.current?.contains(active) ? active!.matches(':disabled') : !!unfolded && (!active || active === active.ownerDocument.body)) service.focus(documentId, { preventScroll: true })
  }, [connected, service, documentId])
  const unfold = (open: boolean) => {
    setUnfolded(open ? 'filters' : undefined)
    // A name still being typed applies as it does when its field is left, but waits when the popover went with the connection.
    if (!open && connected && textFields.some(({ field }) => drafts[field] !== (state.filters[field] ?? ''))) updateWithDrafts(current => current)
  }
  // The other width draws the filters, or their button, anew: whether what goes has the focus is known only as it goes.
  const shownCompact = useRef(compact), heldFocus = useRef(false)
  const going = useCallback((node: HTMLElement | null) => () => {
    if (node && (node.closest('.ssis-filters-popover') ?? node).contains(node.ownerDocument.activeElement)) heldFocus.current = true
  }, [])
  // A tab made wide shows its filters in place: the popover does not come back when the tab is narrow again. A name being
  // typed applies, as when its field is left, and the focus goes to the list, or in a tab made narrow to the Filters button.
  useLayoutEffect(() => {
    const held = heldFocus.current, turned = shownCompact.current !== compact
    heldFocus.current = false
    shownCompact.current = compact
    if (!turned) return
    if (unfolded || held) unfold(false)
    if (!held) return
    const button = compact ? page.current?.querySelector<HTMLElement>('.ssis-filter-fold button') : undefined
    button?.focus({ preventScroll: true })
    // The button is out of reach when the run previewed takes the list's place.
    if (!button || button.ownerDocument.activeElement !== button) service.focus(documentId, { preventScroll: true })
  }, [compact, unfolded])
  const menuTarget = useMenuTarget<HTMLDivElement>(() => ({ kind: 'ssisOperations', tabId: documentId }))
  // Where a plain press on a row began, until it moves as far as the grid's own drag: a selection of cells is no click.
  const rowPress = useRef<{ readonly x: number; readonly y: number } | undefined>(undefined)
  if (!handle) return <EmptyState className="workspace-empty" icon="ssis-package" title={operationsTitle} detail="This document has closed." />
  const probe = live.probes[operationsProbe]
  const table = handle.table(operationsProbe, 0)
  const rows = table?.descriptor.rowsAvailable
  const end = service.ended(documentId)
  const failure = !end && probe?.state === 'failing' ? probe.error?.message : undefined
  const unavailable = probe?.state === 'unavailable' ? probe.note ?? 'Integration Services Operations is not available on this server.' : undefined
  // With rows to keep, the header says what fails beside them; before any arrived, their place does.
  const failing = !!failure && !!table
  const problem = failure && <InlineError role="status" message={failure} code={probe?.error?.code} actions={[{ label: 'Refresh', run: () => service.refresh(documentId) }]} />
  const verbs = [
    { command: 'ssis.stopOperation' as const, args: { tabId: documentId }, emphasis: 'danger' as const },
    { command: 'ssis.openExecution' as const, args: { tabId: documentId }, label: 'Open' },
    { command: 'ssis.openRunTab' as const, args: { tabId: documentId }, label: 'Open in tab' },
    { command: 'ssis.openRunBeside' as const, args: { tabId: documentId }, label: 'Open beside' },
    { command: 'ssis.refreshOperations' as const, args: { tabId: documentId }, label: 'Refresh', reason: live.pausedBy === 'user' ? operationsText.resumeFirst : undefined },
    { command: 'ssis.pauseOperations' as const, args: { tabId: documentId }, label: 'Pause' }
  ]
  const filtersWait = service.filtersWait(documentId)
  // The pill says the view is live; the badge speaks only while its data is out of date, so the header keeps room for where it is.
  const stale = connected && !end && !failing && (probe?.state === 'stale' || probe?.state === 'failing') ? { since: probe.lastSampleAt ?? Date.now() } : undefined
  // Without the server the counts are of the last read, so they say when that was instead of Now.
  const readAt = !connected && probe?.lastSampleAt !== undefined ? formatClock(probe.lastSampleAt) : undefined
  const isFiltered = filtered(state.filters), filtersOn = filterCount(state.filters)
  const filters = <Filters root={going} state={state} disabled={!connected} drafts={drafts} onDraft={(field, text) => setDrafts(prev => prev[field] === text ? prev : { ...prev, [field]: text })}
    onChange={change => service.update(documentId, change)} onChangeWithDrafts={updateWithDrafts} onClear={clearAll} />
  return <DocumentFrame id={`ssis-operations-${documentId}`} title={operationsTitle} subtitle={operationsFilterSubtitle(state.filters)}
    state={<span className="ssis-run-state-pills">
      <span className="visually-hidden" role="status">{failing ? operationsStale : filtersWait && operationsText.waitingFilters}</span>
      {!connected ? <StatusPill tone="warning" label="Disconnected" title={operationsText.disconnected(state.label)} />
        : failing ? <HeaderChip documentId={documentId} tone="warning" label={staleLabel(probe?.lastSampleAt ?? Date.now(), Date.now())} name={operationsStale}>{problem}</HeaderChip>
        : <LivePill {...probePillStatus(live, operationsProbe, probeSpec.intervalMs.default)} {...filtersWait ? { filtersWait } : {}} />}
      <StoppingChip state={state} />
    </span>}
    tools={stale && <StaleBadge updatedAt={probe?.lastSampleAt} stale={stale} />} verbs={verbs} attributes={{ 'data-ssis-operations': documentId }}>
    <div ref={page} className="ssis-operations">
      {!end && <div ref={measureCounts} className="ssis-tiles" role="group" aria-label="Operation counts">
        {operationTiles.map((tile, index) => {
          const count = state.counts?.[index]
          const value = count === null || count === undefined ? undefined : formatCount(count)
          const drawn = count != null && value && value.length > countRoom ? compactCount(count) : value
          const clock = readAt?.slice(0, 5)
          const context = tile.lastHours ? clock ? `${tile.lastHours} h to ${clock}` : `Last ${tile.lastHours} hours` : clock ? `As of ${clock}` : 'Now'
          const pressed = tilePressed(state.filters, tile), tone = tile.series === 'failed24h' ? failureTone(count) : {}
          const hint = readAt ? `Read at ${readAt}, before ${state.label} was disconnected` : pressed ? 'Show every status' : `Show only ${tile.label.toLowerCase()} operations`
          return <button key={tile.series} type="button" className="ssis-tile" disabled={!connected} aria-pressed={pressed} aria-label={tileName({ caption: tile.label, value, context, ...tone })}
            title={drawn === value ? hint : `${tile.label}: ${value} · ${hint}`} onMouseDown={preventBlur}
            // A narrow tab's fields are out of sight: what still waits in one is not this press's to apply.
            onClick={() => { if (compact) service.update(documentId, filters => toggleTile(filters, tile)); else updateWithDrafts(filters => toggleTile(filters, tile)) }}>
            <Tile caption={tile.label} value={drawn} context={context} {...tone} />
          </button>
        })}
      </div>}
      {/* One row whether or not the view has stopped, so the focus on the way back stays on it. */}
      {compact ? (!end || back) && <div ref={going} className="ssis-filter-fold">
        {!end && <><StateChipPopover open={!!unfolded} onOpenChange={unfold} tone="info" placement="below" autoFocusOnKeyboard tabCloses triggerButton={{ variant: 'secondary' }} triggerDisabled={!connected}
          triggerAriaLabel={filtersOn ? `Filters, ${filtersOn} on` : 'Filters'}
          triggerContent={<><Icon name="filter" />Filters<span className="chip-count">{filtersOn || ''}</span><Icon name="chevron-down" /></>}
          popoverClassName="ssis-filters-popover" popoverAriaLabel="Filters">{filters}</StateChipPopover>
        <span className="ssis-filter-window" title={windowLabel(state.filters.windowHours)}>{windowLabel(state.filters.windowHours)}</span></>}
        {back}
      </div> : !end && filters}
      {/* Why the view stopped, in place of its tiles, filters and rows. */}
      {end ? <CatalogProblem role="status" message={end.message} code={end.code} onRefresh={() => service.refresh(documentId)} /> : <div className="ssis-operations-grid" ref={menuTarget}
        onPointerDownCapture={event => {
          const row = rowPressed(event), primary = event.button === 0 && !opensMenu(event)
          rowPress.current = row && primary && !workbench.gestures.hasModifier(event) ? { x: event.clientX, y: event.clientY } : undefined
          if (row) service.choosePreview(documentId, primary ? 'click' : 'context')
        }}
        onPointerMoveCapture={event => {
          const from = rowPress.current
          if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) >= gridLimits.dragThreshold) rowPress.current = undefined
        }}
        onPointerCancelCapture={() => { rowPress.current = undefined }}
        onClick={() => {
          if (rowPress.current) service.clickedRow(documentId)
          rowPress.current = undefined
        }}
        // After the grid has selected what the press is on, and before the menu opens.
        onPointerDown={event => { if (opensMenu(event) && !rowPressed(event)) service.cancelPreviewChoice(documentId) }}
        onKeyDownCapture={event => {
          if (['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', ' '].includes(event.key))
            service.choosePreview(documentId, 'keyboard', event.key === ' ' && !workbench.gestures.hasModifier(event) && !!(event.target as Element).closest('[role="grid"]'))
        }}
        onDoubleClick={event => {
        // An execution's row opens its run page; only a row (GridView's own hit test, through its pointer layer), not a header or the area below.
        if (rowPressed(event)) void workbench.commands.execute('ssis.openExecution', { tabId: documentId }, 'toolbar')
      }}>
        {unavailable ? <EmptyState icon="ssis-package" title="Operations are not available" detail={unavailable} />
          : <>
            <LiveGridPane live={handle} probe={operationsProbe} label="Operations" contextMenu={false} sortable={false} widest={operationsWidest} stopped={connected ? undefined : operationsText.disconnected(state.label)} state={service.gridState(documentId)} onGrid={grid => service.attachGrid(documentId, grid)} />
            {problem && !failing && <div className="ssis-operations-empty">{problem}</div>}
            {connected && rows === 0 && <EmptyState className="ssis-operations-empty" icon="ssis-package"
              title={filtersWait ? 'Operations are paused' : isFiltered ? 'No operations match the filters' : `No operations in the ${windowLabel(state.filters.windowHours).toLowerCase()}`}
              detail={filtersWait ? 'The filters apply when you resume.' : emptyDetail(state.filters)}
              actions={filtersWait ? [{ label: 'Resume', run: () => { service.togglePause(documentId); service.focus(documentId, { preventScroll: true }) }, primary: true }] : isFiltered ? [{ label: 'Clear filters', run: () => { clearAll(); service.focus(documentId, { preventScroll: true }) }, primary: true }]
                : [{ label: 'Choose window', run: () => { if (compact) setUnfolded('window'); else focusWindow() } }]} />}
          </>}
      </div>}
    </div>
  </DocumentFrame>
}

// --- Navigation --------------------------------------------------------------------------------------------------------

const runTone = (status: number): StatusTone => executionRunning(status) ? 'running' : statusTone(status) === 'error' ? 'critical' : statusTone(status) === 'warning' ? 'warning' : statusTone(status) === 'muted' ? 'neutral' : 'success'
interface PackageOfRun { readonly folder: string; readonly project: string; readonly package: string }
const pathText = (...parts: readonly string[]) => parts.map(part => displayText(part)).join(' \\ ')

/**
 * Back and Forward, and where the document is: SSISDB, the package (its folder and project as text) and the run. A step
 * before the shown one is a button that goes there, as a new step after it.
 */
function NavBar({ documentId, state, run, compare }: {
  readonly documentId: string; readonly state: SsisOperationsState
  /** The shown run's package, known as soon as the run is stepped to from another of its runs. */
  readonly run?: PackageOfRun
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
      ? run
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

const goneLabel = (error: SsisPlaceError | undefined) => error?.code === 'CATALOG_MISSING' ? 'Catalog missing' : error?.code === 'NOT_SUPPORTED' ? 'Not supported' : 'Not found'
/**
 * A page read's state in the header: reading, gone, not loaded, out of date, or what it shows (`shown`). `problem` is why, for a
 * page that still shows what it read before: there it opens from the state, so the page under it does not move.
 */
function readState(documentId: string, read: SsisRunState | SsisPackageState | SsisCompareState | undefined, connected: boolean, problem: ReactNode, shown?: ReactNode): ReactNode {
  // Without the server nothing is read: a page never read says so rather than that it is on its way.
  if (!read && !connected) return <StatusPill tone="warning" label="Disconnected" />
  if (!read || (read.loading && !read.model)) return <StatusPill tone="running" label="Loading" />
  if (read.loading) return <StatusPill tone="running" label="Refreshing" />
  const [tone, label] = read.gone ? ['critical', goneLabel(read.error)] as const : !connected ? ['warning', 'Disconnected'] as const
    : read.error ? read.model && read.loadedAt !== undefined ? ['warning', staleLabel(read.loadedAt, read.loadedAt)] as const : ['warning', 'Not loaded'] as const : []
  if (!tone) return shown
  return read.model ? <ProblemChip documentId={documentId} tone={tone} label={label}>{problem}</ProblemChip>
    : <StatusPill tone={tone} label={label} title={read.gone || connected ? read.error?.message : undefined} />
}
/** A page's problem in its header, said when it comes: the words are the state's, the popover's why and what to do. */
function ProblemChip({ documentId, tone, label, children }: { readonly documentId: string; readonly tone: 'warning' | 'critical'; readonly label: string; readonly children: ReactNode }) {
  return <>
    <span className="visually-hidden" role="status">{label}</span>
    <HeaderChip documentId={documentId} tone={tone} label={label} name="Why this page is out of date">{children}</HeaderChip>
  </>
}
/** Why a page has nothing (or old rows) to show, with Retry where a second read may get past it and Back or Close where it cannot. */
function ReadProblem({ error, gone, connected, server, context, onRetry, onBack, onClose, centered = false }: {
  readonly error?: SsisPlaceError; readonly gone: boolean; readonly connected: boolean; readonly server: string; readonly context: string; readonly onRetry: () => void; readonly onBack?: () => void; readonly onClose?: () => void; readonly centered?: boolean
}) {
  if (!connected) {
    const message = executionText.disconnected(server)
    return centered ? <CatalogProblem role="status" icon="plug" copy={false} message={message} actions={[]} /> : <p className="ssis-properties-note" role="status">{message}</p>
  }
  if (!error) return null
  const actions: ErrorAction[] = gone ? (onBack ? [{ label: 'Back', run: onBack }] : onClose ? [{ label: 'Close', run: onClose }] : []) : error.retryable ? [{ label: 'Retry', run: onRetry }] : []
  const message = error.code === 'CATALOG_MISSING' ? executionText.noCatalog : error.message
  // A status in both places: the page is built again on every return to its tab, with a failure the person already met.
  if (centered) return <CatalogProblem message={message} code={error.code} details={error.details} context={context} role="status" actions={actions} />
  return <InlineError message={message} code={error.code} details={error.details} context={context} actions={actions} role="status" />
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

/** The task the messages are narrowed to, after the chips so that none of them moves; taken off, the focus on it goes to the
 *  run's views, not nowhere. */
function TaskTag({ task, disabled, onRemove }: { readonly task: string; readonly disabled: boolean; readonly onRemove: () => void }) {
  const tag = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const own = tag.current, bar = own?.parentElement
    return () => { if (own && windows.activeElement() === own) bar?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus() }
  }, [])
  return <ChipTag buttonRef={tag} label={`Task: ${displayText(task)}`} title="Show every task's messages" disabled={disabled} onRemove={onRemove} />
}

type DisplayMessage = SsisExecutionMessage & { readonly sourceTypeText?: string }

/** The selected message whole, beside the grid: the grid's row shows one line, and a real message is often a paragraph. */
function MessagePane({ message, onShowErrors }: { readonly message?: DisplayMessage; readonly onShowErrors?: () => void }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => setCopied(false), [message])
  if (!message) return <section className="ssis-message-pane" aria-label="Message">
    <EmptyState icon="output" title="No message selected" detail="Select a message to read it whole." />
  </section>
  const icon = eventIcon(message.type)
  const sourceType = message.sourceTypeText ?? sourceTypeLabel(message.sourceType)
  const meta = [message.source && displayText(message.source), message.path && displayText(message.path), sourceType, message.code !== undefined && message.code !== null ? `Code ${message.code}` : ''].filter(Boolean).join(' · ')
  const copy = () => { void window.varia.writeClipboardText(message.message).then(result => setCopied(result.ok), () => setCopied(false)) }
  return <section className="ssis-message-pane" aria-label="Message">
    <div className="ssis-message-head" data-tone={messageTone(message.type)}>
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
    {last && <button type="button" className="ssis-tool" disabled={!connected} onClick={() => open(last.id)} title={`Open execution ${last.id}`}>Last execution<Icon name="arrow-right" /></button>}
  </>
  const problemProps = { error: read?.error, gone: !!read?.gone, connected, server: state.label, context: `Reading ${place.package}'s runs on ${state.label}`,
    onRetry: () => operations.refreshPlace(documentId), onBack: canGoBack(state.trail) ? () => operations.step(documentId, -1) : undefined, onClose: () => void commands.execute('file.close', { tabId: documentId }, 'toolbar') }
  const problem = <ReadProblem {...problemProps} />
  const body = <div className="ssis-page" data-ssis-page="package">
    {!model && (connected && (!read || read.loading) && !read?.error ? <Skeleton rows={6} label={`Reading ${place.package}'s runs`} /> : <ReadProblem {...problemProps} centered />)}
    {model && <>
      <PackageRunHistory runs={charted} now={model.now} packageName={place.package} onOpen={connected ? open : undefined} unavailable={executionText.runsOffline(state.label)} onCompare={connected ? compareRuns : undefined}
        selected={activeRow === undefined ? undefined : model.runs[activeRow]?.id} countControl={<RunsShown id={`ssis-runs-shown-${documentId}`} value={choice} all={model.runs.length}
          onChange={value => void settings.update({ 'integrationServices.runHistoryRuns': value })} />} />
      <div className="ssis-fill-grid">
        <GrownGrid table={tableOf(model, () => runsTable(model.runs))} label="Runs" preset="page" filterable widest={runsWidest} empty={operationsText.noRuns(place.package)} suggestedName={`${place.package}-Runs`}
          state={read!.grid} onActiveRow={setActiveRow} onActivateRow={row => { const run = model.runs[row]; if (!run || !connected) return false; open(run.id); return true }} />
      </div>
      {model.truncated && <p className="ssis-properties-note" role="status">Showing the newest {model.runs.length.toLocaleString('en-US')} runs; older ones are left out.</p>}
    </>}
  </div>
  return <DocumentFrame id={`ssis-operations-${documentId}`} title={place.package} subtitle={pathText(place.folder, place.project)} state={readState(documentId, read, connected, problem)}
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

/** A run whose answer names no data flows has none; the same list each time, so its table is made once. */
const noDataFlows: NonNullable<SsisExecutionModel['dataFlows']> = []

/** The run a document last showed whole, kept on the page while a run beside it is read. */
interface HeldRun { readonly place: SsisExecutionPlace; readonly read: SsisRunState; readonly model: SsisExecutionModel }
/** What the user stepped from: the control that takes the focus on the page the step leads to. */
type StepFrom = Exclude<SsisStepFrom, 'rows'>
/** Presses of an arrow while the run at `key` was read, whose own answer names the run they lead to. */
interface StepsAhead { readonly key: string; readonly from: 'older' | 'newer'; readonly count: number }
/** What outlives a run page: the run it showed, a step on its way and those after it. */
interface RunSteps { held?: HeldRun; from?: StepFrom; ahead?: StepsAhead }

/** A control of a run's page as the next run's page has it too: its kind and its words, without the counts, which differ. */
interface Twin { readonly selector: string; readonly words: string }
const twinKinds = ['[role="grid"]', '[role="tab"]', '.ssis-history-bar', '.ssis-task', '.chip', '.ssis-run-section-toggle', '.ssis-message-text', '.ssis-tool']
function twinWords(element: Element): string {
  if (element.matches('.ssis-history-bar')) return ''
  // The run history's heading counts the runs, so a section is known by its class.
  if (element.matches('.ssis-run-section-toggle')) return element.closest('.ssis-run-section')?.className ?? ''
  const label = element.getAttribute('aria-label')
  if (label) return element.matches('[role="grid"]') ? label.split(',')[0]! : label
  return [...element.childNodes].filter(node => !(node instanceof Element && node.matches('.chip-count, .ssis-task-runs'))).map(node => node.textContent).join('').trim()
}
function twinOf(element: Element): Twin | undefined {
  const selector = twinKinds.find(kind => element.closest(kind))
  return selector ? { selector, words: twinWords(element.closest(selector)!) } : undefined
}
/** The control's twin on `page`; a page without one gives the focus to its rows, or to the view that has none. */
function findTwin(page: HTMLElement, twin: Twin): HTMLElement | null {
  const same = twin.selector === '.ssis-history-bar' ? page.querySelector<HTMLElement>('.ssis-history-bar[aria-current]')
    : [...page.querySelectorAll<HTMLElement>(twin.selector)].find(element => twinWords(element) === twin.words && !element.matches(':disabled'))
  return same ?? page.querySelector<HTMLElement>('[role="grid"]') ?? page.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
}
/** Focus with nowhere to go for a moment: on the document, not on the page's body, until what takes it is drawn. */
function parkFocus(root: HTMLElement | null | undefined): void {
  if (!root || root.ownerDocument.activeElement === root) return
  root.tabIndex = -1
  root.addEventListener('blur', () => root.removeAttribute('tabindex'), { once: true })
  root.focus({ preventScroll: true })
}
/**
 * Keeps the focus of a run's page for the page of the run stepped to (Back, Forward, a bar of the run history): the page it
 * is in is replaced, or waits dimmed and inert while the next is read, and either would drop it.
 */
function KeepFocus({ held, keep }: { readonly held: boolean; readonly keep: (twin: Twin) => void }) {
  const kept = useRef(keep)
  kept.current = keep
  const take = useCallback(() => {
    const active = windows.activeElement(), root = active?.closest('.ssis-run')?.closest<HTMLElement>('.ssis-document')
    if (!active || !root) return
    kept.current(twinOf(active) ?? { selector: '[role="grid"]', words: '' })
    parkFocus(root)
  }, [])
  useLayoutEffect(() => { if (held) take() }, [held, take])
  useLayoutEffect(() => take, [take])
  return null
}

/**
 * The messages' grid, live or read. One takes the other's place under a run that stays (its live updates begin, stop or end
 * with the run): a focus among the messages goes to the grid that comes, not nowhere. Keyed by which it is.
 */
function MessagesGrid({ moving, children }: { readonly moving: RefObject<boolean>; readonly children: ReactNode }) {
  const own = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = own.current!, messages = node.parentElement!, root = messages.closest<HTMLElement>('.ssis-document')
    if (moving.current && root && focusLost(root)) node.querySelector<HTMLElement>('[role="grid"]')?.focus({ preventScroll: true })
    moving.current = false
    return () => {
      if (!messages.contains(windows.activeElement())) return
      moving.current = true
      parkFocus(root)
    }
  }, [moving])
  return <div ref={own} className="ssis-fill-grid">{children}</div>
}

/** Whether what had the focus went with the last page: it is on the body, on the document or on a control now off, or still
 *  in the document `source` the step here was made in, shown in another group. */
function focusLost(root: HTMLElement, source?: string): boolean {
  const active = root.ownerDocument.activeElement
  return !active || active === root.ownerDocument.body || active === root || (root.contains(active) && active.matches(':disabled'))
    || (!!source && !!active.closest('.ssis-document')?.querySelector(`[data-ssis-operations="${CSS.escape(source)}"]`))
}
/**
 * A page led to (Back, Forward, Open, a crumb, a bar of the run history) takes the focus the page before it had: on its rows,
 * else on its first control, once it is read. A step from another document (a run's own tab leads to others) brings its focus
 * the same way (`arrival`). It comes after the pages, so a run's page led to from another run's has taken the focus already,
 * on the same control.
 */
function StepFocus({ root, documentId, place, shadowed, arrival }: {
  readonly root: HTMLElement; readonly documentId: string; readonly place: SsisPlace; readonly shadowed: boolean; readonly arrival?: SsisArrival
}) {
  const { operations, ssisPlaces } = useWorkbench()
  const handle = place.kind === 'list' ? operations.handle(documentId) : undefined
  const live = useSyncExternalStore(handle?.subscribe ?? noSubscribe, handle?.getSnapshot ?? noLiveSnapshot, handle?.getSnapshot ?? noLiveSnapshot)
  // The document drawn anew (its tab shown again) leaves the focus to what showed it.
  const step = useRef<{ key: string; lost: boolean; arrival?: SsisArrival }>({ key: place.key, lost: false })
  useLayoutEffect(() => {
    if (step.current.key !== place.key || (arrival && step.current.arrival !== arrival)) step.current = { key: place.key, lost: focusLost(root, arrival?.source), arrival }
    if (!step.current.lost || !focusLost(root, arrival?.source)) {
      step.current.lost = false
      operations.arrived(documentId)
      return
    }
    const read = ssisPlaces.get(place.key), probe = live.probes[operationsProbe]?.state
    const reading = operations.connected(documentId) && !shadowed && (handle
      ? live.status !== 'ended' && probe !== 'unavailable' && probe !== 'failing' && !handle.table(operationsProbe, 0)
      : !read || (read.loading && !read.model))
    const target = reading ? null : root.querySelector<HTMLElement>('[role="grid"]') ?? root.querySelector<HTMLElement>(firstWorkingControl)
    // A page never read before its server went has neither until it is back.
    if (!target) {
      parkFocus(root)
      if (root.ownerDocument.activeElement === root) operations.held(documentId)
      return
    }
    step.current.lost = false
    target.focus({ preventScroll: true })
    operations.arrived(documentId)
  })
  // One not taken before its tab was left is not taken when the tab is shown again.
  useLayoutEffect(() => () => operations.arrived(documentId), [operations, documentId])
  return null
}

/** The runs beside one; `unread` is the side only its own read can tell. */
interface RunNeighbours { readonly older?: number; readonly newer?: number; readonly unread?: 'older' | 'newer' }
/** The runs before and after one as another run's read knows them: in its list, or itself for the run after it. That read
 *  ends at the run after it and, in a full list, at its oldest run. */
function runNeighbours(model: SsisExecutionModel, id: number): RunNeighbours | undefined {
  const own = model.overview.id
  if (id === model.newer) return { older: own, unread: 'newer' }
  const at = model.runs.findIndex(run => run.id === id)
  if (at < 0) return id === own ? { newer: model.newer } : undefined
  const oldest = id !== own && at === model.runs.length - 1 && model.runs.length >= ssisLimits.executionRuns
  return { older: model.runs[at + 1]?.id, newer: id === own ? model.newer : model.runs[at - 1]?.id, ...oldest ? { unread: 'older' } : {} }
}
/** Whether what `kept` says still holds beside `read`: read on the same connection, or there is none to read it anew on. */
function readTogether(kept: SsisRunState | SsisPackageState, read: SsisRunState | SsisPackageState | undefined, connected: boolean): boolean {
  return read ? kept.connectionId === read.connectionId && kept.generation === read.generation : !connected
}
/** The kept run, when it is of the package `id` ran and still holds beside that one's read. */
function heldFor(steps: RunSteps, id: number, read: SsisRunState | undefined, connected: boolean): HeldRun | undefined {
  const held = steps.held
  return held && readTogether(held.read, read, connected) && runNeighbours(held.model, id) ? held : undefined
}

/**
 * Older run and Newer run, icons with their words in the tooltip: the header's room goes to which run this is. Always
 * focusable (aria-disabled at either end, while nothing is known and, for the reason in `unavailable`, without the server the
 * next run is read from), so a run can be stepped to with Enter after Enter; a held Enter steps once. While the run `id` is
 * read, an arrow to a run only its answer names is on, and `onAhead` keeps its presses; with no run known beside it (a first
 * read, or one again from nothing as its server is back: `neighbours` undefined) both wait, and one of them that has the focus keeps it.
 */
function StepButtons({ id: here, reading, packageName, neighbours, unavailable, onStep, onAhead, olderRef, newerRef }: {
  readonly id: number; readonly reading: boolean; readonly packageName: string; readonly neighbours?: RunNeighbours; readonly unavailable?: string
  readonly onStep: (id: number, from: StepFrom) => void; readonly onAhead: (from: 'older' | 'newer') => void
  readonly olderRef: RefObject<HTMLButtonElement | null>; readonly newerRef: RefObject<HTMLButtonElement | null>
}) {
  const { older, newer, unread } = neighbours ?? {}
  useLayoutEffect(() => {
    const buttons = [olderRef.current, newerRef.current], root = buttons[0]?.closest<HTMLElement>('.ssis-document')
    return () => {
      if (buttons.includes(windows.activeElement() as HTMLButtonElement)) parkFocus(root)
    }
  }, [olderRef, newerRef])
  const button = (from: 'older' | 'newer', id: number | undefined, title: string) => {
    const ahead = unread === from && reading, off = !!unavailable || (id === undefined && !ahead)
    const words = !neighbours ? reading ? `Reading execution ${here}` : `Execution ${here} was not read, so the runs beside it are not known` : unread !== from ? title : reading ? `Reading execution ${here}` : `Execution ${here} was not read, so the run ${from === 'older' ? 'before' : 'after'} it is not known`
    return <button key={from} ref={from === 'older' ? olderRef : newerRef} type="button" className="ssis-tool ssis-step"
      aria-label={from === 'older' ? 'Older run' : 'Newer run'} title={id === undefined && unread !== from ? words : unavailable ?? words} aria-disabled={off || undefined}
      onClick={() => { if (off) return; if (id === undefined) onAhead(from); else onStep(id, from) }}><Icon name={from === 'older' ? 'arrow-left' : 'arrow-right'} /></button>
  }
  return <span className="ssis-steps" role="group" aria-label="Step through runs" {...freshEnterOnly}>
    {button('older', older, older === undefined ? 'No earlier run' : `Older run: execution ${older}, the run of ${packageName} before this one`)}
    {button('newer', newer, newer === undefined ? 'No later run' : `Newer run: execution ${newer}, the run of ${packageName} after this one`)}
  </span>
}

/** The facts every run has, with the room their values usually take: before the run is read each is a dash there. */
const factRoom = { Started: '0000-00-00 00:00:00 +00:00', Duration: '00:00:00 (usual 00:00:00)', Tasks: '0 of 0', Errors: '00', Warnings: '00', Caller: 'DOMAIN\\account' } as const
const factOf = (label: keyof typeof factRoom, value: string, title?: string): Fact => ({ label, value, reserve: factRoom[label], ...title === undefined ? {} : { title } })
const awaitedFacts = (Object.keys(factRoom) as (keyof typeof factRoom)[]).map(label => factOf(label, '—'))
/** What the monitor gives the run it previews: the verbs act on the run, whatever the list beside it has selected. */
interface Previewed {
  /** Where the run stands against the list ("Not in current results"). */
  readonly note?: string
  /** Whether the list, whose header shows the stops on their way, is out of sight. */
  readonly alone: boolean
  readonly act: (command: CommandId) => void
  readonly open: () => void
  readonly close: () => void
}
/** The end of a preview's heading: where the run stands against the list, and Close at the pane's top right. */
function PreviewEnd({ previewed, locked }: { readonly previewed: Previewed; readonly locked: boolean }) {
  return <>
    {previewed.note && <span className="field-note ssis-preview-note" title={previewed.note}>{previewed.note}</span>}
    <button type="button" className="icon-button ssis-preview-close" aria-label="Close preview" title="Close preview" disabled={locked} onClick={previewed.close}><Icon name="close" /></button>
  </>
}

/**
 * One run on one screen (the page scrolls as one only when the messages would be under their least height): its facts; what
 * failed and its first error; this run against the package's recent runs over the task timeline (a task filters the messages); then
 * Messages, every message of the chosen SSIS events in a core grid filling the rest with the selected message whole beside
 * it, or Details, the run's details and the parameters it used. The chips, the task and the view are this step's, so Back
 * shows the page as it was left. Stepping to another run of the package keeps the one shown, dimmed, until the next is read.
 */
function RunPage({ documentId, state, place: here, steps, previewed }: {
  readonly documentId: string; readonly state: SsisOperationsState; readonly place: SsisExecutionPlace; readonly steps: RefObject<RunSteps>; readonly previewed?: Previewed
}) {
  const { operations, ssisPlaces, ssisExecute, ssisDbBridge, commands, documents, settings } = useWorkbench()
  const preview = state.preview?.key === here.key
  const frame = preview ? `ssis-preview-${documentId}` : `ssis-operations-${documentId}`
  const values = useServiceSnapshot(settings).values
  const next = ssisPlaces.run(here.key)
  const connected = operations.connected(documentId)
  const canNavigate = operations.canNavigate(documentId)
  const runsOffline = connected ? undefined : executionText.runsOffline(state.label)
  const model = next?.model
  const execHandle = operations.executionHandle(documentId)
  const [selection, setSelection] = useState<{ readonly key: string; readonly row: number | undefined } | undefined>(undefined)
  const [liveGrid, setLiveGrid] = useState<LiveGrid | undefined>(undefined)
  const [liveMessage, setLiveMessage] = useState<DisplayMessage | undefined>(undefined)
  const set = (change: { readonly types?: readonly number[] | null; readonly source?: string | null }) => operations.setRunFilters(documentId, change)
  const open = (executionId: number, from: StepFrom) => {
    steps.current.from = from
    if (operations.go(documentId, { kind: 'execution', executionId }, from) !== documentId) steps.current.from = undefined
  }
  const older = useRef<HTMLButtonElement>(null), newer = useRef<HTMLButtonElement>(null), page = useRef<HTMLDivElement>(null), runTabsRef = useRef<HTMLDivElement>(null), focusMessages = useRef(false)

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

  const overlay = state.liveExecution?.executionId === here.executionId ? state.liveExecution : undefined
  const ownModel = useMemo<SsisExecutionModel | undefined>(() => {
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
  // While the next run is read, the one stepped from stays: the page neither blanks nor moves, and the step can be repeated.
  const known = preview ? undefined : heldFor(steps.current, here.executionId, next, connected)
  const held = !ownModel && connected && next?.loading ? known : undefined
  const place = held?.place ?? here, read = held?.read ?? next, effectiveModel = held?.model ?? ownModel
  useLayoutEffect(() => { if (ownModel && next) steps.current.held = { place: here, read: next, model: ownModel } }, [steps, here, next, ownModel])
  // A step from the preview, a bar of the run history or anywhere in the page lands on a page without that control: its twin
  // here takes the focus, unless the user has gone elsewhere since.
  const twin = useRef<Twin | undefined>(undefined)
  useLayoutEffect(() => {
    const led = state.arrival?.from, from = steps.current.from ?? (led === 'rows' ? undefined : led), kept: Twin | undefined = from === 'history' ? { selector: '.ssis-history-bar', words: '' } : twin.current
    if ((!from && !kept) || preview) return
    const header = from === 'older' || from === 'newer'
    if (!header && (held || (!ownModel && next?.loading))) return
    // A run that cannot be read, with none known beside it, has nothing of this: its first button that works takes the focus.
    const target = !effectiveModel && !known ? null : from === 'older' ? older.current : from === 'newer' ? newer.current : (page.current && kept ? findTwin(page.current, kept) : null) ?? older.current
    if (!target && next?.loading) return
    steps.current.from = twin.current = undefined
    const root = target?.closest<HTMLElement>('.ssis-document')
    if (root && focusLost(root, state.arrival?.source)) target!.focus({ preventScroll: true })
  })
  // An arrow pressed on while this run was read steps on from it; any other step, or a run not read, ends that.
  const stepAhead = (from: 'older' | 'newer') => {
    const { ahead } = steps.current
    steps.current.ahead = { key: here.key, from, count: ahead?.key === here.key && ahead.from === from ? ahead.count + 1 : 1 }
  }
  useLayoutEffect(() => {
    const { ahead } = steps.current
    if (!ahead || preview || (ahead.key === here.key && !ownModel && next?.loading)) return
    steps.current.ahead = undefined
    const id = ahead.key === here.key && ownModel ? runNeighbours(ownModel, here.executionId)?.[ahead.from] : undefined
    if (id === undefined || !connected) return
    open(id, ahead.from)
    const key = operations.place(documentId)?.key
    if (ahead.count > 1 && key && key !== here.key) steps.current.ahead = { key, from: ahead.from, count: ahead.count - 1 }
  })

  // A run stepped from while it streams keeps the messages it streamed: those of its page's own read may be long out of date.
  const messagesLive = held ? operations.leftHandle(documentId, held.place.key) : execHandle
  const execLive = useSyncExternalStore(messagesLive?.subscribe ?? noSubscribe, messagesLive?.getSnapshot ?? noLiveSnapshot, messagesLive?.getSnapshot ?? noLiveSnapshot)
  const moving = useRef(false)
  const taskRows = useMemo(() => effectiveModel ? timeline(effectiveModel) : [], [effectiveModel])
  const streamEnded = !held && (state.failedStreamKey === place.key || (!!execHandle && execLive.status === 'ended'))
  const isLive = !held && !!execHandle && !streamEnded
  // A transferred, paused stream has no message table until Resume. Keep the snapshot readable.
  const streaming = held ? messagesLive : isLive ? execHandle : undefined
  const pausedSnapshot = !!streaming && execLive.pausedBy === 'user' && !streaming.table(executionLiveProbe, 0)
  const liveMessages = streaming && !pausedSnapshot ? streaming : undefined
  const localMessages = useMemo(
    () => !liveMessages && effectiveModel ? filterRunMessages(effectiveModel.messages, place.types, place.source) : undefined,
    [liveMessages, effectiveModel?.messages, place.types, place.source]
  )
  const messages = localMessages && tableOf(localMessages, () => messagesTable(localMessages))
  const flowList = effectiveModel?.dataFlows ?? noDataFlows
  const dataFlows = useMemo(() => dataFlowsTable(flowList), [flowList])
  const parameters = useMemo(() => effectiveModel ? parametersTable(effectiveModel.parameters) : undefined, [effectiveModel?.parameters])
  // A run seen open keeps its live controls, greyed, once it has ended: the header does not lay out again under the pointer.
  const live = useRef<string | undefined>(undefined)
  // Before the first read of a run chosen in the list, its row says what runs, and whether it does.
  const listed = !effectiveModel && state.selected?.id === here.executionId ? state.selected : undefined
  if (listed ? listed.status !== undefined && executionRunning(listed.status) : effectiveModel && !held && (isLive || executionRunning(effectiveModel.overview.status))) live.current = here.key
  const wasLive = live.current === here.key
  const locked = !!state.confirm, still = !connected || locked
  const paused = previewed ? execLive.pausedBy === 'user' : operations.paused(documentId)
  // A preview's verbs are the page's, each saying for itself whether it can act on this run.
  const own = (command: CommandId, disabled: boolean) => previewed ? { disabled, run: () => previewed.act(command) } : {}
  const verbs: Verb[] = [
    ...previewed ? [{ command: 'ssis.openExecution' as const, args: { tabId: documentId }, label: 'Open', disabled: still, run: previewed.open }] : [],
    ...state.fixedExecutionId ? [] : [
      { command: 'ssis.openRunTab' as const, args: { tabId: documentId }, label: 'Open in tab', ...own('ssis.openRunTab', still) },
      { command: 'ssis.openRunBeside' as const, args: { tabId: documentId }, label: 'Open beside', ...own('ssis.openRunBeside', still) }
    ],
    ...wasLive ? [{ command: 'ssis.stopOperation' as const, args: { tabId: documentId }, label: 'Stop Operation', emphasis: 'danger' as const, ...own('ssis.stopOperation', !operations.stoppable(documentId, true)) }] : [],
    ...wasLive ? [{ command: 'ssis.pauseOperations' as const, args: { tabId: documentId }, label: paused ? 'Resume' : 'Pause', labelSaysState: true, ...own('ssis.pauseOperations', locked || !operations.pausable(documentId, true)) }] : [],
    { command: 'ssis.refreshOperations', args: { tabId: documentId }, label: 'Refresh', ...own('ssis.refreshOperations', still || !!next?.loading) }
  ]
  const previewEnd = previewed && <PreviewEnd previewed={previewed} locked={locked} />
  const problemProps = { error: next?.error, gone: !!next?.gone, connected, server: state.label, context: `Reading execution ${here.executionId} on ${state.label}`,
    onRetry: () => operations.refreshPlace(documentId), onBack: !preview && canGoBack(state.trail) ? () => operations.step(documentId, -1) : undefined, onClose: !preview ? () => void commands.execute('file.close', { tabId: documentId }, 'toolbar') : undefined }
  const problem = <ReadProblem {...problemProps} />
  const attributes = { 'data-ssis-operations': documentId, 'data-ssis-run': wasLive ? 'live' : 'done', ...held ? { 'data-ssis-reading': '' } : {} }
  const stepButtons = (packageName: string, neighbours?: RunNeighbours) =>
    <StepButtons key="steps" id={here.executionId} reading={!ownModel && !!next?.loading} packageName={packageName} neighbours={neighbours} unavailable={runsOffline} onStep={open} onAhead={stepAhead} olderRef={older} newerRef={newer} />
  const runTools = (packageName: string, steps: ReactNode, actions?: { readonly rerun: () => void; readonly openInStudio: () => void }) => <>
    {wasLive && <select key="interval" className="ssis-interval-select" aria-label="Live update interval" disabled={!isLive} value={state.executionIntervalMs}
      onChange={event => operations.setExecutionInterval(documentId, Number(event.target.value))}>
      {executionIntervals.map(ms => <option key={ms} value={ms}>{`${ms / 1000} s`}</option>)}
    </select>}
    <button key="rerun" type="button" className="ssis-tool" disabled={!actions || !connected || !!held || !!read?.error || read?.loading} title={`Re-run ${packageName} with this run's settings`} onClick={actions?.rerun}><Icon name="play" />Re-run…</button>
    <button key="studio" type="button" className="ssis-tool" disabled={!actions || !!held} title={`Open ${packageName} in SSIS Studio with Execution #${here.executionId} Heat Map overlay`} onClick={actions?.openInStudio}>
      <Icon name="ssis-package" />Open in SSIS Studio
    </button>
    {steps}
  </>
  const focusMessagesGrid = useCallback(() => {
    const root = page.current
    const grid = root?.querySelector<HTMLElement>('.ssis-run-messages [role="grid"]')
    if (!root || !grid) return false
    focusMessages.current = false
    const viewRect = root.getBoundingClientRect()
    const box = grid.getBoundingClientRect()
    const inView = box.height > 0 && box.top >= viewRect.top - 1 && (box.bottom <= viewRect.bottom + 1 || (box.height > viewRect.height && box.top <= viewRect.top + 1))
    if (!inView) grid.scrollIntoView?.({ block: 'nearest' })
    grid.focus({ preventScroll: true })
    return true
  }, [])
  const currentView = place.view ?? 'messages'
  const emptyLocalMessages = !liveMessages && localMessages?.length === 0
  useEffect(() => {
    if (!focusMessages.current) return
    if (currentView !== 'messages') { focusMessages.current = false; return }
    if (focusMessagesGrid()) return
    if (emptyLocalMessages) focusMessages.current = false
  })
  useEffect(() => { focusMessages.current = false }, [place.key, currentView])
  if (!effectiveModel) {
    const body = <div className="ssis-page" data-ssis-page="execution">
      {connected && (!read || read.loading) && !next?.error ? <Skeleton rows={8} label={`Reading execution ${place.executionId}`} /> : <ReadProblem {...problemProps} centered />}
    </div>
    // The header a read run has, with what is not known yet off or a dash, so its arrival moves nothing. A run that cannot be read still
    // leads to the ones beside it, from the button that led here.
    const expected = listed?.expectedExecution, packageName = known?.model.overview.package ?? expected?.package ?? 'the package'
    return <DocumentFrame id={frame} title={`Execution ${here.executionId}`} state={<>{readState(documentId, next, connected, problem)}{previewEnd}</>} verbs={verbs} body={body} attributes={attributes}
      subtitle={expected && pathText(expected.folder, expected.project, expected.package)} facts={awaitedFacts} tools={runTools(packageName, stepButtons(packageName, known && runNeighbours(known.model, here.executionId)))} />
  }
  const { overview } = effectiveModel
  const usual = usualSeconds(effectiveModel.runs, overview.id)
  const duration = durationText(executionSeconds(overview))
  const environment = overview.environment ? `${overview.environmentFolder ?? '.'}\\${overview.environment}` : ''
  const errors = sum(effectiveModel, runCountTypes.errors), warnings = sum(effectiveModel, runCountTypes.warnings)
  const totalTasks = taskRows.length
  const completedTasks = taskRows.filter(row => row.left !== undefined && !row.running).length
  const totalRows = overlay ? overlay.totalRows : flowList.reduce((acc, item) => acc + item.rowsSent, 0)
  const facts: Fact[] = [
    factOf('Started', ssisTime(overview.started ?? overview.created) || '—'),
    factOf('Duration', (duration || '—') + (usual !== undefined && duration ? ` (usual ${durationText(usual)})` : '')),
    factOf('Tasks', totalTasks > 0 ? `${completedTasks} of ${totalTasks}` : '—'),
    factOf('Errors', errors.toLocaleString('en-US')), factOf('Warnings', warnings.toLocaleString('en-US')),
    factOf('Caller', displayText(overview.caller), overview.caller),
    // Only some runs have these: last, where they move no other fact as the run is read.
    ...totalRows > 0 ? [{ label: 'Rows', value: formatCount(totalRows) }] : [],
    ...environment ? [{ label: 'Environment', value: displayText(environment), title: environment }] : []
  ]
  const rerun = () => {
    if (!state.connectionId || !connected || held || read?.error || read?.loading) return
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
  const tools = runTools(overview.package, stepButtons(overview.package, runNeighbours(effectiveModel, here.executionId) ?? {}), { rerun, openInStudio: () => openInStudio() })
  const history = historyOf(effectiveModel)
  const historyTitle = (name?: string) => runHistoryTitle(effectiveModel.runs.filter(run => run.id !== overview.id).length, effectiveModel.newer !== undefined, name)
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
  const pinned = effectiveModel.firstError ?? (!effectiveModel.truncated && read?.fetchedTypes === undefined && read?.fetchedSource === undefined ? firstError(effectiveModel.messages) : undefined)
  // A run whose messages are not all here is read again for a filter, so what it has is that filter's.
  const part = read?.fetchedTypes === undefined && read?.fetchedSource === undefined ? undefined : JSON.stringify([read.fetchedTypes, read.fetchedSource])
  const shown = localMessages?.length ?? effectiveModel.messages.length
  const view = place.view ?? 'messages'
  const errorsOnly = place.types?.length === 1 && place.types[0] === 120
  const alreadyErrors = errorsOnly && !place.source && view === 'messages'
  const selected = selection?.key === place.key ? selection.row : undefined
  const message = liveMessages ? liveMessage : (selected === undefined ? undefined : localMessages?.[selected])
  const canFilter = (types: readonly number[] | undefined, source: string | undefined) => connected || (!isLive && canFilterRunLocally(read, types, source))
  const showErrors = () => {
    if (alreadyErrors) {
      focusMessages.current = false
      focusMessagesGrid()
      return
    }
    focusMessages.current = true
    operations.setRunView(documentId, undefined)
    set({ types: [120], source: null })
  }
  const runViews: readonly (undefined | 'dataFlows' | 'details')[] = [undefined, 'dataFlows', 'details']
  const runTabsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const at = view === 'dataFlows' ? 1 : view === 'details' ? 2 : 0, last = runViews.length - 1
    const nextIdx = event.key === 'ArrowRight' ? Math.min(last, at + 1) : event.key === 'ArrowLeft' ? Math.max(0, at - 1) : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined
    if (nextIdx === undefined) return
    event.preventDefault()
    event.stopPropagation()
    operations.setRunView(documentId, runViews[nextIdx])
    runTabsRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[nextIdx]?.focus()
  }
  const status = <StatusPill tone={runTone(overview.status)} label={statusLabel(overview.status)} {...runningNow && !isLive ? { title: executionText.running } : {}} />
  const headerState = <span className="ssis-run-state-pills">
    {held ? <StatusPill tone="running" label="Loading" />
      : streamEnded ? <ProblemChip documentId={documentId} tone="warning" label="Live updates stopped">
        {/* Without the server the page says Disconnected instead: following() forgets the stream that ended. */}
        {!read?.error ? <>
          <p className="ssis-properties-note">{runningNow ? executionText.running : 'Refresh reads what the run logged since.'}</p>
          <div className="ssis-stop-actions"><button type="button" disabled={read?.loading} onClick={() => operations.refreshPlace(documentId)}>Refresh</button></div>
        </> : problem}
      </ProblemChip>
      : isLive ? <>
        {status}
        {read?.error || !connected ? readState(documentId, read, connected, problem) : <LivePill {...probePillStatus(execLive, executionLiveProbe, state.executionIntervalMs)} />}
      </> : readState(documentId, read, connected, problem, status)}
    {(wasLive || state.stopping.length > 0) && (!previewed || previewed.alone) && <StoppingChip state={state} />}
  </span>
  const body = <div key={place.key} ref={page} className="ssis-page ssis-run" data-ssis-page="execution" inert={!!held} aria-busy={held ? true : undefined}>
    <KeepFocus held={!!held} keep={from => { twin.current = from }} />
    {failedRun && <div className="ssis-callout" role="note" data-tone="error">
      <Icon name="error" />
      <span className="ssis-callout-text">
        <b>{failedAt.length ? `Failed at ${nameList(failedAt)}` : statusLabel(overview.status)}</b>{duration && ` after ${duration}`} · {errors.toLocaleString('en-US')} {errors === 1 ? 'error' : 'errors'}{notRun.length > 0 && ` · ${nameList(notRun)} did not run.`}
        {pinned && <span className="ssis-callout-first" title={pinned.message}><span className="ssis-callout-where">First error · {ssisTime(pinned.time)} · {displayText(pinned.source ?? overview.package)}: </span>{displayText(pinned.message)}</span>}
      </span>
      {pinned && <button type="button" className="ssis-tool" disabled={!alreadyErrors && !canFilter([120], undefined)} onClick={showErrors}>Show errors</button>}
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
    <div className="ssis-run-summary">
      <RunSection name={historyTitle()} className="ssis-run-history" expanded={values['integrationServices.runHistoryExpanded']}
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
        <RunHistoryChart history={history} height={96} label={historyTitle(overview.package)} onOpen={connected ? id => open(id, 'history') : undefined} unavailable={runsOffline} />
      </RunSection>
      <RunSection name="Tasks" className="ssis-run-tasks" expanded={values['integrationServices.runTasksExpanded']} onToggle={() => void settings.toggle('integrationServices.runTasksExpanded')}
        folded={tasksFolded}>
        <Timeline all={taskRows} source={place.source}
          onTask={name => { operations.setRunView(documentId, undefined); set({ source: place.source === name ? null : name }) }}
          onOpenInStudio={row => openInStudio({ ...(row.executableGuid ? { taskDtsId: row.executableGuid } : {}), taskPath: row.path, taskName: row.name })} />
        {effectiveModel.tasksTruncated && <p className="ssis-properties-note">Showing the first {effectiveModel.tasks.length.toLocaleString('en-US')} tasks.</p>}
      </RunSection>
    </div>
    <div className="ssis-filter-row ssis-run-messages-bar">
      <div ref={runTabsRef} className="ssis-run-tabs" role="tablist" aria-label="Run view" onKeyDown={runTabsKeyDown}>
        <button type="button" role="tab" className="page-tab" aria-selected={view === 'messages'} tabIndex={view === 'messages' ? 0 : -1} onClick={() => operations.setRunView(documentId, undefined)}><TabLabel text="Messages" /><span className="chip-count">{formatCount(total)}</span></button>
        <button type="button" role="tab" className="page-tab" aria-selected={view === 'dataFlows'} tabIndex={view === 'dataFlows' ? 0 : -1} onClick={() => operations.setRunView(documentId, 'dataFlows')}><TabLabel text="Data Flows" />{flowList.length > 0 && <span className="chip-count">{formatCount(flowList.length)}</span>}</button>
        <button type="button" role="tab" className="page-tab" aria-selected={view === 'details'} tabIndex={view === 'details' ? 0 : -1} onClick={() => operations.setRunView(documentId, 'details')}><TabLabel text="Details" /></button>
      </div>
      {view === 'messages' && <ChipGroup label="Message events" dense scroll>
        <Chip label="All" count={total} pressed={place.types === undefined} disabled={!canFilter(undefined, place.source)} onToggle={() => set({ types: null })} />
        {problems > 0 && <Chip label="Problems" count={problems} icon="warning" pressed={isProblems(place.types)} disabled={!canFilter(isProblems(place.types) ? undefined : problemTypes, place.source)} title="Warnings, errors and failed tasks"
          onToggle={() => set({ types: isProblems(place.types) ? null : problemTypes })} />}
        {counts.map(({ type, count }) => {
          const icon = eventIcon(type)
          return <Chip key={type} label={messageEventName(type)} count={count} {...icon ? { icon } : {}} pressed={place.types?.includes(messageTypeOf(type)) ?? false} disabled={!canFilter(toggleType(place.types, type), place.source)}
            title={`${messageEventName(type)} messages (message type ${type})`} onToggle={() => set({ types: toggleType(place.types, type) ?? null })} />
        })}
      </ChipGroup>}
      {view === 'messages' && place.source && <TaskTag task={place.source} disabled={!canFilter(place.types, undefined)} onRemove={() => set({ source: null })} />}
    </div>
    {view === 'messages' ? <>
      <div className="ssis-run-messages">
        <MessagesGrid key={liveMessages ? 'live' : 'read'} moving={moving}>
          {liveMessages
            ? <LiveGridPane live={liveMessages} probe={executionLiveProbe} table={0} label="Messages" contextMenu={false} sortable={false} widest={messagesWidest} startMost={messagesMost}
                newRowsLabel={count => `${formatCount(count)} new ${count === 1 ? 'message' : 'messages'} · Jump to latest`}
                state={operations.executionGridState(documentId, place.key)} onGrid={setLiveGrid} />
            : <GrownGrid table={messages!} sized={tableOf(effectiveModel.messages, () => messagesTable(effectiveModel.messages))} part={part} label="Messages" preset="page" filterable widest={messagesWidest} startMost={messagesMost}
                empty={total === 0 ? executionText.noMessages : streamEnded && !effectiveModel.messages.length ? executionText.unread : executionText.noMatch}
                suggestedName={`Execution ${overview.id}-Messages`} state={read!.grids.messages} onActiveRow={row => setSelection({ key: place.key, row })} />}
        </MessagesGrid>
        <MessagePane message={message} {...message && message.type !== 120 && pinned && (!errorsOnly || !!place.source) && canFilter([120], undefined) ? { onShowErrors: showErrors } : {}} />
      </div>
      <p className="ssis-properties-note ssis-run-note" role="status">
        {pausedSnapshot ? 'Showing cached messages. Resume to update them.' : streaming
          ? `Streaming live messages (${formatCount(total)} total), newest first.`
          : effectiveModel.truncated ? executionText.truncated(shown) : `${shown.toLocaleString('en-US')} ${shown === 1 ? 'message' : 'messages'}, newest first.`} {executionText.cut}
      </p>
    </> : view === 'dataFlows' ? <div className="ssis-run-dataflows">
      <div className="ssis-fill-grid">
        <GrownGrid table={dataFlows} label="Data flows" preset="page" filterable
          empty="No data flow statistics were recorded for this run. Row counts appear at Verbose logging level (or a custom logging level that captures data statistics)."
          suggestedName={`Execution ${overview.id}-DataFlows`} state={read!.grids.dataFlows} />
      </div>
    </div> : <div className="ssis-run-details">
      <div className="ssis-execution-overview"><FactGrid compact ariaLabel="Details" facts={factItems(overviewRows(overview, usual))} /></div>
      <section className="ssis-run-parameters" aria-label="Parameters used">
        <h3 className="ssis-subsection-title">Parameters used</h3>
        {effectiveModel.parameters.length === 0 ? <p className="ssis-properties-note">The catalog recorded no parameter values for this run.</p>
          : <div className="ssis-fill-grid"><LocalGrid table={parameters!} label="Parameters used" preset="page" filterable suggestedName={`Execution ${overview.id}-Parameters`} state={read!.grids.parameters} /></div>}
      </section>
    </div>}
  </div>
  return <DocumentFrame id={frame} title={`Execution ${here.executionId}`} subtitle={pathText(overview.folder, overview.project, overview.package)}
    state={<>{headerState}{previewEnd}</>} tools={tools} verbs={verbs} facts={facts} body={body} attributes={attributes} />
}

/**
 * A narrow tab's way between the list and the run previewed in its place: above the run, or in the list's filter row. It goes
 * with what it stands by, or once the tab is wide: focus on it goes to what the tab then shows, not nowhere.
 */
function PreviewPicker({ executionId, picking, disabled, onToggle, onLoseFocus, button }: {
  readonly executionId: number; readonly picking: boolean; readonly disabled: boolean; readonly onToggle: () => void; readonly onLoseFocus: () => void; readonly button: RefObject<HTMLButtonElement | null>
}) {
  useLayoutEffect(() => {
    const own = button.current
    return () => { if (own && windows.activeElement() === own) onLoseFocus() }
  }, [onLoseFocus, button])
  const label = picking ? `Return to execution #${executionId}` : 'Choose another execution'
  // The filter row may cut it, so the tooltip has all of it.
  return <button ref={button} type="button" className="ssis-tool ssis-preview-picker" title={picking ? label : undefined} disabled={disabled} aria-expanded={picking} onClick={onToggle}>
    {label}
  </button>
}

/** What the preview's place says while it shows no run, whether or not the list has one selected (Close and Back leave it so). */
function previewPlaceholder({ label, selected }: SsisOperationsState, connected: boolean): { readonly title: string; readonly detail: string } {
  if (!connected) return { title: 'No preview open', detail: `Connect to ${label} again to preview its executions.` }
  if (selected?.type !== undefined && selected.type !== executionOperationType) return { title: 'Nothing to preview', detail: executionText.notExecution(selected.id) }
  return { title: 'No preview open', detail: 'Click an execution, or press Space on the selected one, to preview its messages, tasks and details here.' }
}

function OwnedPreview({ documentId, executionId, previewed, locked, connected, onFocus }: {
  readonly documentId: string; readonly executionId: number; readonly previewed: Previewed; readonly locked: boolean; readonly connected: boolean; readonly onFocus: () => void
}) {
  return <DocumentFrame id={`ssis-preview-${documentId}`} title={`Execution ${executionId}`} attributes={{ 'data-ssis-operations': documentId, 'data-ssis-run': 'done' }}
    state={<PreviewEnd previewed={previewed} locked={locked} />}
    verbs={[{ command: 'ssis.openRunTab', args: { tabId: documentId }, label: 'Focus run', disabled: !connected || locked, run: onFocus }]}
    body={<div className="ssis-page"><p className="ssis-properties-note">This execution is open in its own tab.</p></div>} />
}

function PreviewDetail({ executionId, onFocus, onLoseFocus, children }: {
  readonly executionId: number; readonly onFocus: () => void; readonly onLoseFocus: () => void; readonly children: ReactNode
}) {
  const section = useRef<HTMLElement>(null)
  // Record focus loss before React detaches the preview section so Monitor restores focus once the list is unhidden.
  useLayoutEffect(() => {
    const node = section.current
    return () => { if (node?.contains(windows.activeElement())) onLoseFocus() }
  }, [onLoseFocus])
  return <section ref={section} className="ssis-monitor-detail" aria-label={`Preview of execution ${executionId}`}
    onPointerDownCapture={onFocus} onFocusCapture={onFocus}>
    {children}
  </section>
}

/** One Operations list and one transient detail, never a history step for each arrow key. */
function Monitor({ state, steps }: { readonly state: SsisOperationsState; readonly steps: RefObject<RunSteps> }) {
  const { operations, commands, documents } = useWorkbench()
  const { id, preview } = state
  const picker = !!state.listShown
  const root = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  useLayoutEffect(() => {
    const node = root.current
    if (!node) return
    const resize = () => { if (node.clientWidth > 0) setCompact(node.clientWidth < 1040) }
    resize()
    return observeResize(node, resize).dispose
  }, [])
  const owned = operations.shadowed(id)
  // A run open in its own tab must not replace the list in a narrow group (for example after Open beside).
  const shownPreview = !compact || !owned ? preview : undefined
  const showingRun = !!shownPreview && compact && !picker
  useLayoutEffect(() => {
    if (compact && preview && !state.confirm) operations.focusPreview(id, showingRun, false)
  }, [operations, id, compact, showingRun, preview?.key, state.confirm])
  // The list stays when the run's own tab closes: the user may be working in it, and the picker then offers the run.
  useLayoutEffect(() => { if (compact && owned) operations.showList(id, true) }, [operations, id, compact, owned, preview?.key])
  // Restore focus in the layout phase after DOM deletions and attribute updates commit, so the list is already visible and not inert.
  const restoreFocus = useRef(false)
  const loseFocus = useCallback(() => { restoreFocus.current = true }, [])
  useLayoutEffect(() => {
    if (!restoreFocus.current) return
    restoreFocus.current = false
    if (documents.getSnapshot().activeId === id) operations.focus(id, { preventScroll: true })
  }, [operations, documents, id, compact, owned, showingRun, shownPreview?.key])
  // The preview takes the list's place, and the focus the hidden list would lose goes to the way back to it.
  const rowsRef = useRef<HTMLDivElement>(null), pickerRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (showingRun && rowsRef.current?.contains(rowsRef.current.ownerDocument.activeElement)) pickerRef.current?.focus({ preventScroll: true })
  }, [showingRun])
  const focus = (detail: boolean) => operations.focusPreview(id, detail, !compact)
  const way = compact && shownPreview && <PreviewPicker key={picker ? 'back' : 'list'} button={pickerRef} executionId={shownPreview.executionId} picking={picker} disabled={!!state.confirm} onToggle={() => operations.showList(id, !picker)} onLoseFocus={loseFocus} />
  const list = <ListPage documentId={id} state={state} compact={compact} back={picker && way} />
  const act = (command: CommandId) => {
    if (!preview || state.confirm || operations.get(id)?.preview?.key !== preview.key) return
    focus(true)
    // Focus may synchronously change the preview or restore list focus. Never send a preview verb to the row.
    if (operations.get(id)?.confirm || operations.actionPlace(id)?.key !== preview.key) return
    void commands.execute(command, { tabId: id }, 'toolbar')
  }
  const previewed: Previewed | undefined = shownPreview && {
    note: operations.previewNote(id), alone: showingRun, act, open: () => operations.go(id, shownPreview),
    close: () => { operations.closePreview(id); operations.focus(id, { preventScroll: true }) }
  }
  // All Executions keeps the preview's place from the start: the row pressed first stays under the pointer for a second press.
  const pane = !!shownPreview || (!compact && state.preset === 'executions' && !operations.ended(id))
  // A narrow tab shows the preview in place of its rows, so the second press of a double-click lands on the preview: it
  // opens the run the first press chose, and never reaches whatever took the row's place.
  const pressed = useRef(false), swallow = useRef(false)
  const mouseDown = (event: MouseEvent<HTMLDivElement>) => {
    swallow.current = false
    const target = event.target as Element
    if (event.detail < 2) { pressed.current = event.button === 0 && !!rowsRef.current?.contains(target) && rowPressed(event); return }
    if (!pressed.current || event.button !== 0 || !root.current?.contains(target) || target.closest('.ssis-monitor-list')) return
    event.preventDefault()
    event.stopPropagation()
    swallow.current = true
    pressed.current = false
    const run = operations.get(id)?.preview
    if (run) operations.go(id, run)
  }
  const swallowClick = (event: MouseEvent<HTMLDivElement>) => {
    // Only that press's own click: one from the keyboard comes with no press before it, where the page stays as it was.
    if (!swallow.current || event.detail === 0) return
    swallow.current = false
    event.preventDefault()
    event.stopPropagation()
  }
  return <div ref={root} className="ssis-monitor" data-preview={pane} data-picker={picker} data-compact={compact}
    onMouseDownCapture={mouseDown} onClickCapture={swallowClick} onWheelCapture={() => operations.protect(id)} onKeyDownCapture={() => operations.protect(id)}
    onPointerDownCapture={() => operations.protect(id)}>
    {!picker && way}
    <div className="ssis-monitor-body">
      <div ref={rowsRef} className="ssis-monitor-list" inert={showingRun} onFocusCapture={() => focus(false)} onPointerDownCapture={() => focus(false)}>
        {list}
      </div>
      {pane && !preview && <section className="ssis-monitor-detail" aria-label="Execution preview">
        <EmptyState icon="ssis-package" {...previewPlaceholder(state, operations.connected(id))} />
      </section>}
      {/* Keyed, so the focus on Focus run is not lost either when the run's own tab closes and its page takes the placeholder's place. */}
      {shownPreview && previewed && <PreviewDetail key={owned ? 'owned' : 'run'} executionId={shownPreview.executionId} onFocus={() => focus(true)} onLoseFocus={loseFocus}>
        {owned ? <OwnedPreview documentId={id} executionId={shownPreview.executionId} previewed={previewed} locked={!!state.confirm} connected={operations.connected(id)} onFocus={() => act('ssis.openRunTab')} />
          : <RunPage key={shownPreview.key} documentId={id} state={state} place={shownPreview} steps={steps} previewed={previewed} />}
      </PreviewDetail>}
    </div>
  </div>
}

// --- The compare page ----------------------------------------------------------------------------------------------------

function ComparePage({ documentId, state, place }: { readonly documentId: string; readonly state: SsisOperationsState; readonly place: SsisComparePlace }) {
  const { operations, ssisPlaces, ssisDbBridge, commands } = useWorkbench()
  const read = ssisPlaces.compare(place.key)
  const connected = operations.connected(documentId)
  const models = read?.model
  const verbs: Verb[] = useMemo(() => [{ command: 'ssis.refreshOperations', args: { tabId: documentId }, label: 'Refresh' }], [documentId])
  const handleRefresh = useCallback(() => { operations.refreshPlace(documentId) }, [operations, documentId])
  const handleSwap = useCallback(() => { operations.swapCompare(documentId) }, [operations, documentId])
  const handleOpenExecution = useCallback((id: number) => { operations.go(documentId, { kind: 'execution', executionId: id }) }, [operations, documentId])
  const handleOpenInStudio = useCallback((target: Parameters<typeof ssisDbBridge.openInStudio>[0]) => { void ssisDbBridge.openInStudio(target) }, [ssisDbBridge])
  const handleBack = useMemo(() => canGoBack(state.trail) ? () => operations.step(documentId, -1) : undefined, [state.trail, operations, documentId])
  const handleClose = useCallback(() => { void commands.execute('file.close', { tabId: documentId }, 'toolbar') }, [commands, documentId])

  const problemProps = { error: read?.error, gone: !!read?.gone, connected, server: state.label,
    context: `Comparing executions ${place.leftExecutionId} and ${place.rightExecutionId} on ${state.label}`, onRetry: handleRefresh, onBack: handleBack, onClose: handleClose }
  const problem = <ReadProblem {...problemProps} />
  if (!models) {
    const body = <div className="ssis-page ssis-compare-page" data-ssis-page="compare">
      {connected && (!read || read.loading) && !read?.error ? <Skeleton rows={8} label={`Comparing execution ${place.leftExecutionId} and execution ${place.rightExecutionId}`} /> : <ReadProblem {...problemProps} centered />}
    </div>
    return <DocumentFrame
      id={`ssis-operations-${documentId}`}
      title={`Compare #${place.leftExecutionId} vs #${place.rightExecutionId}`}
      state={readState(documentId, read, connected, problem)}
      verbs={verbs}
      body={body}
      attributes={{ 'data-ssis-operations': documentId }}
    />
  }

  const body = <div className="ssis-page ssis-compare-page" data-ssis-page="compare">
    <SsisExecutionCompare
      leftModel={models.left}
      rightModel={models.right}
      connectionId={state.connectionId}
      serverLabel={state.label}
      grids={read?.grids}
      onSwap={handleSwap}
      onOpenExecution={handleOpenExecution}
      onOpenInStudio={handleOpenInStudio}
    />
  </div>

  return <DocumentFrame
    id={`ssis-operations-${documentId}`}
    title={`Compare #${place.leftExecutionId} vs #${place.rightExecutionId}`}
    subtitle={pathText(models.right.overview.folder, models.right.overview.project, models.right.overview.package)}
    state={readState(documentId, read, connected, problem)}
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
  // In state, so the Stop question is drawn once there is a document to anchor it to.
  const [root, setRoot] = useState<HTMLDivElement | null>(null), steps = useRef<RunSteps>({})
  // The last package shown and its runs, so a run stepped or opened to from there has its whole path at once.
  const packageOf = useRef<{ readonly read: SsisRunState | SsisPackageState; readonly where: PackageOfRun; readonly holds: (id: number) => boolean } | undefined>(undefined)
  const place: SsisPlace | undefined = state?.trail.places[state.trail.at]
  const listed = place?.kind === 'list' && !state?.preview
  useEffect(() => { if (listed) steps.current = {} }, [listed])
  if (!state || !place) return <EmptyState className="workspace-empty" icon="ssis-package" title={operationsTitle} detail="This document has closed." />
  const read = place.kind === 'execution' ? workbench.ssisPlaces.run(place.key) : place.kind === 'package' ? workbench.ssisPlaces.package(place.key) : undefined
  if (place.kind === 'execution' && read?.model) {
    const model = read.model as SsisExecutionModel, { folder, project, package: name } = model.overview
    packageOf.current = { read, where: { folder, project, package: name }, holds: id => !!runNeighbours(model, id) }
  } else if (place.kind === 'package' && read?.model) {
    const runs = read.model.runs
    packageOf.current = { read, where: place, holds: id => runs.some(run => run.id === id) }
  }
  const from = packageOf.current
  const run = place.kind === 'execution' && from && readTogether(from.read, read, service.connected(documentId)) && from.holds(place.executionId) ? from.where : undefined
  const compare = place.kind === 'compare' ? workbench.ssisPlaces.compare(place.key)?.model : undefined
  // The mouse's back (3) and forward (4) buttons walk the history, as in a browser (gestures ssis.mouseBack, ssis.mouseForward).
  const mouseUp = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 3 && event.button !== 4) return
    event.preventDefault()
    void workbench.commands.execute(event.button === 3 ? 'ssis.goBack' : 'ssis.goForward', { tabId: documentId }, 'toolbar')
  }
  return <div ref={setRoot} className="ssis-document" data-ssis-place={place.kind} onMouseUp={mouseUp}>
    <NavBar documentId={documentId} state={state} run={run} compare={compare} />
    {place.kind === 'list' ? <Monitor state={state} steps={steps} />
      : place.kind === 'package' ? <PackagePage key={place.key} documentId={documentId} state={state} place={place} />
      : place.kind === 'compare' ? <ComparePage key={place.key} documentId={documentId} state={state} place={place} />
      : shadowed ? <DocumentFrame id={`ssis-operations-${documentId}`} title={`Execution ${place.executionId}`}
        attributes={{ 'data-ssis-operations': documentId }}>
        <p>This execution is open in its own tab.</p>
        <button type="button" className="ssis-tool" disabled={!service.connected(documentId)} onClick={() => service.go(documentId, place)}>Focus run</button>
      </DocumentFrame>
      : <RunPage key="run" documentId={documentId} state={state} place={place} steps={steps} />}
    {root && <StepFocus root={root} documentId={documentId} place={place} shadowed={shadowed} arrival={state.arrival} />}
    {root && <StopQuestion state={state} root={root} />}
  </div>
}
