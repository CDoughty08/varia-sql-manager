import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { commandDescriptor } from '../../../shared/commands/catalog'
import type { QueryResult } from '../../../shared/contracts'
import { bigQueryPreviewRows } from '../../../shared/bigquery/objects'
import { focusOutput } from '../contributions/output-focus'
import { argsFor, outputTarget } from '../menus/targets'
import { useServiceSelector, useWorkbench } from '../core/WorkbenchContext'
import { useGridSetting } from '../results/useGridSetting'
import { useKeybindingLabel } from '../core/useCommand'
import { withKey } from '../query-context'
import { ResultError, type ResultHandle } from '../results/ResultClient'
import { buildSelectionPlan } from '../results/selection-stats-math'
import { capStripText, entryName, entryNumber, filteredColumns, groupOf, pivotOutOfDate, queryName, setKey, slotOf, targetOfEntry, type EntryKey, type GridSort, type ResultSetEntry } from '../results/ResultsService'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import { resultsFilterSource } from '../results/ColumnFilterPopover'
import { remoteHeader } from '../results/remote-views'
import { compareDetails, compareSources, compareText, type CompareInfo } from '../results/CompareService'
import { highlightText, type SetHighlights } from '../results/HighlightsService'
import ComparisonToolbar from '../results/ComparisonToolbar'
import { pivotStrip, type PivotInfo } from '../results/pivot'
import { cancelingLabel, cancelingTitle, formatBytes, formatCount, incompleteText } from '../results/status'
import { useCanceling } from '../results/use-canceling'
import { gridLimits as g } from './constants'
import { scrollbarSize } from './scrollbar'
import GridShell, { GridErrorBoundary, instanceKey, type GridFunnels, type GridShellApi, type GridShellBusy, type GridSpec, type StripLead } from './GridShell'
import SelectionSummaryBar, { type SelectionSummaryState } from './SelectionSummaryBar'
import { gridOperation, operationNoun } from '../results/operations'
import type { GridView } from './GridView'
import { copyPlan, describeSelection, transposedCopyPlan, type GridSelection } from './selection'
import { diffKeyFlags, type DiffSides } from './diff-gutter'
import { registerGridSource } from './anchor'
import { visibleColumnCount } from './hidden-columns'
import { buildColumnViewLayout, copyPlanForLayout, isDefaultColumnLayout, mapSelectionToDisplay, type ColumnLayoutState, type ColumnViewLayout } from './column-layout'

/** The name a grid's accessible label starts with for a Pivot or a comparison: its own ("Differences: Result 1 → Result 3"),
 *  never "Result N of M" by the number Varia gave it (D8). Undefined for an original result, which keeps "Result N of M". */
export const derivedGridName = (entry: Pick<ResultSetEntry, 'label' | 'number' | 'descriptor'>): string | undefined =>
  entry.descriptor.kind === 'diff' || entry.descriptor.kind === 'pivot' ? entryName(entry) : undefined

export interface ResultGridProps {
  /** Query Results can remain mounted behind another output or in a minimized window. */
  readonly visible?: boolean
  readonly tabId: string
  readonly entry: ResultSetEntry
  /** Result sets in the run, for the grid's name ("Result 2 of 3": the entry's number, of this many). */
  readonly count: number
  /** The grid F6 and the Query Output pane focus first: the one that last had focus. */
  readonly focused: boolean
  readonly budget?: QueryResult['budget']
  /** What the grid shows of its group, for menus and scripts (`data-result-view`): a Table, a Pivot, a comparison, a plan
   *  set; and the group's ordinal (`data-result-group`), which a comparison lacks. */
  readonly view?: 'table' | 'pivot' | 'comparison' | 'plan'
  readonly group?: number
  /** A bare stack's grid (Peek): Pivot, Compare and close are off for it (`data-result-bare`). */
  readonly bare?: boolean
  /** The host shows why the result is incomplete, so the grid's strip does not say it again. */
  readonly incompleteNoted?: boolean
  /** The grid's sort, while it has one: the grid shows its view once it is built. */
  readonly sort?: GridSort
  onFocus(key: EntryKey): void
  /** Whether the set's columns are wider than its grid (it needs a horizontal scroll bar), for sizing the stack to its rows. */
  onWide?(key: EntryKey, wide: boolean, sized: boolean): void
}

/** What a comparison's gutter calls its inputs (the names they were compared under) and the larger one's row count. */
export function diffSidesOf(info: Pick<CompareInfo, 'left' | 'right' | 'leftNumber' | 'rightNumber' | 'leftName' | 'rightName' | 'inputRows'>, sets: readonly Pick<ResultSetEntry, 'key' | 'handle'>[]): DiffSides {
  // Frozen when compared, so closing an input leaves the numbers room; the open inputs answer for an older comparison.
  const rows = (key: EntryKey) => sets.find(set => set.key === key)?.handle.getSnapshot().rowsStored ?? 0
  return { old: info.leftName ?? entryNumber({ number: info.leftNumber }), new: info.rightName ?? entryNumber({ number: info.rightNumber }), rows: Math.max(info.inputRows ?? 0, rows(info.left), rows(info.right)) }
}

const lostText = 'These results are no longer available because the SQL backend stopped.'
export const windowedText = 'This result is windowed in BigQuery: rows are read as you scroll, and sorting and filtering run in BigQuery. Load it into memory to search or pivot it.'
/** A windowed result too large for the result memory free now: Load into memory is not offered until there is room, and
 *  a sample is offered instead. */
export const windowedFullText = 'This result is windowed in BigQuery: rows are read as you scroll. It is too large to load into the result memory free now; load a sample, or close other results to make room.'
/** The same where no sample can be made (a Peek card, a grid of another window). */
export const windowedNoRoomText = 'This result is windowed in BigQuery: rows are read as you scroll. It is too large to load into the result memory free now; close other results to make room.'
/** The strip's normal states, drawn as a description: the result is windowed, or a load, sample or re-run is on its way
 *  (`progress`). The warning color is left for rows that are missing. */
export const plainNote = (note: string | undefined, progress: string | undefined): boolean =>
  note !== undefined && (note === progress || note === windowedText || note === windowedFullText || note === windowedNoRoomText)
/** Whether what a Pivot, a comparison or highlights say is plain facts: nothing was cut, partly read or is out of date. */
export const plainHighlightNote = (o: { readonly pivoted?: Pick<PivotInfo, 'partial' | 'approximate'>; readonly outOfDate: boolean; readonly marked?: Pick<SetHighlights, 'truncated'> }): boolean =>
  !o.marked?.truncated && !(o.pivoted && (o.outOfDate || o.pivoted.partial || o.pivoted.approximate))
/** What runs over a windowed result, as its strip shows it: a load into memory (`loading`), a sample (`sample`) or a re-run
 *  (`rerun`), each with its stopping state, or nothing (''). */
export type LoadingState = '' | 'loading' | 'stopping' | 'sample' | 'sampleStopping' | 'rerun' | 'rerunStopping'
export function loadingState(load: { readonly stopping: boolean; readonly kind?: 'sample' | 'rerun'; readonly pending?: boolean } | undefined): LoadingState {
  if (!load || load.pending) return ''
  if (!load.kind) return load.stopping ? 'stopping' : 'loading'
  return load.stopping ? `${load.kind}Stopping` : load.kind
}
/** What a windowed result's strip offers about loading: Stop while a load, sample or re-run runs; Load into memory only
 *  beside the note that the result is windowed (not beside a truncation, a highlight count or a Stop query); Load sample…
 *  beside the note that it is too large to load now; else nothing. */
export function loadOffer(o: { loading: string; loadable: boolean; other: string | undefined; stopping: boolean; sampleable?: boolean }): 'stop' | 'load' | 'sample' | undefined {
  if (o.loading === 'loading' || o.loading === 'sample' || o.loading === 'rerun') return 'stop'
  if (o.stopping || o.loading) return undefined
  if (o.loadable && o.other === windowedText) return 'load'
  return o.sampleable && o.other === windowedFullText ? 'sample' : undefined
}
/** An expired result's strip from Re-run… until its query runs: neither its estimate nor its cost prompt costs anything. */
export const estimatingText = 'Estimating the query before it runs again in BigQuery…'
/** A load into memory's strip: how many rows it has read of how many, or that it is stopping; a sample's or re-run's, that
 *  it runs in BigQuery or is stopping. */
export function loadingText(loading: string, snapshot: { rowsAvailable: number; rowsExpected?: number; rowsTotal?: number; residence?: string }): string | undefined {
  if (!loading) return undefined
  if (loading === 'stopping') return 'Stopping the load: the result stays windowed in BigQuery.'
  if (loading === 'sample') return 'Loading a sample from BigQuery into a new result…'
  if (loading === 'sampleStopping') return 'Stopping the sample.'
  if (loading === 'rerun') return 'Running the query again in BigQuery: the result is replaced when it finishes.'
  if (loading === 'rerunStopping') return 'Stopping the re-run: the result stays as it was.'
  // Until the result switches (and once it has switched back, refused), its rows are not the load's to count.
  if (snapshot.residence !== 'memory') return 'Loading into memory…'
  const total = snapshot.rowsExpected ?? snapshot.rowsTotal
  return total ? `Loading into memory: ${formatCount(snapshot.rowsAvailable)} of ${formatCount(total)} rows.` : `Loading into memory: ${formatCount(snapshot.rowsAvailable)} rows.`
}

/** Preview Rows read all it ever reads of a longer table: a fact about it, not a warning. */
export const previewCapped = (o: { truncated?: string; rowsStored: number; preview?: boolean }) => !!o.preview && o.truncated === 'rowLimit' && o.rowsStored >= bigQueryPreviewRows

/** Why the grid shows fewer rows than the query read, if it does (B8 strips). */
export function truncationText(o: { truncated?: string; rowsStored: number; rowsRead: number; budget?: QueryResult['budget']; residence?: string; rowsAvailable?: number; bigQuery?: boolean; preview?: boolean }): string | undefined {
  // A windowed BigQuery result keeps no rows here: what it can show is what the grid can read, capped by the rows-kept limit
  // or, past that, by 32-bit row indexes.
  const remote = o.residence === 'remote'
  if (remote && !o.truncated) return undefined
  if (remote && (o.rowsAvailable ?? 0) >= 2_147_483_647) return `Only the first ${formatCount(o.rowsAvailable ?? 0)} of ${formatCount(o.rowsRead)} rows can be shown: a grid reads at most ${formatCount(2_147_483_647)} rows of a result windowed in BigQuery.`
  const shown = `Only the first ${formatCount(remote ? o.rowsAvailable ?? 0 : o.rowsStored)} of ${formatCount(o.rowsRead)} rows are shown`
  if (o.truncated === 'systemMemory') return `${shown} because the computer is low on memory. Execution continued.`
  if (o.truncated === 'queryBudget' || o.truncated === 'globalBudget') {
    // The figure the query stopped at when it did, not today's: the limit can change while the backend runs.
    const bytes = o.budget?.stoppedBytes ?? (o.truncated === 'queryBudget' ? o.budget?.queryBytes : o.budget?.globalBytes)
    return `${shown}: the result memory budget${bytes ? ` (${formatBytes(bytes)})` : ''} is full. Execution continued; close other results to free memory.`
  }
  // Preview Rows stops at its own count, which no option changes, and ran no query. A lower limit is the option's.
  if (previewCapped(o)) return `First ${formatCount(o.rowsStored)} of ${formatCount(o.rowsRead)} rows (Preview Rows reads at most ${formatCount(bigQueryPreviewRows)}).`
  // The one rows-kept limit lives with SQL Server's grid options; a BigQuery result follows it too, so its strip says where.
  if (o.truncated === 'rowLimit') return remote || o.bigQuery
    ? `${shown}: the limit on rows kept per execution was reached (Rows kept per execution, in Tools › Options › Query Results › SQL Server › Results to Grid, applies to BigQuery results too). The query ran in full.`
    : `${shown}: the limit on rows kept per execution was reached (Tools › Options › Query Results › SQL Server › Results to Grid). Execution continued.`
  return undefined
}

/** Whether a truncation strip offers Stop query while the query runs. Past the result budget or low memory the rest of the run
 *  only reads and counts rows nobody asked to lose, so stopping is the way out; the row limit is the user's own cap (off by
 *  default), reached as they asked, so its strip only says so and the toolbar's Cancel stays where it always is. */
export const stopsQuery = (truncated: string | undefined) => truncated === 'queryBudget' || truncated === 'globalBudget' || truncated === 'systemMemory'

/** The sort's keys and filters as a string: a new order, text sort mode or other rows put the grid back at its first row;
 *  the same view built again (once every row is in) keeps its place. */
export const keysOf = (sort: GridSort | undefined) => (sort?.keys.map(key => `${key.column}${key.descending ? 'd' : 'a'}${key.mode}`).join(',') ?? '') + '|' + JSON.stringify(sort?.filters.map(item => item.filter) ?? [])

/**
 * A query's result set in the results grid (GridShell): the set's handle and its sorted views, ResultsService's sort and
 * filters for the header, and the strips (truncation, highlights, compare, pivot, the transposed cap). A live view mounts the same
 * shell with its own source (LiveGridPane).
 */
function ResultGridBody({ visible = true, tabId, entry, count, focused, budget, sort, view, group, bare, incompleteNoted, onFocus, onWide }: ResultGridProps) {
  const workbench = useWorkbench()
  const { results, commands, gridStats, panes, settings, resultsSearch, highlights, compare, pivot, queries, resultVisibility, resultMemory, documents } = workbench
  // The tab's engine: a BigQuery result's strips say where its limits are set.
  const provider = useSyncExternalStore(documents.subscribe, () => documents.get(tabId)?.provider)
  // The query still running that made the rows shown: an estimate runs without results, and a finished run's results stay
  // drawn until its tab's state catches up, so the tab's run must be this result's run and still running.
  const runningId = useSyncExternalStore(queries.subscribe, () => queries.getSnapshot()[tabId]?.running?.queryId)
  const resultsRun = useSyncExternalStore(results.subscribe, () => { const run = results.getSnapshot()[tabId]; return run?.status === 'running' ? run.queryId : undefined })
  const previewed = useSyncExternalStore(results.subscribe, () => !!results.getSnapshot()[tabId]?.preview)
  const running = runningId !== undefined && runningId === resultsRun, canceling = useCanceling(tabId, runningId)
  const gridArgs = { tabId, outputEntry: { key: entry.key, result: entry.handle.key } }
  const current = () => results.currentEntry(tabId, entry.key)?.handle === entry.handle
  const cancelKey = useKeybindingLabel('query.cancel')
  const marked = useSyncExternalStore(highlights.subscribe, () => highlights.getSnapshot()[tabId]?.get(entry.key))
  const compared = useSyncExternalStore(compare.subscribe, () => compare.getSnapshot().info.get(setKey(entry.descriptor)))
  const notices = useSyncExternalStore(compare.subscribe, () => compare.noticeCount(entry))
  // A comparison's inputs, each the entry its link goes to while that exact result is open (else it reads closed), as a
  // string so the grid renders again only when one closes.
  const baselineKeys = useSyncExternalStore(compare.subscribe, () => compare.getSnapshot().baselines.map(b => `${b.generation}:${b.resultId}`).join(','))
  const sourceKeys = useSyncExternalStore(results.subscribe, () => {
    if (!compared) return ''
    const snapshot = results.getSnapshot(), tab = snapshot[tabId]
    return compareSources(tab, slotOf(tab, entry.key)?.sources ?? [], snapshot, (id, set) => compare.hasBaseline(id, set))
      .map(source => source.baseline ? `b:${source.baselineOpen ? '1' : '0'}` : `${source.tabId ?? ''}:${source.entry ?? ''}`).join('|')
  })
  const pivoted = useSyncExternalStore(pivot.subscribe, () => pivot.getSnapshot().info.get(setKey(entry.descriptor)))
  // A group's Pivot whose Table's filters changed since it was built says so first in its strip.
  const outOfDate = useSyncExternalStore(results.subscribe, () => {
    if (!pivoted) return false
    const tab = results.getSnapshot()[tabId], group = groupOf(tab, entry.key)
    return !!tab && group?.pivot?.key === entry.key && pivotOutOfDate(tab, group)
  })
  const showTypes = useServiceSelector(settings, snapshot => snapshot.values['queryResults.grid.showColumnTypes'])
  const rowSize = useGridSetting(tabId, 'rowSize')
  // GridShell follows Options itself until this query chooses its own marks.
  const whitespace = useServiceSelector(workbench.output, () => workbench.output.get(tabId).grid?.whitespace)
  const viewRef = useRef<GridView | undefined>(undefined), apiRef = useRef<GridShellApi | undefined>(undefined)
  // A side panel that opens takes its room from the grid: the active cell stays in sight. Its closing gives room back.
  // The panels are only listened to, as the grid draws nothing of them and must not render again for them.
  const { output } = workbench
  useLayoutEffect(() => {
    const on = (panel: 'columnProfile' | 'cellPreview') => output.get(tabId).grid?.[panel] ?? settings.getSnapshot().values[`queryResults.grid.${panel}`]
    const count = () => [on('columnProfile'), on('cellPreview'), pivot.getSnapshot().tabs[tabId]?.open].filter(Boolean).length
    let last = count()
    const check = () => {
      const now = count(), opened = now > last
      last = now
      if (opened) viewRef.current?.keepActiveInView()
    }
    const stops = [output, settings, pivot].map(store => store.subscribe(check))
    return () => { for (const stop of stops) stop() }
  }, [output, settings, pivot, tabId])
  // The operation over this grid's result, from the one busy state every result control reads.
  const operation = useSyncExternalStore(results.operations.subscribe, () => gridOperation(results.operations.getSnapshot()[tabId]?.items, entry.key))
  const busy = useMemo((): GridShellBusy | undefined => operation && {
    shown: operation.shown, held: !operation.ending && (operation.kind === 'sort' || operation.kind === 'filter'), label: `${operationNoun(operation.kind)} ${operation.target}`,
    ...operation.kind === 'sort' || operation.kind === 'filter' ? operation.column === undefined ? {} : { column: operation.column } : {}, ...operation.percent === undefined ? {} : { percent: operation.percent }
  }, [operation])
  const snapshot = useSyncExternalStore(entry.handle.subscribe, entry.handle.getSnapshot)
  // Search in results: narrow to this grid's own marks and this tab's reveal counter so other tabs/grids don't re-render.
  const marks = useServiceSelector(resultsSearch, snapshot => snapshot[tabId]?.marks.get(entry.key))
  const reveal = useServiceSelector(resultsSearch, snapshot => snapshot[tabId]?.reveal ?? 0)
  const revealSelect = useServiceSelector(resultsSearch, snapshot => snapshot[tabId]?.revealSelect ?? false)
  // Bumped by each swap, so a reveal waiting for the sorted rows runs once they show.
  const [swaps, setSwaps] = useState(0)
  const filtered = useMemo(() => filteredColumns(sort), [sort])
  const key = entry.key
  // The view's orientation is part of its grid state, so it follows the entry and outlives the grid. The transpose commands
  // set it (ResultsService.setOrientation, which publishes); a change builds the grid again, as a tab switch does. A
  // comparison is never drawn transposed (transposedView, the rule Copy and Save follow too). Read as a string, so the grid renders again only
  // when its own orientation changed.
  const oriented = useSyncExternalStore(results.subscribe, () => { const now = results.orientation(tabId, key); return now.transposed ? `t${now.headerColumn ?? ''}` : '' })
  const turnedView = oriented !== '', headerColumn = turnedView && oriented.length > 1 ? Number(oriented.slice(1)) : undefined
  const latest = useRef({ visible, count, onWide, sort, marks, showTypes, rowSize, turnedView, headerColumn })
  latest.current = { visible, count, onWide, sort, marks, showTypes, rowSize, turnedView, headerColumn }
  /** The handle the view shows, and the keys it was sorted by. */
  const shownRef = useRef<{ handle: ResultHandle; keys: string }>({ handle: entry.handle, keys: '' })
  const summaryAbortRef = useRef<AbortController | undefined>(undefined)
  const summaryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [summaryState, setSummaryState] = useState<SelectionSummaryState>({ kind: 'idle' })
  const summaryStateRef = useRef(summaryState)
  summaryStateRef.current = summaryState
  const colViewCacheRef = useRef<{ readonly total: number; readonly layout: ColumnLayoutState | undefined; readonly view: ColumnViewLayout } | undefined>(undefined)
  const columnViewOf = useCallback((total: number, layout: ColumnLayoutState | undefined): ColumnViewLayout => {
    const cached = colViewCacheRef.current
    if (cached && cached.total === total && cached.layout === layout) return cached.view
    const next = buildColumnViewLayout(total, layout)
    colViewCacheRef.current = { total, layout, view: next }
    return next
  }, [])
  const clearSummaryPending = useCallback(() => {
    if (summaryTimerRef.current !== undefined) {
      clearTimeout(summaryTimerRef.current)
      summaryTimerRef.current = undefined
    }
    if (summaryAbortRef.current) {
      summaryAbortRef.current.abort()
      summaryAbortRef.current = undefined
    }
  }, [])
  const refreshSummary = useCallback((selection: GridSelection | undefined) => {
    clearSummaryPending()
    if (!latest.current.visible) return
    const handle = shownRef.current.handle
    const currentSnap = handle.getSnapshot()
    const visibleCols = visibleColumnCount(entry.descriptor)
    if (!selection || currentSnap.rowsAvailable <= 0 || visibleCols <= 0 || currentSnap.state === 'lost' || currentSnap.state === 'released') {
      setSummaryState({ kind: 'idle' })
      return
    }
    const gridState = results.gridState(tabId, key)
    let parts
    if (turnedView) {
      parts = transposedCopyPlan(selection, visibleCols)
    } else if (!isDefaultColumnLayout(gridState.columnLayout, visibleCols)) {
      const colView = columnViewOf(visibleCols, gridState.columnLayout)
      const drawn = gridState.drawnSelection?.entry === key ? gridState.drawnSelection : mapSelectionToDisplay(selection, colView)
      const planned = copyPlanForLayout(drawn, colView)
      if (planned.tooManyRanges) { setSummaryState({ kind: 'idle' }); return }
      parts = planned.parts
    } else {
      parts = copyPlan(selection, visibleCols)
    }
    if (parts.length === 0 || parts.length > wire.selectionStats.maxParts || parts.some(p => p.rows.length > wire.selectionStats.maxParts || p.columns.length > wire.selectionStats.maxParts)) {
      setSummaryState({ kind: 'idle' })
      return
    }
    const plan = buildSelectionPlan(parts, currentSnap.rowsAvailable, entry.descriptor.columns, turnedView)
    if (plan.totalCells <= 1) {
      setSummaryState({ kind: 'idle' })
      return
    }
    const abort = new AbortController()
    summaryAbortRef.current = abort
    const dispatch = () => {
      if (abort.signal.aborted) return
      void handle.selectionStats(parts, { rotated: turnedView, signal: abort.signal }).then(stats => {
        if (!abort.signal.aborted) setSummaryState({ kind: 'ready', stats })
      }, err => {
        if (abort.signal.aborted) return
        const code = err instanceof ResultError ? err.code : undefined
        if (code === 'CANCELLED' || (err as Error | undefined)?.name === 'AbortError') {
          setSummaryState({ kind: 'idle' })
          return
        }
        if (code === 'REMOTE_RESULT') setSummaryState({ kind: 'windowed' })
        else if (code === 'RESULT_RELEASED' || code === 'RESULT_NOT_FOUND' || code === 'RESULT_UNAVAILABLE' || code === 'VIEW_NOT_FOUND') setSummaryState({ kind: 'idle' })
        else setSummaryState({ kind: 'error', message: err instanceof Error ? err.message : 'Summary unavailable' })
      })
    }
    if (plan.totalCells <= wire.selectionStats.fastMaxCells) {
      dispatch()
      return
    }
    const prev = summaryStateRef.current.kind === 'ready' ? summaryStateRef.current.stats : summaryStateRef.current.kind === 'loading' ? summaryStateRef.current.previous : undefined
    setSummaryState({ kind: 'loading', ...(prev ? { previous: prev } : {}) })
    summaryTimerRef.current = setTimeout(() => {
      summaryTimerRef.current = undefined
      dispatch()
    }, 60)
  }, [clearSummaryPending, entry.descriptor, turnedView])
  const mount = (create: (spec: GridSpec) => GridView) => {
    const now = latest.current
    // A grid mounted again (a tab switch) shows its sorted view from the start: the results' own, which may be a frame ahead
    // of the published sort this render has (the view that sort names may already be closed).
    const current = results.sortOf(tabId, key), sorted = current?.view
    shownRef.current = { handle: sorted ?? entry.handle, keys: sorted ? keysOf(current) : '' }
    results.viewShown(tabId, key, sorted)
    const label = derivedGridName(entry)
    const cellCaps = results.getSnapshot()[tabId]?.cellCaps
    const view = create({
      visible: now.visible, handle: shownRef.current.handle, descriptor: entry.descriptor, state: results.gridState(tabId, key),
      entry: key, resultNumber: entry.number, ...queryName(entry) ? { resultName: queryName(entry) } : {}, ...label ? { label } : {}, resultCount: now.count, stats: gridStats, showTypes: now.showTypes, rowSize: now.rowSize, ...cellCaps ? { cellCaps } : {},
      ...now.turnedView ? { transposed: true, ...now.headerColumn === undefined ? {} : { headerColumn: now.headerColumn } } : {},
      ...compared ? { diffSides: diffSidesOf(compared, results.getSnapshot()[tabId]?.sets ?? []), diffChanged: compared.columnChanges.map(column => column.changed > 0), diffKeys: diffKeyFlags(compared.match, entry.descriptor.columns.slice(0, visibleColumnCount(entry.descriptor)).map(column => column.name)) } : {},
      onSelection: selection => {
        if (selection) {
          const current = shownRef.current.handle.getSnapshot()
          const totalCols = visibleColumnCount(entry.descriptor)
          const gridState = results.gridState(tabId, key)
          const colLayout = gridState.columnLayout
          if (!now.turnedView && colLayout && !isDefaultColumnLayout(colLayout, totalCols)) {
            const colView = columnViewOf(totalCols, colLayout)
            const announced = gridState.drawnSelection?.entry === key ? gridState.drawnSelection : mapSelectionToDisplay(selection, colView)
            results.announceSelection(tabId, describeSelection(announced, current.rowsAvailable, colView.visibleCount))
          } else {
            results.announceSelection(tabId, describeSelection(selection, current.rowsAvailable, totalCols))
          }
        }
        refreshSummary(selection)
        results.selectionChanged()
      },
      onFirstCell: () => results.selectionChanged(),
      // Edit › Copy's copy event; Ctrl+C and Ctrl+A are the catalogue's output.copy and output.selectAll.
      onCopy: () => {
        const target = rootEl.current && outputTarget(rootEl.current)
        if (target) void commands.execute('output.copy', argsFor({ ...target, drawn: shownRef.current.handle }), 'keybinding')
      },
      onEscape: () => results.cancelTabJob(tabId),
      onWide: (wide, sized) => {
        rootEl.current?.toggleAttribute('data-rg-wide', wide)
        latest.current.onWide?.(key, wide, sized)
      },
      onOpenValue: (row, column) => {
        const role = entry.descriptor.columns[column]?.role
        // Bare grids (Peek, Properties Preview) have no Cell Preview drawer and keep opening values in a new tab.
        // In Results panes, execution plans open in the plan viewer while JSON, XML, structs and arrays open in Cell Preview.
        const command = bare || role === 'plan' ? 'output.openValue' : 'output.previewCell'
        void commands.execute(command, { ...gridArgs, cell: { entry: key, row, column, drawn: shownRef.current.handle } }, 'keybinding')
      },
      ...!bare ? {
        onPreviewCell: (row, column) => {
          void commands.execute('output.previewCell', { ...gridArgs, cell: { entry: key, row, column, drawn: shownRef.current.handle } }, 'keybinding')
        }
      } : {},
      // Find Next onto a match in a row the transposed grid does not draw, or a user-hidden column: the toolbar says so.
      onBeyondCap: row => results.beyondCap(tabId, row),
      onHiddenMatch: column => results.hiddenMatch(tabId, key, column),
      onVisibleMatch: () => results.clearHiddenMatchNotice(tabId),
      // A comparison's active row and its tone: whether Go to Possible Match is offered (comparisonRowHasPartner).
      ...compared ? { onDiffRow: (row: number, tone: string | null) => compare.activeRow(tabId, key, setKey(entry.descriptor), row, tone) } : {}
    })
    viewRef.current = view
    view.setMarks(now.marks)
    refreshSummary(view.currentSelection())
    const unregisterSource = registerGridSource(view.root, () => shownRef.current.handle)
    const registration = results.registerGrid(tabId, key, {
      selectAll: () => view.selectAll(), repaint: () => view.repaint(), fitColumn: column => view.fitColumn(column),
      fitDrawn: row => { if (row === undefined) view.fitNames(); else view.fitRow(row) },
      filterColumn: column => apiRef.current?.openFunnel(column),
      selectColumn: column => view.selectColumn(column),
      setColumnLayout: layout => view.setColumnLayout(layout),
      jumpToColumn: column => view.jumpToColumn(column),
      pinMetrics: () => view.pinMetrics(),
      // Previous and Next Difference and Go to Possible Match move in what the grid shows: its view's positions, once swapped.
      ...entry.descriptor.kind === 'diff' && !now.turnedView ? { diff: { active: () => view.diffActive(), handle: () => shownRef.current.handle, land: (row, first, settle, focus) => view.landDiff(row, first, settle, focus), tone: row => view.diffTone(row), toneWhenRead: (row, signal) => view.toneWhenRead(row, signal) } } : {}
    })
    // Closing and opening the pane within one frame moves the grid without resizing it, and the move drops the scroller's
    // offsets: the frame this asks for writes them back (GridView's offsetsDropped), and a press before it keeps them.
    const unsubscribe = panes.subscribe(() => view.panesChanged())
    // The backend learns which results are shown in any window (results.visibility) while the grid lives.
    const shown = resultVisibility.track({ generation: entry.descriptor.generation, resultId: entry.descriptor.resultId }, view.root)
    return () => {
      clearSummaryPending()
      shown.dispose()
      unsubscribe()
      unregisterSource()
      registration.dispose()
      view.dispose()
      if (viewRef.current === view) viewRef.current = undefined
    }
  }
  useLayoutEffect(() => {
    viewRef.current?.setVisible(visible)
    if (!visible) {
      clearSummaryPending()
      setSummaryState({ kind: 'idle' })
    }
  }, [visible, clearSummaryPending])
  // The grid draws the highlighted rows of the handle it shows, and switches with its swaps.
  const highlightRows = marked?.rows
  // A grid built again for another orientation takes them again: this runs after the shell has built it.
  useLayoutEffect(() => { viewRef.current?.setHighlights(highlightRows ?? []) }, [highlightRows, tabId, entry, turnedView])
  // The active match scrolls into view once, in the grid that holds it: at once, or when this grid mounts (the stack
  // scrolled to it) or has swapped to the order the matches number.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.setMarks(marks)
    if (!marks && !resultsSearch.getSnapshot()[tabId]?.marks.size) results.clearHiddenMatchNotice(tabId)
    if (visible && resultsSearch.pendingReveal(tabId, key) && view.revealMark(revealSelect)) resultsSearch.revealed(tabId)
  }, [visible, marks, reveal, revealSelect, swaps, results, resultsSearch, tabId, key, turnedView])
  // A built view replaces what the grid shows: its first rows are read before the swap, so it paints whole rows at once,
  // unless what it shows is already gone (its result released or lost). While a first sort runs the grid keeps the rows in
  // their order; the views it showed close once it has swapped (ResultsService.viewShown).
  // Read from the results, not the published sort, for the same reason as mount's.
  const live = results.sortOf(tabId, key)
  const target = live?.view ?? (live ? undefined : entry.handle)
  useLayoutEffect(() => {
    const view = viewRef.current, shown = shownRef.current
    if (!view || !target || target === shown.handle) return
    const keys = target === entry.handle ? '' : keysOf(results.sortOf(tabId, key)), top = keys !== shown.keys ? 0 : undefined
    const abort = new AbortController()
    const swap = () => {
      if (abort.signal.aborted || viewRef.current !== view) return
      shownRef.current = { handle: target, keys }
      view.swap(target, entry.descriptor, row => row, top === undefined ? {} : { top })
      setSwaps(value => value + 1)
      // The views it showed before can close now.
      results.viewShown(tabId, key, target === entry.handle ? undefined : target)
    }
    const state = shown.handle.getSnapshot().state
    // A hidden grid can give up the old sort immediately, without warming a replacement viewport.
    if (!visible || state === 'released' || state === 'lost') swap()
    else void view.prepare(target, 0, abort.signal).then(swap)
    return () => abort.abort()
  }, [target, entry, visible, turnedView])
  // Changes only draws its hidden runs of unchanged rows only over the comparison's own rows in their own order: a sort or
  // filter (a kind chip included) moves or drops the rows the runs sit between.
  useEffect(() => {
    if (!visible || !compared) return
    const shown = shownRef.current.handle === entry.handle && !sort?.keys.length && !sort?.filters.length
    viewRef.current?.setDiffGaps({ shown, trailing: compared.trailingHidden })
    // The overview strip maps the comparison's stored rows, so it shows only over them in their own order, as the rules do.
    viewRef.current?.setOverview({ buckets: compared.overview, shown })
  }, [visible, compared, sort, target, swaps, tabId, entry, turnedView])
  const source = useMemo(() => resultsFilterSource(results, tabId, key), [results, tabId, key])
  // A windowed BigQuery result sorts and filters in BigQuery: its tooltips say so, and columns BigQuery cannot order have
  // no funnel and a sort button that says why.
  const windowed = snapshot.residence === 'remote'
  const header = useMemo(() => windowed ? remoteHeader(entry.descriptor.columns) : undefined, [windowed, entry])
  const funnels = useMemo<GridFunnels>(() => ({ source, filtered, ...header ?? {}, columnName: column => entry.descriptor.columns[column]?.name }), [source, filtered, header, entry])
  const onApi = useCallback((api: GridShellApi | undefined) => { apiRef.current = api }, [])
  const setRootEl = useCallback((element: HTMLDivElement | null) => { rootEl.current = element }, [])
  const lost = snapshot.state === 'lost'
  const truncated = { ...snapshot, budget, bigQuery: provider === 'bigquery', preview: previewed }
  const truncation = truncationText(truncated)
  const sources = useMemo(() => { const snapshot = results.getSnapshot(), tab = snapshot[tabId]; return compared ? compareSources(tab, slotOf(tab, entry.key)?.sources ?? [], snapshot, (id, set) => compare.hasBaseline(id, set)) : undefined }, [compared, sourceKeys, baselineKeys, results, compare, tabId, entry])
  // A comparison's strip says what it found, with what its highlights say after it; its notices are under its toolbar.
  const compareNote = compared ? [compareText(compared, sources), highlightText(marked, { comparison: true })].filter(Boolean).join(' ') : undefined
  const highlightNote = !lost && snapshot.state === 'complete' ? compareNote ?? (pivoted ? pivotStrip(pivoted, highlightText(marked), outOfDate) : highlightText(marked)) : undefined
  // Transposed, the first rows of the view (the sorted and filtered one, when the grid shows one) are drawn as columns:
  // past them the strip says so first, since no scrolling reaches the rest.
  const shownRows = useSyncExternalStore((target ?? entry.handle).subscribe, () => (target ?? entry.handle).getSnapshot().rowsAvailable)
  const cap = turnedView && !lost && shownRows > wire.transpose.maxRows ? capStripText(shownRows, entry.descriptor.kind === 'pivot', snapshot.residence === 'remote') : undefined
  // A windowed result loading into memory says how far it has got, with Stop; a finished one offers to load (and when it
  // has nothing else to say, says it is windowed).
  const loadStatus = useSyncExternalStore(results.subscribe, () => results.getSnapshot()[tabId]?.loads?.get(key))
  const loading = loadingState(loadStatus)
  const lastVisible = useRef(visible)
  const lastSwapsRef = useRef(swaps)
  const lastRowsRef = useRef(shownRows)
  const lastResidenceRef = useRef(snapshot.residence)
  const lastRevisionRef = useRef(snapshot.revision)
  useEffect(() => {
    const resumed = !lastVisible.current && visible
    lastVisible.current = visible
    if (!visible) return
    if (lost) {
      clearSummaryPending()
      setSummaryState({ kind: 'idle' })
      return
    }
    const swapChanged = swaps !== lastSwapsRef.current
    const sourceChanged = snapshot.residence !== lastResidenceRef.current || snapshot.revision !== lastRevisionRef.current
    lastSwapsRef.current = swaps
    lastResidenceRef.current = snapshot.residence
    lastRevisionRef.current = snapshot.revision
    // Mount already requested the saved selection. Only open-ended selections grow when rows arrive.
    const rowsChanged = shownRows !== lastRowsRef.current
    lastRowsRef.current = shownRows
    const sel = viewRef.current?.currentSelection()
    if (resumed || swapChanged || sourceChanged || (rowsChanged && sel?.blocks.some(b => b.kind === 'columns' || b.kind === 'all'))) refreshSummary(sel)
  }, [visible, lost, swaps, shownRows, snapshot.residence, snapshot.revision, refreshSummary, clearSummaryPending])
  // Load into memory is offered while the projection fits the result memory free, so it follows memory's reports too.
  const loadSubscribe = useCallback((listener: () => void) => {
    const unsubscribe = results.subscribe(listener), memory = resultMemory?.subscribe(listener)
    return () => { unsubscribe(); memory?.() }
  }, [results, resultMemory])
  const loadable = useSyncExternalStore(loadSubscribe, () => results.canLoadIntoMemory(tabId, key))
  const needsRoom = useSyncExternalStore(loadSubscribe, () => results.loadNeedsRoom(tabId, key))
  const sampleable = useSyncExternalStore(results.subscribe, () => results.canLoadSample(tabId, key))
  // A result BigQuery no longer keeps (a load or sample said so, or a read here did) shows the Re-run strip at once.
  const expiredMark = useSyncExternalStore(results.subscribe, () => results.isExpired(tabId, key))
  const onExpired = useCallback(() => results.markExpired(tabId, key), [results, tabId, key])
  const loadNote = lost ? undefined : loadingText(loading, snapshot)
  const noteStopped = snapshot.incomplete && !incompleteNoted
  const stopped = useSyncExternalStore(results.subscribe, () => {
    const tab = noteStopped ? results.getSnapshot()[tabId] : undefined, target = tab && targetOfEntry(tab, entry)
    if (!tab) return undefined
    // An error noted later (a refused load, a failed sort) stopped nothing.
    const own = tab.messages.slice(0, tab.messages.length - tab.notes)
    return incompleteText(target ? target.phase : tab.status, target ? own.filter(message => message.targetKey === target.targetKey) : own)
  })
  const other = lost ? undefined : loadNote ?? stopped ?? truncation ?? highlightNote ?? (loadable ? windowedText : needsRoom ? sampleable ? windowedFullText : windowedNoRoomText : undefined)
  const note = cap && other ? `${cap} ${other}` : cap ?? other
  // A comparison's strip starts with links to its inputs: one goes to that grid (focused, so the stack scrolls to it).
  const rootEl = useRef<HTMLDivElement | null>(null), hadFocus = useRef(false)
  useLayoutEffect(() => {
    const element = rootEl.current, owner = element?.ownerDocument
    if (!element || !owner) return
    const active = owner.activeElement
    if (handoff?.owner === owner && handoff.tabId === tabId && handoff.key === key && (!active || active === owner.body)) element.focus({ preventScroll: true })
    return () => {
      // A removed element gets no blur, so the focus it had is read before it goes, or from the last focus it saw.
      if (!hadFocus.current && !element.contains(owner.activeElement)) return
      const mark = { owner, tabId, key }
      handoff = mark
      queueMicrotask(() => { if (handoff === mark) handoff = undefined })
    }
  }, [tabId, key])
  const goTo = useCallback((target: EntryKey, targetTabId?: string) => {
    const dest = targetTabId ?? tabId
    if (results.currentEntry(tabId, key)?.handle !== entry.handle) return
    const source = results.currentEntry(dest, target)?.handle
    if (!source) return
    if (dest !== tabId && !workbench.output.reveal(dest, 'results', () => results.currentEntry(dest, target)?.handle === source)) return
    results.focusEntry(dest, target)
    focusOutput(workbench, dest, { entry: target })
  }, [workbench, results, tabId, key, entry.handle])
  const lead: StripLead | undefined = compared && sources?.length === 2 && note === compareNote
    ? {
      links: sources.map(source => source.baseline
        ? { label: source.name, closed: !source.baselineOpen, title: source.baselineOpen ? `Pinned baseline: ${source.name}` : `${source.name} was unpinned after it was compared` }
        : source.entry === undefined
          ? { label: source.name, closed: true, title: `${source.name} was closed after it was compared` }
          : { label: source.name, title: `Go to ${source.name}`, run: () => goTo(source.entry!, source.tabId) }),
      detail: [compareDetails(compared), highlightText(marked, { comparison: true })].filter(Boolean).join(' ')
    }
    : undefined
  // While the query that filled the budget still runs, the strip can stop it: the catalogue's Cancel Executing Query, for this
  // grid's tab, whose running state stands in for the active tab's in the command's precondition.
  const stop = running && other !== undefined && other === truncation && stopsQuery(snapshot.truncated)
    ? { ...canceling ? { label: cancelingLabel, icon: 'loading' as const, title: cancelingTitle, waiting: true }
        : { label: 'Stop query', icon: commandDescriptor('query.cancel').icon, title: withKey(commandDescriptor('query.cancel').title, cancelKey), keys: cancelKey?.aria },
      run: () => void commands.execute('query.cancel', { tabId, outputQueryId: runningId, state: { queryRunning: running } }, 'toolbar') }
    : undefined
  const offer = loadOffer({ loading, loadable, other, stopping: !!stop, sampleable })
  const stopTitle = loading === 'sample' ? 'Stop the sample: no new result is made' : loading === 'rerun' ? 'Stop running the query again: the result stays as it was' : 'Stop loading: the result stays windowed in BigQuery'
  const stopLoad = () => { if (loadStatus && current()) results.stopLoad(tabId, key, loadStatus) }
  const load = offer === 'stop' ? { label: 'Stop', icon: commandDescriptor('query.cancel').icon, title: stopTitle, run: stopLoad }
    : offer === 'load' ? { label: 'Load into memory', icon: commandDescriptor('output.loadIntoMemory').icon, title: 'Read every row of this result into result memory, so it can be searched and pivoted (sorting and filtering already run in BigQuery)',
      run: () => void commands.execute('output.loadIntoMemory', gridArgs, 'toolbar') }
    : offer === 'sample' ? { label: 'Load sample…', icon: commandDescriptor('output.loadSample').icon, title: 'Read some of this result\'s rows into a new result in memory, where Pivot, Compare and Column Profile work',
      run: () => void commands.execute('output.loadSample', gridArgs, 'toolbar') }
    : undefined
  const action = stop ?? load
  // An expired windowed result offers Re-run: its own statement runs again in BigQuery, after its estimate and the cost
  // prompts, and the new result replaces it here. While that runs, the strip says so and offers Stop.
  const rerunning = loading === 'rerun' || loading === 'rerunStopping'
  const rerun = snapshot.residence !== 'remote' || bare ? undefined
    // Stop pressed again while stopping does nothing (stopLoad keeps the first).
    : rerunning ? { text: loadingText(loading, snapshot), label: 'Stop', icon: commandDescriptor('query.cancel').icon, title: stopTitle, run: stopLoad }
      // Asked for and not begun: BigQuery estimates it, or its cost prompt waits for an answer.
      : loadStatus?.pending ? { text: loadStatus.stopping ? loadingText('rerunStopping', snapshot) : estimatingText, label: 'Stop', icon: commandDescriptor('query.cancel').icon, title: 'Stop before the query runs again: the result stays as it was', run: stopLoad }
      : { label: 'Re-run…', icon: commandDescriptor('query.execute').icon, title: 'Run this result\'s query again in BigQuery and show the new result here: it is estimated first',
        run: () => { if (current()) void results.rerun(tabId, key).then(refused => { if (refused && current()) results.announce(tabId, refused) }) } }
  const quiet = loadNote !== undefined && other === loadNote
  const plain = plainNote(note, loadNote) || note !== undefined && note === highlightNote && plainHighlightNote({ pivoted, outOfDate, marked }) || note !== undefined && note === truncation && previewCapped(truncated)
  // A filter being built can still be showing the previous rows. Only the finished view's applied filters explain
  // an empty grid. A transposed grid still draws the field names, and Changes only can draw a run of hidden rows.
  const noMatch = !!live?.applied.length
  const empty = shownRows === 0 && !turnedView && !loading && !expiredMark && !live?.sorting && !live?.stale
    && snapshot.state === 'complete' && !snapshot.incomplete && target?.getSnapshot().state === 'complete'
    && (noMatch || !snapshot.truncated && !compared?.trailingHidden)
  const clearFilters = () => {
    const sort = results.sortOf(tabId, key)
    if (!current() || !sort || sort.sorting || sort.view !== target) return
    // The button disappears on clear. Give the keys back to this grid before the service restores its order.
    rootEl.current?.focus({ preventScroll: true })
    results.clearFilters(tabId, key)
  }
  // The entry's key names the grid for commands and menus; the generation and result id say which stored result it showed
  // when a target was read from it, so a target read before a re-run is told from the new one.
  return <GridShell whitespace={whitespace} mountKey={`${tabId}|${key}|${instanceKey(entry)}${turnedView ? '|transposed' : ''}`} mount={mount} onApi={onApi}
    rootProps={{
      'data-result-grid': '', 'data-output-view': 'grid', 'data-tab-id': tabId, 'data-result-entry': key, 'data-result-generation': entry.descriptor.generation,
      'data-result-id': entry.descriptor.resultId, 'data-result-kind': entry.descriptor.kind,
      // A Pivot's or comparison's grid is named for itself, so its number ("Result 4" in a save's name) is kept here.
      ...derivedGridName(entry) ? { 'data-result-number': entry.number } : {}, ...view ? { 'data-result-view': view } : {}, ...group === undefined ? {} : { 'data-result-group': group },
      ...bare ? { 'data-result-bare': '' } : {}, ...compared ? { 'data-comparison-inputs': sources?.every(source => source.entry !== undefined || source.baselineOpen) ? 'open' : 'closed' } : {}, 'data-pane-focus': focused ? 'selected' : 'grid',
      // The stack keeps the focused entry for its own drawing and tells the service (`focusEntry`), so the toolbar, the
      // menus' toggle and the pivot builder follow.
      onFocus: () => { hadFocus.current = true; onFocus(key) },
      onBlur: event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) hadFocus.current = false }
    }}
    sort={sort?.keys} onSort={(column, add) => results.cycleSort(tabId, key, column, add)} funnels={funnels} busy={busy} onHeld={() => results.operations.refused(tabId, key)}
    update={{ resultCount: count, showTypes, rowSize, ...turnedView ? { headerColumn: headerColumn ?? null } : {} }} gone={lost ? lostText : undefined}
    strip={note ? { text: note, ...action ? { action } : {}, ...lead ? { lead } : {}, ...quiet ? { quiet } : {}, ...plain ? { plain } : {} } : undefined} {...rerun ? { expired: { ...rerun, ...expiredMark ? { shown: true } : {}, seen: onExpired } } : {}} rootRef={setRootEl}
    summary={snapshot.state === 'open' || shownRows > 0 || turnedView || !empty && !!sort?.filters.length ? <SelectionSummaryBar state={summaryState} label={derivedGridName(entry) ?? entryNumber(entry)} /> : undefined}
    head={compared && !bare && !lost ? <ComparisonToolbar tabId={tabId} entry={entry} info={compared} sources={sources} goTo={goTo} /> : undefined}
    headHeight={g.comparisonBarHeight + notices * g.comparisonNoticeHeight}>
    {empty && <div className="rg-empty-result" style={{ '--rg-scrollbar': `${scrollbarSize()}px` } as CSSProperties}>
      <span role="status">{noMatch ? 'No rows match the filters' : 'No rows'}</span>
      {noMatch && <button type="button" className="ui-button" data-control-size="dense" data-control-variant="secondary"
        title={windowed && live.keys.length ? 'Keeping the sort runs a billed query in BigQuery after an estimate.' : undefined}
        onClick={clearFilters}>{commandDescriptor('output.clearFilters').title}</button>}
    </div>}
  </GridShell>
}

/**
 * A grid that unmounts holding the focus, kept until the end of its commit. A rebuilt Pivot (Update, Build Pivot) keeps
 * its entry key but brings a new result, and the layouts key a grid by its result, so the grid the user was in is
 * replaced by a new one in the same commit; that one takes the focus, or the grid's keys would fall to the page.
 */
let handoff: { readonly owner: Document; readonly tabId: string; readonly key: EntryKey } | undefined

/** A result set's grid: a throw while rendering it stays in its frame (GridErrorBoundary), whose Retry renders it again. */
const ResultGrid = memo(function ResultGrid(props: ResultGridProps) {
  return <GridErrorBoundary frameProps={{ 'data-result-entry': props.entry.key }}><ResultGridBody {...props} /></GridErrorBoundary>
})
export default ResultGrid
