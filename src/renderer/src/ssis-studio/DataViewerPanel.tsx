// Calm Pro Interactive Live Data Viewer Panel hosted in PackageDesignerTab (PR 7B).
// Renders live streamed Data Flow rows in Varia's virtualized GridView via DataViewerGrid,
// with Pause/Resume/Next Buffer/Detach backpressure controls, a Find box over the grid (Ctrl+F via KeybindingService),
// Transpose toggle, and dedicated Main-process Export IPC (CSV/TSV/JSON, asked in a popover with the sensitive-data notice).
// Zero inline <svg>, zero Unicode arrow glyphs (tests/icons.test.ts), zero raw HTML DOM sinks (tests/grid-lint.test.ts).
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  dataViewerIsLive,
  ssisDataViewerExportFormats,
  ssisDataViewerLimits,
  ssisDataViewerStates,
  ssisTerminalSpanStatuses,
  type SsisDataViewerAction,
  type SsisDataViewerAttachSpec,
  type SsisDataViewerColumn,
  type SsisDataViewerExportFormat,
  type SsisDataViewerExportResult,
  type SsisExecutionStatus
} from '../../../shared/ssis-studio/execution'
import { windowOf, windows } from '../core/windows'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import ReservedLabel from '../kit/ReservedLabel'
import ResizableDock from '../kit/ResizableDock'
import SearchField from '../kit/SearchField'
import Segmented from '../kit/Segmented'
import StateChipPopover from '../kit/StateChipPopover'
import type { DockLayoutControl } from './layout/useFlexPanes'
import Icon from '../Icon'
import { runStatusChip, type RunStatusChip } from './run-status-labels'
import ToolbarOverflow, { overflowFigure, overflowItem, overflowLabel, overflowText } from './ToolbarOverflow'
import DataViewerGrid, { maxDataViewerMatches, type DataViewerRow } from './DataViewerGrid'

export interface SsisLiveDataViewerState {
  readonly runId: string
  readonly viewerId: string
  readonly taskId: string
  readonly pathId: string
  readonly pathName: string
  readonly state: string
  readonly iterationIndex: number
  readonly columns: readonly SsisDataViewerColumn[]
  readonly rows: readonly DataViewerRow[]
  readonly totalRowsSeen: number
  readonly rowsSampled: number
  readonly truncatedCells: number
  readonly optimizedOutCount: number
  readonly columnsTruncated: boolean
  readonly rowsCapped: boolean
  readonly bytesCapped: boolean
  /** Rows of the sample that could not be read, so they are missing from `rows`. */
  readonly omittedRows: number
  readonly paused: boolean
  readonly endOfRowset: boolean
  readonly lastSeq: number
}

export interface DataViewerPanelProps {
  readonly open: boolean
  readonly packageId?: string
  readonly packageName: string
  readonly runId?: string
  readonly executionActive: boolean
  /** The state of the run `runId`. */
  readonly runStatus?: SsisExecutionStatus
  readonly attachedSpecs: readonly SsisDataViewerAttachSpec[]
  readonly liveViewers: Readonly<Record<string, SsisLiveDataViewerState>>
  readonly onControl: (runId: string, viewerId: string, action: SsisDataViewerAction) => Promise<void>
  readonly onExport: (options: {
    readonly runId: string
    readonly viewerId: string
    readonly format: SsisDataViewerExportFormat
    readonly transposed: boolean
    readonly headerColumn?: number
    readonly suggestedName: string
    readonly rowOrder?: readonly number[]
  }) => Promise<SsisDataViewerExportResult | null>
  readonly onDetachAttachedSpec?: (pathId: string) => void
  readonly onClose: () => void
  readonly dockLayout?: DockLayoutControl
}

const exportFormats = ssisDataViewerExportFormats.map(format => ({ value: format, label: format.toUpperCase() }))
const controlFailures: Record<SsisDataViewerAction, string> = { pause: 'pause', resume: 'resume', stepBuffer: 'read the next buffer of', detach: 'detach' }
const matchCount = (shown: number, count: number) => `${shown.toLocaleString()} of ${count.toLocaleString()}`
/** The widest count of matches, whose room the Find box keeps, so nothing in it moves while a search is typed. */
const widestMatchCount = [matchCount(maxDataViewerMatches, maxDataViewerMatches)]
const exportPopoverClass = 'ssis-dv-export-popover'

/** `ended`: how the viewer's run ended, which is then the viewer's state too. A path that ends before its run has finished. */
export function viewerStatusBadge(state: string, paused: boolean, ended?: SsisExecutionStatus): RunStatusChip {
  if (state === 'detached') return { label: 'Detached', tone: 'neutral', icon: 'debug-disconnect' }
  if (ended) return runStatusChip(ended)
  // Its Data Flow failed or was stopped, and the run has not ended yet or goes on without it.
  if (state === 'released') return { label: 'Ended', tone: 'neutral', icon: 'circle-slash' }
  if (state === 'completed') return { label: 'Finished', tone: 'ok', icon: 'pass' }
  if (state === 'paused' || paused) return { label: 'Paused', tone: 'warn', icon: 'debug-pause' }
  if (state === 'stepping') return { label: 'Stepping', tone: 'info', icon: 'arrow-right' }
  if (state === 'streaming') return { label: 'Streaming', tone: 'accent', icon: 'eye' }
  return { label: 'Ready', tone: 'neutral', icon: 'eye' }
}

/** Filters component-tombstoned live viewers out of the raw slice without allocating when nothing is hidden. */
export function filterTombstonedLiveViewers<T extends { readonly runId: string }>(
  raw: Readonly<Record<string, T>> | undefined,
  tombstones: ReadonlySet<string>
): Readonly<Record<string, T>> {
  if (!raw) return {}
  if (tombstones.size === 0) return raw
  let filtered: Record<string, T> | undefined
  for (const [vid, viewer] of Object.entries(raw)) {
    if (tombstones.has(`${viewer.runId}:${vid}`)) {
      if (!filtered) {
        filtered = {}
        for (const [k, v] of Object.entries(raw)) {
          if (k === vid) break
          filtered[k] = v
        }
      }
    } else if (filtered) {
      filtered[vid] = viewer
    }
  }
  return filtered ?? raw
}

/** Drops component-level viewer tombstone entries belonging to prior runs once a new runId is active. */
export function pruneStaleRunViewerTombstones(
  closedTombstones: Set<string>,
  scrubbedLiveKeys: Set<string>,
  runId: string | undefined
): void {
  if (!runId) return
  const prefix = `${runId}:`
  for (const key of [...closedTombstones]) if (!key.startsWith(prefix)) closedTombstones.delete(key)
  for (const key of [...scrubbedLiveKeys]) if (!key.startsWith(prefix)) scrubbedLiveKeys.delete(key)
}

/** Records live-scrubbed viewers (permanent for the run) and attached viewers (reversible on active reopen) on panel close. */
export function recordClosedViewerTombstones(
  closedTombstones: Set<string>,
  scrubbedLiveKeys: Set<string>,
  liveViewers: Readonly<Record<string, { readonly runId: string }>> | undefined,
  runId: string | undefined,
  attachedViewers: readonly Pick<SsisDataViewerAttachSpec, 'viewerId'>[]
): void {
  for (const [vid, viewer] of Object.entries(liveViewers ?? {})) {
    const key = `${viewer.runId}:${vid}`
    closedTombstones.add(key)
    scrubbedLiveKeys.add(key)
  }
  if (runId) {
    for (const spec of attachedViewers) closedTombstones.add(`${runId}:${spec.viewerId}`)
  }
}

/** Re-allows non-scrubbed viewers for the current active run when the user reopens the Data Viewers panel. */
export function clearReopenedViewerTombstones(
  closedTombstones: Set<string>,
  scrubbedLiveKeys: ReadonlySet<string>,
  execStatus: SsisExecutionStatus,
  runId: string | undefined
): boolean {
  const isActive = execStatus === 'starting' || execStatus === 'paused' || execStatus === 'running'
  if (!isActive || !runId) return false
  const prefix = `${runId}:`
  for (const key of [...closedTombstones]) {
    if (key.startsWith(prefix) && !scrubbedLiveKeys.has(key)) closedTombstones.delete(key)
  }
  return true
}

/** Every word the badge can show: it keeps the width of the longest, so a run neither moves nor folds the buttons beside it. */
const allViewerLabels = [...new Set([
  ...ssisDataViewerStates.map(state => viewerStatusBadge(state, false).label),
  ...ssisTerminalSpanStatuses.map(ended => viewerStatusBadge('released', false, ended).label)
])]

/** What the sample leaves out, for the line under the grid. */
export function viewerSampleNote(live: SsisLiveDataViewerState): string | undefined {
  const stripParts: string[] = []
  if (live.optimizedOutCount > 0) {
    stripParts.push(`${live.optimizedOutCount} optimized-out unused ${live.optimizedOutCount === 1 ? 'column' : 'columns'} hidden by SSIS engine.`)
  }
  if (live.columnsTruncated) {
    stripParts.push(`Showing first ${ssisDataViewerLimits.maxColumns} columns.`)
  }
  if (live.omittedRows) {
    stripParts.push(`${live.omittedRows.toLocaleString()} ${live.omittedRows === 1 ? 'row' : 'rows'} could not be shown and ${live.omittedRows === 1 ? 'is' : 'are'} missing here and from exports.`)
  }
  const kept = live.rows.length + live.omittedRows, more = live.totalRowsSeen > kept
  // A path of exactly the limit's rows is capped too, but nothing is left out of it.
  if (live.bytesCapped || (live.rowsCapped && (more || live.state !== 'completed'))) {
    stripParts.push(`Showing the first ${kept.toLocaleString()}${more ? ` of ${live.totalRowsSeen.toLocaleString()}` : ''} rows${live.bytesCapped ? ', all that fit in the 32 MiB viewer limit' : ''}.`)
  }
  return stripParts.length > 0 ? stripParts.join(' ') : undefined
}

/** Asked on the Export button, above it: the rows stay where they are and in view. */
function ExportQuestion({ anchor, pathName, format, transposed, onFormat, onExport, onCancel, onFocusLost }: {
  readonly anchor: () => HTMLElement | null
  readonly pathName: string
  readonly format: SsisDataViewerExportFormat
  readonly transposed: boolean
  readonly onFormat: (format: SsisDataViewerExportFormat) => void
  readonly onExport: () => void
  readonly onCancel: () => void
  /** It went with the focus still in it: exported, or its viewer or rows are gone. */
  readonly onFocusLost: () => void
}) {
  const id = useId(), focusLost = useRef(onFocusLost)
  focusLost.current = onFocusLost
  useLayoutEffect(() => () => {
    if (windows.activeElement()?.closest(`.${exportPopoverClass}`)) focusLost.current()
  }, [])
  return <StateChipPopover open anchor={anchor} tone="warning" placement="above" align="end" autoFocusPopover onOpenChange={next => { if (!next) onCancel() }}
    popoverClassName={exportPopoverClass} popoverRole="alertdialog" popoverAriaLabel="Export Data Viewer rows" popoverAriaDescribedBy={`${id}-notice`}>
    {dismiss => <div className="ssis-dv-export">
      <Icon name="warning" className="state-chip-popover-icon" />
      <p id={`${id}-notice`}>
        <strong>Sensitive Data Notice:</strong> Buffered Data Viewer rows from <code>{pathName}</code> may contain sensitive pipeline data (PII, tokens, or business secrets). Export writes plaintext {format.toUpperCase()}{transposed ? ' (transposed)' : ''} to disk.
      </p>
      <div className="ssis-dv-export-actions">
        <Segmented id={`${id}-format`} label="Data Viewer export format" value={format} segments={exportFormats} onChange={next => onFormat(next as SsisDataViewerExportFormat)} />
        <button type="button" className="ui-button primary" onClick={onExport}>
          <Icon name="export" />
          <span>Choose File &amp; Export</span>
        </button>
        <button type="button" className="ui-button" data-control-variant="secondary" data-autofocus="" onClick={dismiss}>
          <span>Cancel</span>
        </button>
      </div>
    </div>}
  </StateChipPopover>
}

export default function DataViewerPanel({
  open,
  packageId,
  packageName,
  runId,
  executionActive,
  runStatus,
  attachedSpecs,
  liveViewers,
  onControl,
  onExport,
  onDetachAttachedSpec,
  onClose,
  dockLayout
}: DataViewerPanelProps) {
  const notifications = useOptionalWorkbench()?.notifications
  const viewerEntries = useMemo(() => {
    const byId = new Map<string, { readonly viewerId: string; readonly pathId: string; readonly pathName: string; readonly live?: SsisLiveDataViewerState }>()
    for (const spec of attachedSpecs) {
      byId.set(spec.viewerId, {
        viewerId: spec.viewerId,
        pathId: spec.pathId,
        pathName: spec.pathName,
        live: liveViewers[spec.viewerId]
      })
    }
    for (const live of Object.values(liveViewers)) {
      if (!byId.has(live.viewerId)) {
        byId.set(live.viewerId, {
          viewerId: live.viewerId,
          pathId: live.pathId,
          pathName: live.pathName,
          live
        })
      }
    }
    return [...byId.values()]
  }, [attachedSpecs, liveViewers])

  const [selectedViewerId, setSelectedViewerId] = useState<string>('')
  const [transposed, setTransposed] = useState(false)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findMatchIndex, setFindMatchIndex] = useState(0)
  const [findMatchCount, setFindMatchCount] = useState(0)
  const [findCaseSensitive, setFindCaseSensitive] = useState(false)
  const [exportFormat, setExportFormat] = useState<SsisDataViewerExportFormat>('csv')
  const [exportConfirmViewerId, setExportConfirmViewerId] = useState<string | null>(null)
  const [exportBusy, setExportBusy] = useState(false)
  const [controlBusy, setControlBusy] = useState(false)

  const currentOrderRef = useRef<readonly number[] | undefined>(undefined)
  const activeViewerIdRef = useRef<string | undefined>(undefined)
  const barRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const exportRef = useRef<HTMLButtonElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const findRafRef = useRef<number | null>(null)
  const findRafViewRef = useRef<(Window & typeof globalThis) | null>(null)

  const activeEntry = useMemo(() => {
    if (selectedViewerId) {
      const hit = viewerEntries.find(e => e.viewerId === selectedViewerId)
      if (hit) return hit
    }
    return viewerEntries[0]
  }, [viewerEntries, selectedViewerId])

  activeViewerIdRef.current = activeEntry?.viewerId

  useEffect(() => {
    if (activeEntry && activeEntry.viewerId !== selectedViewerId) {
      setSelectedViewerId(activeEntry.viewerId)
    }
  }, [activeEntry, selectedViewerId])

  useEffect(() => {
    currentOrderRef.current = undefined
    setExportConfirmViewerId(null)
  }, [activeEntry?.viewerId])

  useEffect(() => {
    setFindMatchIndex(0)
  }, [findQuery, findCaseSensitive, activeEntry?.viewerId])

  useEffect(() => () => {
    if (findRafRef.current !== null) {
      findRafViewRef.current?.cancelAnimationFrame?.(findRafRef.current)
      findRafRef.current = null
      findRafViewRef.current = null
    }
  }, [])

  const openAndFocusFind = useCallback(() => {
    setFindOpen(true)
    if (findRafRef.current !== null) {
      findRafViewRef.current?.cancelAnimationFrame?.(findRafRef.current)
      findRafRef.current = null
      findRafViewRef.current = null
    }
    const anchor = findInputRef.current ?? barRef.current
    const view = anchor ? windowOf(anchor) : window
    if (typeof view.requestAnimationFrame === 'function') {
      findRafViewRef.current = view
      findRafRef.current = view.requestAnimationFrame(() => {
        findRafRef.current = null
        findRafViewRef.current = null
        findInputRef.current?.focus()
        findInputRef.current?.select()
      })
    } else {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    }
  }, [])

  const activeLive = activeEntry?.live
  const effectiveRunId = activeLive?.runId ?? runId
  const canControl = !!effectiveRunId && !!activeEntry && executionActive && dataViewerIsLive(activeLive?.state)
  const isPaused = activeLive?.state === 'paused' || activeLive?.paused === true
  const hasBufferedData = !!activeLive && activeLive.columns.length > 0 && activeLive.rows.length > 0
  const exportConfirmOpen = hasBufferedData && exportConfirmViewerId === activeEntry?.viewerId

  // A new run clears the rows: the question does not come back with the next ones.
  useEffect(() => {
    if (!hasBufferedData) setExportConfirmViewerId(null)
  }, [hasBufferedData])

  const focusGrid = useCallback(() => { bodyRef.current?.querySelector<HTMLElement>('[role="grid"]')?.focus({ preventScroll: true }) }, [])
  const closeFind = useCallback(() => {
    // The box goes with the focus in it.
    focusGrid()
    setFindOpen(false)
  }, [focusGrid])
  // Folded, Export is in the More actions menu, whose button then stands in for it.
  const exportAnchor = useCallback(() => exportRef.current?.closest('[data-overflowed]')
    ? barRef.current?.querySelector<HTMLElement>('[data-overflow-trigger] > button') ?? null
    : exportRef.current, [])

  const handleControlAction = useCallback(async (action: SsisDataViewerAction) => {
    if (!effectiveRunId || !activeEntry) return
    const { viewerId, pathName } = activeEntry, key = `ssis:viewer-control:${viewerId}`
    setControlBusy(true)
    notifications?.dismissByKey(key, { silent: true })
    try {
      await onControl(effectiveRunId, viewerId, action)
    } catch (error) {
      notifications?.notify({ key, severity: 'error', message: `Could not ${controlFailures[action]} the Data Viewer on ${pathName}${error instanceof Error ? `: ${error.message}` : '.'}` })
    } finally {
      setControlBusy(false)
    }
  }, [effectiveRunId, activeEntry, onControl, notifications])

  const handleConfirmExport = useCallback(async () => {
    if (!effectiveRunId || !activeEntry || !hasBufferedData || exportConfirmViewerId !== activeEntry.viewerId) return
    const { viewerId, pathName } = activeEntry, key = `ssis:viewer-export:${viewerId}`
    setExportBusy(true)
    setExportConfirmViewerId(null)
    notifications?.dismissByKey(key, { silent: true })
    try {
      const result = await onExport({
        runId: effectiveRunId,
        viewerId,
        format: exportFormat,
        transposed,
        suggestedName: `${packageName}_${pathName}`,
        ...(currentOrderRef.current ? { rowOrder: currentOrderRef.current } : {})
      })
      if (result) {
        const capNote = result.capped > 0 ? ` (${result.capped.toLocaleString()} transposed rows beyond cap omitted)` : ''
        notifications?.notify({ key, severity: 'success', message: `Exported ${result.rows.toLocaleString()} ${result.rows === 1 ? 'row' : 'rows'} (${result.format.toUpperCase()}) to ${result.fileName}${capNote}.` })
      }
    } catch (error) {
      notifications?.notify({ key, severity: 'error', message: `Could not export the rows of ${pathName}${error instanceof Error ? `: ${error.message}` : '.'}` })
    } finally {
      setExportBusy(false)
    }
  }, [effectiveRunId, activeEntry, hasBufferedData, exportConfirmViewerId, exportFormat, transposed, packageName, onExport, notifications])

  const handleGridExportRequest = useCallback((order: readonly number[] | undefined) => {
    currentOrderRef.current = order
    setExportConfirmViewerId(activeViewerIdRef.current ?? null)
  }, [])

  const handleOrderChange = useCallback((order: readonly number[] | undefined) => {
    currentOrderRef.current = order
  }, [])

  if (!open) return null

  const badge = viewerStatusBadge(activeLive?.state ?? 'idle', isPaused, activeLive && !executionActive && activeLive.runId === runId ? runStatus : undefined)
  const stripText = activeLive ? viewerSampleNote(activeLive) : undefined

  const displayedMatch = findMatchCount > 0 ? ((findMatchIndex % findMatchCount) + findMatchCount) % findMatchCount + 1 : 0

  return <ResizableDock
    as="section"
    side="bottom"
    className="ssis-dv-panel"
    aria-label="Live Data Viewers"
    label="Resize Live Data Viewers"
    data-testid="ssis-data-viewer-panel"
    storageKey="ssis.pkg.dataViewer"
    defaultSize={310}
    minSize={160}
    maxSize={760}
    minOtherSize={160}
    maxShare={0.72}
    size={dockLayout?.size}
    effectiveMin={dockLayout?.effectiveMin}
    effectiveMax={dockLayout?.effectiveMax}
    onDragPreview={dockLayout?.onDragPreview}
    onSizeChange={dockLayout?.onSizeChange}
    onSizeReset={dockLayout?.onSizeReset}
  >
    {/* Top Header & Viewer Tabs + Backpressure / View / Export Toolbar */}
    <div ref={barRef} className="ssis-dv-bar" role="toolbar" aria-label="Live Data Viewer controls">
      <span className="ssis-dv-title">
        <Icon name="eye" />
        {/* Without a viewer it has the bar to itself. */}
        <strong {...(activeEntry ? overflowLabel(1) : {})}>Data Viewers</strong>
      </span>

      <div className="ssis-dv-tabs" role="tablist" aria-label="Attached Data Viewers">
        {viewerEntries.map(entry => {
          const isSelected = activeEntry?.viewerId === entry.viewerId
          const rowsCount = entry.live?.rows.length ?? 0
          return <button
            key={entry.viewerId}
            type="button"
            role="tab"
            aria-selected={isSelected}
            className={`ssis-sub-tab${isSelected ? ' is-active' : ''}`}
            title={`Data Viewer on path ${entry.pathName}`}
            onClick={() => setSelectedViewerId(entry.viewerId)}
          >
            <span className="ssis-dv-tab-name tab-label" data-label={entry.pathName}>{entry.pathName}</span>
            <span className="ssis-sub-tab-count"><ReservedLabel text={rowsCount.toLocaleString()} options={[ssisDataViewerLimits.maxRowsPerViewer.toLocaleString()]} /></span>
          </button>
        })}
      </div>

      {activeEntry && <>
        <span {...overflowLabel(2)} className="ssis-bar-sep" aria-hidden="true" />

        <span className={`ssis-pill ${badge.tone}`} title={badge.label} role="status" aria-live="polite" data-testid="ssis-dv-status">
          <Icon name={badge.icon} />
          <ReservedLabel text={badge.label} options={allViewerLabels} />
        </span>

        {activeLive && activeLive.iterationIndex > 1 && <span {...overflowFigure} className="ssis-pill info ssis-dv-iteration" title="Loop iteration count">
          Iter #{activeLive.iterationIndex}
        </span>}

        {activeLive && <span {...overflowText} className="ssis-dv-metrics" data-testid="ssis-dv-metrics">
          {activeLive.rows.length.toLocaleString()} shown / {activeLive.totalRowsSeen.toLocaleString()} seen · {activeLive.columns.length} cols
        </span>}

        {/* The counts grow into this space or give way, so the buttons stay where they are while rows arrive. */}
        <div className="ssis-bar-spacer" />
        <span {...overflowLabel(2)} className="ssis-bar-sep" aria-hidden="true" />

        <button
          type="button"
          className={`ui-button ssis-dv-btn ssis-dv-pause${isPaused ? ' primary' : ''}`}
          data-control-variant={isPaused ? undefined : 'secondary'}
          disabled={!canControl || controlBusy}
          title={isPaused ? 'Resume live buffer streaming' : 'Pause Data Flow pipeline at next buffer'}
          aria-label={isPaused ? 'Resume' : 'Pause'}
          onClick={() => { void handleControlAction(isPaused ? 'resume' : 'pause') }}
        >
          <Icon name={isPaused ? 'play' : 'debug-pause'} />
          <span {...overflowLabel(2)}><ReservedLabel text={isPaused ? 'Resume' : 'Pause'} options={['Resume', 'Pause']} /></span>
        </button>

        <button
          type="button"
          {...overflowItem}
          className="ui-button ssis-dv-btn"
          data-control-variant="secondary"
          disabled={!canControl || controlBusy || !isPaused}
          title="Advance exactly one pipeline buffer while paused"
          onClick={() => { void handleControlAction('stepBuffer') }}
        >
          <Icon name="arrow-right" />
          <span>Next Buffer</span>
        </button>

        <button
          type="button"
          {...overflowItem}
          className="ui-button ssis-dv-btn"
          data-control-variant="secondary"
          disabled={controlBusy || (!canControl && !onDetachAttachedSpec)}
          title={canControl ? 'Detach live tap and unblock pipeline immediately' : 'Remove Data Viewer attachment from this path'}
          onClick={() => {
            if (canControl) {
              void handleControlAction('detach')
            } else if (onDetachAttachedSpec) {
              onDetachAttachedSpec(activeEntry.pathId)
            }
          }}
        >
          <Icon name="debug-disconnect" />
          <span>Detach</span>
        </button>

        <span {...overflowLabel(2)} className="ssis-bar-sep" aria-hidden="true" />

        <button
          type="button"
          {...overflowItem}
          className={`ui-button icon-button${findOpen ? ' is-pressed' : ''}`}
          aria-pressed={findOpen}
          title="Find in Data Viewer (Ctrl+F)"
          aria-label="Find in Data Viewer"
          onClick={() => {
            if (findOpen) setFindOpen(false)
            else openAndFocusFind()
          }}
        >
          <Icon name="search" />
        </button>

        <button
          type="button"
          {...overflowItem}
          className={`ui-button ssis-dv-btn${transposed ? ' is-pressed' : ''}`}
          data-control-variant="secondary"
          aria-pressed={transposed}
          title="Transpose rows and columns in GridView"
          onClick={() => setTransposed(v => !v)}
        >
          <Icon name="arrow-swap" />
          <span>Transpose</span>
        </button>

        <button
          ref={exportRef}
          type="button"
          {...overflowItem}
          className="ui-button ssis-dv-btn"
          data-control-variant="secondary"
          aria-haspopup="dialog"
          aria-expanded={exportConfirmOpen}
          disabled={!hasBufferedData || exportBusy}
          title="Export the buffered rows (up to 512 columns and 50,000 rows) to a CSV, TSV or JSON file"
          onClick={() => setExportConfirmViewerId(prev => prev === activeEntry.viewerId ? null : activeEntry.viewerId)}
        >
          <Icon name={exportBusy ? 'loading' : 'export'} spin={exportBusy} />
          <ReservedLabel text={exportBusy ? 'Exporting…' : 'Export'} options={['Exporting…', 'Export']} />
        </button>
      </>}

      {!activeEntry && <div className="ssis-bar-spacer" />}
      <ToolbarOverflow />

      <button
        type="button"
        className="ui-button icon-button"
        title="Close Data Viewers and scrub buffered rows from memory"
        aria-label="Close Data Viewers"
        onClick={onClose}
      >
        <Icon name="close" />
      </button>
    </div>

    {exportConfirmOpen && activeEntry && <ExportQuestion
      anchor={exportAnchor}
      pathName={activeEntry.pathName}
      format={exportFormat}
      transposed={transposed}
      onFormat={setExportFormat}
      onExport={() => { void handleConfirmExport() }}
      onCancel={() => setExportConfirmViewerId(null)}
      onFocusLost={focusGrid}
    />}

    {/* Main GridView Surface */}
    <div ref={bodyRef} className="ssis-dv-body">
      {/* Over the grid's header, at its end (Find button, or Ctrl+F via KeybindingService): no row moves or is hidden. */}
      {findOpen && activeEntry && <div className="ssis-dv-find-bar" role="search" aria-label="Find in Data Viewer">
        <SearchField
          inputRef={findInputRef}
          label="Find in Data Viewer rows"
          placeholder="Find in buffered rows…"
          value={findQuery}
          onChange={setFindQuery}
          onKeyDown={event => {
            if (event.key === 'Enter' && findMatchCount > 0) {
              event.preventDefault()
              setFindMatchIndex(i => (event.shiftKey ? i - 1 : i + 1))
            } else if (event.key === 'Escape' && !findQuery) {
              // With text in it, the box clears itself first.
              event.preventDefault()
              closeFind()
            }
          }}
        >
          <button
            type="button"
            className="ui-button icon-button"
            aria-pressed={findCaseSensitive}
            title="Match Case"
            aria-label="Match Case"
            onClick={() => setFindCaseSensitive(v => !v)}
          >
            <Icon name="case-sensitive" />
          </button>
          <span className="ssis-dv-find-count" role="status" aria-live="polite">
            <ReservedLabel text={!findQuery.trim() ? '' : findMatchCount > 0 ? matchCount(displayedMatch, findMatchCount) : 'No matches'} options={widestMatchCount} />
          </span>
          <button
            type="button"
            className="ui-button icon-button"
            disabled={findMatchCount === 0}
            title="Previous Match (Shift+Enter)"
            aria-label="Previous Match"
            onClick={() => setFindMatchIndex(i => i - 1)}
          >
            <Icon name="chevron-up" />
          </button>
          <button
            type="button"
            className="ui-button icon-button"
            disabled={findMatchCount === 0}
            title="Next Match (Enter)"
            aria-label="Next Match"
            onClick={() => setFindMatchIndex(i => i + 1)}
          >
            <Icon name="chevron-down" />
          </button>
          <button
            type="button"
            className="ui-button icon-button"
            title="Close Find"
            aria-label="Close Find"
            onClick={() => { closeFind(); setFindQuery('') }}
          >
            <Icon name="close" />
          </button>
        </SearchField>
      </div>}
      {activeEntry ? <DataViewerGrid
        key={activeEntry.viewerId}
        packageId={packageId}
        viewerId={activeEntry.viewerId}
        label={`Data Viewer: ${activeEntry.pathName}`}
        columns={activeLive?.columns ?? []}
        rows={activeLive?.rows ?? []}
        truncatedCells={activeLive?.truncatedCells ?? 0}
        transposed={transposed}
        findQuery={findOpen ? findQuery : ''}
        findMatchIndex={findMatchIndex}
        findCaseSensitive={findCaseSensitive}
        emptyMessage={executionActive
          ? `Waiting for rows on path "${activeEntry.pathName}"…`
          : `Data Viewer attached to "${activeEntry.pathName}". Run the package locally to stream live rows here.`}
        stripText={stripText}
        onFindMatchCountChange={setFindMatchCount}
        onOrderChange={handleOrderChange}
        onRequestFind={openAndFocusFind}
        onRequestExport={handleGridExportRequest}
      /> : <div className="ssis-dv-empty">
        <Icon name="eye" />
        <span>Right-click any Data Flow path and choose <strong>Attach Data Viewer</strong> to inspect live rows during Local Run.</span>
      </div>}
    </div>
  </ResizableDock>
}
