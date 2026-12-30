import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { limits as wire } from '../../../shared/ipc/wire/protocol'
import { maxClipboardText } from '../../../shared/contracts'
import type { LiveTone } from '../../../shared/live/catalog'
import { gridTarget } from './anchor'
import { boundTable, LocalCopyTooLarge, localCopyText, localTableLimits, type LocalTableData } from '../../../shared/results/local-table'
import { onUnexpectedError } from '../core/errors'
import { useWorkbench } from '../core/WorkbenchContext'
import { registerLiveOutput, type LiveOutput, type LiveRowActions } from '../menus/targets'
import type { GridViewState } from '../results/ResultsService'
import { formatCount, plural } from '../results/status'
import { gridLimits as g } from './constants'
import GridShell, { GridErrorBoundary, instanceKey, type GridFunnels, type GridShellApi, type GridSpec } from './GridShell'
import SelectionSummaryBar, { type SelectionSummaryState } from './SelectionSummaryBar'
import { buildSelectionPlan, SelectionStatsAccumulator } from '../results/selection-stats-math'
import type { GridView, HeaderSortKey } from './GridView'
import { isHiddenColumn } from './hidden-columns'
import { keptRows, localFilterSource, noFilters, withFilter, type LocalFilters } from './local-filter'
import { localDescriptor, LocalSource, sortOrder, type LocalSortKey } from './local-source'
import { beginCopy, latestCopy } from './copy-generation'
import { columnsWiden, type StartMost } from './measure'
import { scrollbarSize } from './scrollbar'
import { copyPlan, hasOverlappingCopyBlocks, isSingleCellSelection, isSingleColumnSelection, overlappingSelectionMessage, type GridSelection } from './selection'
import { resolveCopyFormat } from '../../../shared/results/text-writer'
import { remapSelection } from './swap'
import { cycleSortKeys, sortKeysBy } from './sort-keys'

/** The text lengths an owner-kept state's columns were last sized for (`widest`), and those of the part of the list shown since. */
const sizedFor = new WeakMap<GridViewState, { readonly widest: readonly number[]; readonly part?: string; readonly seen: readonly number[] }>()
/**
 * For a list its owner reads again under one kept state (a document's Refresh): when a value has outgrown the widths the first
 * read gave, the columns the user has not sized are measured again. Called by the grid's parent, so it runs after the grid
 * has taken the new table and before its next frame. `part` names what the owner narrowed the read to (undefined: the whole
 * list): choosing another part moves no column, whatever it holds; longer values in a new read of the same part do.
 */
export function useGrownColumns(table: LocalTableData, state: GridViewState | undefined, part?: string): void {
  useEffect(() => {
    if (!state || !table.rows.length) return
    const last = sizedFor.get(state), widest = last?.widest ?? []
    if (last && state.sized && part !== undefined && part !== last.part) {
      sizedFor.set(state, { widest, part, seen: columnsWiden([], table).widest })
      return
    }
    const sized = state.sized, seen = part === undefined ? [] : last?.seen ?? []
    const next = columnsWiden(widest.map((length, at) => Math.max(length, seen[at] ?? 0)), table, sized)
    sizedFor.set(state, part === undefined || !sized || next.grew || !last ? { widest: next.widest, part, seen: [] } : { widest, part, seen: next.widest })
    if (next.grew) state.sized = false
  }, [table, state, part])
}

const visibleLocalColumnCount = (columns: LocalTableData['columns']): number => {
  let count = columns.length
  while (count > 0 && isHiddenColumn(columns[count - 1])) count--
  return count
}

/**
 * `card`: a short list inside a card or panel (hover Peek, Session Details): as tall as its rows up to `maxRows`, then
 * it scrolls; no Save. `page`: a table that fills its area on a document page (Properties, a Peek tab); Save Results As.
 */
export type LocalGridPreset = 'card' | 'page'

export interface LocalGridProps {
  /** The rows as the surface shows them (display text: a masked value stays masked). A new object is a new table. */
  readonly table: LocalTableData
  /** The grid's accessible name ("Columns"), which its label starts with ("Columns, 7 rows, 6 columns"); a new one remounts the grid. */
  readonly label: string
  readonly preset: LocalGridPreset
  /** What the frame says when the table has no rows: the surface's own words ("No security predicates apply."). */
  readonly empty?: string
  /** Save Results As's suggested file name (a page's), without an extension. */
  readonly suggestedName?: string
  /** False for a table whose order is its meaning (a report's rows): no header sort, no Sort items. */
  readonly sortable?: boolean
  /** A card's tallest height in rows (12 by default), and a fitted page's. */
  readonly maxRows?: number
  /** A page as tall as its rows up to `maxRows`, as a card is, with room for its strip and a wide grid's scroll bar: a
   *  list among other content in a scrolling column (an SSIS properties list), where there is no area to fill. Keeps Save. */
  readonly fit?: boolean
  /** For a fitted list with unlimited rows: pin its column headers beneath this sticky page toolbar. */
  readonly stickyToolbar?: RefObject<HTMLElement | null>
  /** A card grid that owns a full-height panel (Peek Card's list tabs): fills its flex parent instead of sizing to its rows. */
  readonly fill?: boolean
  /** Scroll, widths and selection, kept by the owner across remounts; the grid keeps its own otherwise. */
  readonly state?: GridViewState
  /** Header funnels over the table's own values (a results grid's popover), filtering the rows in memory; Copy and Save
   *  write the rows the filters keep. Off by default: most local tables are a handful of rows. */
  readonly filterable?: boolean
  /** By column name, a text the column's first width always has room for, as LiveGridPane's: the grid sizes its columns from
   *  its first rows, and a longer word may come after them. Read when the grid is built. */
  readonly widest?: Readonly<Record<string, string>>
  /** By column name, the most a column's first width takes: a long name leaves room for the column after it. Read when the
   *  grid is built. */
  readonly startMost?: Readonly<Record<string, StartMost>>
  /** Called when the grid's active row changes (mapped to the table's own row index, or undefined). */
  readonly onActiveRow?: (row: number | undefined) => void
  /** Called when the user activates a row (Enter or double-click on a cell); returns true if handled. */
  readonly onActivateRow?: (row: number, column: number) => boolean | void
  /** What the rows are to their owner, with its actions on the active row, which the grid's menu offers (LiveOutput.rows). */
  readonly rows?: LiveRowActions
  /** What a screen reader hears for a toned row when the table ends with a `role: 'tone'` column. */
  readonly toneLabel?: (tone: LiveTone) => string | undefined
  /** Stable per-row keys (matching `table.rows` indexes) so live swaps remap selection to the same row instead of positional index. */
  readonly rowKeys?: readonly string[]
  /** Selects the row by key whenever `seq` changes. Omitting `focus` reveals it without taking focus. Use false to
   *  select without scrolling away from an open editor, true to reveal and focus the row when that editor closes. */
  readonly selectRow?: { readonly key: string; readonly seq: number; readonly focus?: boolean }
  /** Called once `selectRow` has been applied so the owner can clear the one-shot intent across remounts. */
  readonly onSelectRowConsumed?: (seq: number) => void
  /** The column (its index in the table) that takes the room the others leave: a log's message. Read when the grid is built. */
  readonly fillColumn?: number
}

/** The most keys a local table sorts by, as a results view's. */
const maxSortKeys = 4
const cardRows = 12
/** An empty card's room under its header for the overlay that says so: `.rg-overlay`'s padding and a line of text. */
const cardEmpty = 48
/** Between a large copy's pages: the renderer paints and takes input while it formats. */
const yieldToEvents = () => new Promise<void>(resolve => setTimeout(resolve, 0))
/** The most a local copy writes, in UTF-8 bytes (never fewer than its characters): what the clipboard takes and a results
 *  grid's copy may be, whichever is less. Overlapping parts copy their rows again, past what the table holds. */
const localCopyBytes = Math.min(maxClipboardText, wire.jobs.copyBytes)
class CopySuperseded extends Error {}
const unsorted: readonly LocalSortKey[] = []
/** The sort an owner-kept state was saved with, so its selection and scroll come back over the rows they were in. */
const keptSorts = new WeakMap<GridViewState, { readonly columns: string; readonly keys: readonly LocalSortKey[] }>()
/** The filters an owner-kept state was saved with, as its sort. */
const keptFilters = new WeakMap<GridViewState, { readonly columns: string; readonly filters: LocalFilters }>()
type BoundTable = ReturnType<typeof boundTable>
/** The rows the filters keep, with their cut cells renumbered to the rows they are now; the table itself when none filter. */
function filteredTable(bound: BoundTable, filters: LocalFilters): BoundTable {
  const kept = keptRows(bound, filters)
  if (!kept) return bound
  const columns = bound.columns.length, cut = new Set<number>()
  if (bound.cut.size) kept.forEach((row, at) => { for (let column = 0; column < columns; column++) if (bound.cut.has(row * columns + column)) cut.add(at * columns + column) })
  const shown = { ...bound, rows: kept.map(row => bound.rows[row]), cut, cutCells: cut.size }
  keptOf.set(shown, kept)
  return shown
}
/** A filtered table's rows in the table it was cut from, so a row callback names the owner's own row. */
const keptOf = new WeakMap<object, readonly number[]>()
/** The owner's row of a source's drawn row (its sort, then its filters). */
const tableRow = (source: LocalSource, row: number): number => { const at = source.rowOf(row); return keptOf.get(source.table)?.[at] ?? at }
/** A table's columns, which its sort keys name: a table with other columns starts unsorted. */
const columnsOf = (table: LocalTableData) => table.columns.map(column => `${column.kind ?? ''}:${column.role ?? ''}:${column.name}`).join('\u0000')

/**
 * A local table in the results grid (GridShell over GridView): rows the renderer already holds, never a backend result
 * (docs/architecture.md, Grid). Selection, keys, column sizing and Fit, header sort and Query Output's menu and commands
 * work as in a results grid; Copy and Save write the same text through the TypeScript twin of ResultTextWriter (copy
 * here, a save in main). The menu reaches it as a grid with its own source (OutputTarget view `live`, LiveOutput).
 */
function LocalGridBody({ table, label, preset, empty, suggestedName, sortable = true, maxRows = cardRows, fit = false, stickyToolbar, fill = false, state, filterable = false, widest, startMost, onActiveRow, onActivateRow, rows: rowActions, toneLabel, rowKeys, selectRow, onSelectRowConsumed, fillColumn }: LocalGridProps) {
  const { commands, platform, settings } = useWorkbench()
  const bound = useMemo(() => boundTable(table), [table])
  const columnsKey = useMemo(() => columnsOf(bound), [bound])
  // The keys belong to the columns they were chosen for: derived in render, so the mount that a new table causes
  // already sees a table with other columns unsorted.
  const [sorted, setSorted] = useState(() => (state && keptSorts.get(state)) ?? { columns: columnsKey, keys: unsorted })
  // A table with other columns starts unsorted, and one shown unsortable (a report's rows, in order) drops any sort: reset
  // there in render, so the sort does not come back with the old columns, nor with sorting, unchosen.
  if ((!sortable || sorted.columns !== columnsKey) && sorted.keys !== unsorted) setSorted({ columns: columnsKey, keys: unsorted })
  const keys = sortable && sorted.columns === columnsKey ? sorted.keys : unsorted
  const setKeys = useCallback((next: (current: readonly LocalSortKey[]) => readonly LocalSortKey[]) => setSorted(current => ({ columns: columnsKey, keys: next(current.columns === columnsKey ? current.keys : unsorted) })), [columnsKey])
  useEffect(() => { if (state) keptSorts.set(state, sorted) }, [state, sorted])
  // The column filters, kept as the sort is: they belong to the columns they were chosen for.
  const [filtering, setFiltering] = useState(() => (state && keptFilters.get(state)) ?? { columns: columnsKey, filters: noFilters })
  if ((!filterable || filtering.columns !== columnsKey) && filtering.filters !== noFilters) setFiltering({ columns: columnsKey, filters: noFilters })
  const filters = filterable && filtering.columns === columnsKey ? filtering.filters : noFilters
  useEffect(() => { if (state) keptFilters.set(state, filtering) }, [state, filtering])
  const setFilter = useCallback((column: number | undefined, filter?: Parameters<typeof withFilter>[2]) =>
    setFiltering(current => ({ columns: columnsKey, filters: column === undefined ? noFilters : withFilter(current.columns === columnsKey ? current.filters : noFilters, column, filter) })), [columnsKey])
  // What the grid shows: the rows the filters keep. The table itself still decides the grid's identity (its mount and kept state).
  const shown = useMemo(() => filteredTable(bound, filters), [bound, filters])
  // A copy's or save's notice belongs to the grid it was for: a new table shows its own strip (its truncation) again, except
  // under an owner-kept state, where a table with the same columns is the same grid's next sample.
  const noticeOwner: unknown = state ? columnsKey : bound
  const [noticed, setNoticed] = useState<{ readonly owner: unknown; readonly text: string; readonly error?: boolean }>()
  const notice = noticed?.owner === noticeOwner ? noticed : undefined
  const setNotice = useCallback((next?: { readonly text: string; readonly error?: boolean }) => setNoticed(next && { ...next, owner: noticeOwner }), [noticeOwner])
  const [wide, setWide] = useState(false)
  const apiRef = useRef<GridShellApi | undefined>(undefined)
  const sourceRef = useRef<LocalSource | undefined>(undefined)
  const own = useMemo<GridViewState>(() => state ?? { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false }, [state, bound])
  const latest = useRef({ label, suggestedName, onActiveRow, onActivateRow, rowActions, toneLabel, fillColumn })
  latest.current = { label, suggestedName, onActiveRow, onActivateRow, rowActions, toneLabel, fillColumn }
  const rowKind = rowActions?.kind
  const rows = shown.rows.length, columns = shown.columns.length
  const dataColumns = visibleLocalColumnCount(shown.columns)
  /** The keys, filters and row keys the current source was built with. */
  const sourceKeys = useRef(keys)
  const sourceFilters = useRef(filters)
  const sourceRowKeys = useRef(rowKeys)
  const lastSelectSeq = useRef<number | undefined>(undefined)
  const showSummary = !fit && (preset === 'page' || fill)
  const [localSummary, setLocalSummary] = useState<SelectionSummaryState>({ kind: 'idle' })
  const computeLocalSummary = useCallback((source: LocalSource | undefined, selection: GridSelection | undefined): SelectionSummaryState => {
    if (!showSummary || !source || !selection) return { kind: 'idle' }
    const rowCount = source.table.rows.length
    const colCount = visibleLocalColumnCount(source.table.columns)
    if (rowCount <= 0 || colCount <= 0) return { kind: 'idle' }
    const parts = copyPlan(selection, colCount)
    const plan = buildSelectionPlan(parts, rowCount, source.table.columns.slice(0, colCount).map(() => ({ role: undefined })), false)
    if (plan.totalCells <= 1) return { kind: 'idle' }
    const acc = new SelectionStatsAccumulator(plan.totalCells)
    const numKinds = source.table.columns.map(c => c.kind === 'number' ? 'exact' as const : 'none' as const)
    const textCols = source.table.columns.map(c => !c.kind || c.kind === 'text')
    const maxScan = wire.selectionStats.maxScanCells
    for (const slab of plan.slabs) {
      for (let r = slab.first; r <= slab.last; r++) {
        const rowData = source.table.rows[source.rowOf(r)]
        for (let ci = 0; ci < slab.columns.length; ci++) {
          if (acc.scannedCells >= maxScan) {
            acc.partial = true
            return { kind: 'ready', stats: acc.result() }
          }
          const col = slab.columns[ci]
          acc.addLocalCell(rowData[col], numKinds[col], textCols[col])
        }
      }
    }
    return { kind: 'ready', stats: acc.result() }
  }, [showSummary])
  const reportActiveRow = (source: LocalSource | undefined, selection: { readonly active: { readonly row: number } } | undefined) => {
    const row = source && selection && selection.active.row >= 0 && selection.active.row < source.table.rows.length
      ? tableRow(source, selection.active.row)
      : undefined
    latest.current.onActiveRow?.(row)
  }
  const outerScroll = fit && !Number.isFinite(maxRows)
  const mount = (create: (spec: GridSpec) => GridView) => {
    // A kept state can come back over a table with fewer rows or columns (remounted after an owner's Refresh, or a table
    // with other columns; one with the same columns swaps in below): its selection is held to them, or Copy would copy
    // rows that are gone and keys would move from there.
    if (own.selection) own.selection = remapSelection(own.selection, row => row, rows, dataColumns)
    const source = sourceRef.current = new LocalSource(shown, sortOrder(shown, keys), shown.cutCells, shown.cut)
    sourceKeys.current = keys
    sourceFilters.current = filters
    sourceRowKeys.current = rowKeys
    // The card keeps the last view's width until this one reports its own on its first frame (GridView always does), so a
    // wide card does not shrink and grow back on each new table.
    const view = create({
      handle: source, descriptor: localDescriptor(shown, shown.cutCells), state: own, entry: 'local', resultNumber: 1, resultCount: 1, label: latest.current.label,
      showTypes: false, clipboardKeys: false, sortable, outerScroll, onWide: setWide,
      ...outerScroll && stickyToolbar?.current ? { stickyToolbar: stickyToolbar.current } : {},
      ...widest ? { widest: shown.columns.map(column => Object.hasOwn(widest, column.name) ? widest[column.name] : undefined) } : {},
      ...startMost ? { startMost: shown.columns.map(column => Object.hasOwn(startMost, column.name) ? startMost[column.name] : undefined) } : {},
      // Keyed rows are a live list's, whose later rows can hold wider values.
      growColumns: !!sourceRowKeys.current, fillColumn: latest.current.fillColumn,
      ...latest.current.toneLabel ? { toneLabel: tone => latest.current.toneLabel?.(tone) } : {},
      onSelection: selection => { reportActiveRow(sourceRef.current, selection); if (showSummary) setLocalSummary(computeLocalSummary(sourceRef.current, selection)) },
      // Edit › Copy's copy event: output.copy, as in a results grid.
      onCopy: headers => { void commands.execute(headers ? 'output.copyWithHeaders' : 'output.copy', undefined, 'keybinding') },
      onEscape: () => false
    })
    reportActiveRow(source, view.currentSelection())
    if (showSummary) setLocalSummary(computeLocalSummary(source, view.currentSelection()))
    // GridShell leaves the view to its owner: disposed here, or its listeners and subscriptions outlive it.
    return () => { view.dispose(); sourceRef.current = undefined }
  }
  // A new sort swaps a source in the new order into the view, so the selection follows its rows. Under an owner-kept state a
  // new table with the same columns (a live chart's next sample) swaps in too, remapping selection by rowKeys when provided
  // (or keeping positional index otherwise): the view and a drag, column resize or double-click under way survive it.
  useEffect(() => {
    const view = apiRef.current?.view(), old = sourceRef.current
    if (!view || !old || (sourceKeys.current === keys && old.table === shown)) return
    const order = sortOrder(shown, keys), sameTable = old.table === shown, filteredChanged = sourceFilters.current !== filters
    const oldKeys = sourceRowKeys.current
    sourceKeys.current = keys
    sourceFilters.current = filters
    sourceRowKeys.current = rowKeys
    const next = new LocalSource(shown, order, shown.cutCells, shown.cut), place = new Int32Array(rows)
    for (let row = 0; row < rows; row++) place[next.rowOf(row)] = row
    sourceRef.current = next
    let mapRow: (row: number) => number
    if (sameTable) {
      mapRow = row => row < 0 || row >= rows ? -1 : place[old.rowOf(row)]
    } else if (oldKeys && rowKeys) {
      const destByKey = new Map<string, number>()
      for (let drawn = 0; drawn < rows; drawn++) {
        const key = rowKeys[tableRow(next, drawn)]
        if (key !== undefined && !destByKey.has(key)) destByKey.set(key, drawn)
      }
      mapRow = row => {
        if (row < 0 || row >= old.table.rows.length) return -1
        const key = oldKeys[tableRow(old, row)]
        return key === undefined ? -1 : (destByKey.get(key) ?? -1)
      }
    } else {
      mapRow = row => row < 0 || row >= rows ? -1 : row
    }
    // A filter keeps the selection where it was on screen, held to the rows left (remapSelection at the next mount does the same),
    // and resets scroll to the top so a narrowed result is never stranded below its new height.
    view.swap(next, localDescriptor(shown, shown.cutCells), mapRow, filteredChanged ? { top: 0 } : undefined)
    reportActiveRow(next, view.currentSelection())
    if (showSummary) setLocalSummary(computeLocalSummary(next, view.currentSelection()))
  }, [shown, keys, filters, rows, rowKeys, showSummary, computeLocalSummary])
  const onSelectRowConsumedRef = useRef(onSelectRowConsumed)
  onSelectRowConsumedRef.current = onSelectRowConsumed
  useEffect(() => {
    const view = apiRef.current?.view(), source = sourceRef.current
    if (!selectRow || selectRow.seq === lastSelectSeq.current || !view || !source || !rowKeys) return
    for (let drawn = 0; drawn < source.table.rows.length; drawn++) {
      if (rowKeys[tableRow(source, drawn)] === selectRow.key) {
        lastSelectSeq.current = selectRow.seq
        view.selectRow(drawn, selectRow.focus)
        onSelectRowConsumedRef.current?.(selectRow.seq)
        return
      }
    }
  }, [selectRow, shown, keys, filters, rowKeys])
  const sortBy = useCallback((column: number | undefined, descending = false, add = false) =>
    setKeys(current => column === undefined ? unsorted : sortKeysBy(current, column, descending ? 'descending' : 'ascending', add, maxSortKeys, desc => ({ column, descending: desc }))), [setKeys])
  const report = useCallback((what: string, error: unknown) => setNotice({ text: `Could not ${what}: ${error instanceof Error ? error.message : String(error)}`, error: true }), [setNotice])
  const output = useMemo<LiveOutput>(() => {
    const view = () => apiRef.current?.view()
    const visibleCols = (source: LocalSource) => visibleLocalColumnCount(source.table.columns)
    const hasRows = () => rows > 0 && dataColumns > 0
    return {
      sortable, filterable,
      hasRows, hasSelection: () => hasRows() && !!view()?.currentSelection(),
      hasSingleColumnSelection: () => {
        const source = sourceRef.current, selection = view()?.currentSelection()
        return !!source && !!selection && isSingleColumnSelection(selection, source.order?.length ?? source.table.rows.length, visibleCols(source))
      },
      activeColumn: () => view()?.currentSelection()?.active.column,
      columnName: column => column >= 0 && column < dataColumns ? bound.columns[column]?.name : undefined,
      canSort: column => sortable && column >= 0 && column < dataColumns,
      canFilter: column => filterable && column >= 0 && column < dataColumns, sorted: () => keys.length > 0, filtered: () => filters.size > 0,
      // Copy and Save read the shown source's table and order together, never this render's table with a later order: a
      // menu opened before a new table holds this LiveOutput.
      copy: (headers, format, options) => {
        const source = sourceRef.current, selection = view()?.currentSelection()
        if (!source || !selection) return
        const rowCount = source.order?.length ?? source.table.rows.length
        const colCount = visibleCols(source)
        if (hasOverlappingCopyBlocks(selection, colCount, rowCount)) {
          setNotice({ text: overlappingSelectionMessage, error: true })
          return
        }
        const parts = copyPlan(selection, colCount)
        if (!parts.length) return
        setNotice(undefined)
        const resolvedFormat = format ?? resolveCopyFormat({
          headers,
          singleCell: isSingleCellSelection(selection, rowCount, colCount),
          multiline: settings.getSnapshot().values['queryResults.grid.copyMultiline']
        })
        if (resolvedFormat === 'sqlIn' && !isSingleColumnSelection(selection, rowCount, colCount)) {
          setNotice({ text: 'Select cells from a single column for SQL IN.', error: true })
          return
        }
        // Only the latest copy, of any grid, writes the clipboard: one still formatting stops at its next page once a later
        // copy begins, and never overwrites it.
        const copy = beginCopy()
        const afterPage = async () => { await yieldToEvents(); if (!latestCopy(copy)) throw new CopySuperseded() }
        void localCopyText(source.table, parts, { headers, crlf: platform === 'win32', format: resolvedFormat, ...(options?.dialect ? { dialect: options.dialect } : {}), ...(options?.tableName !== undefined ? { tableName: options.tableName } : {}), ...(options?.distinct ? { distinct: true } : {}), ...source.order ? { order: source.order } : {}, maxBytes: localCopyBytes, afterPage })
          .then(async copied => {
            if (!latestCopy(copy)) return
            const nullsOmitted = copied.nullsOmitted ?? 0
            if (resolvedFormat === 'sqlIn' && copied.text.length === 0) {
              setNotice({ text: nullsOmitted > 0 ? `Selection contains only NULL values (${formatCount(nullsOmitted)} omitted).` : 'Selection contains no values to copy.' })
              return
            }
            const written = await window.varia.writeClipboardText(copied.text)
            if (!written.ok) { report('copy the rows', written.error); return }
            if (resolvedFormat === 'sqlIn' && nullsOmitted > 0) {
              setNotice({ text: `Copied SQL IN list (${formatCount(nullsOmitted)} ${nullsOmitted === 1 ? 'NULL value' : 'NULL values'} omitted).` })
            }
          })
          .catch(error => {
            if (error instanceof CopySuperseded || !latestCopy(copy)) return
            if (error instanceof LocalCopyTooLarge) setNotice({ text: `The selection is too large to copy (more than ${localCopyBytes / 1024 / 1024} MB).${preset === 'page' ? ' Use Save Results As instead.' : ''}`, error: true })
            else report('copy the rows', error)
          })
      },
      selectAll: () => view()?.selectAll(),
      sort: (column, descending, add) => sortBy(column, descending, add),
      clearSort: () => sortBy(undefined),
      fitColumn: column => view()?.fitColumn(column),
      filterColumn: column => { if (filterable) apiRef.current?.openFunnel(column) }, clearFilters: () => setFilter(undefined),
      canSave: () => preset === 'page',
      save: () => {
        const source = sourceRef.current
        const colCount = source ? visibleCols(source) : 0
        if (preset !== 'page' || !source || source.table.rows.length === 0 || colCount === 0) return
        const { table: shown, order } = source
        setNotice(undefined)
        void window.varia.saveLocalResults({
          suggestedName: (latest.current.suggestedName || latest.current.label || 'Results').slice(0, wire.jobs.suggestedName),
          columns: shown.columns.slice(0, colCount).map(column => ({ name: column.name, ...column.kind ? { kind: column.kind } : {} })),
          rows: (order ?? shown.rows.map((_, index) => index)).map(index => shown.rows[index].slice(0, colCount))
        })
          .then(saved => {
            if (!saved.ok) report('save the rows', saved.error)
            else if (saved.value) setNotice({ text: `Saved ${formatCount(saved.value.rows)} ${plural(saved.value.rows, 'row')} to ${saved.value.fileName}.` })
          }, onUnexpectedError)
      },
      canFind: () => false, find: () => {},
      ...rowKind ? { rows: {
        kind: rowKind,
        key: drawn => {
          const source = sourceRef.current
          return source && drawn >= 0 && drawn < source.table.rows.length ? sourceRowKeys.current?.[tableRow(source, drawn)] : undefined
        },
        can: (action, key) => !!latest.current.rowActions?.can(action, key),
        run: (action, key) => latest.current.rowActions?.run(action, key)
      } satisfies LiveRowActions } : {}
    }
  }, [bound, rows, dataColumns, keys, sortable, filterable, filters, setFilter, preset, platform, settings, sortBy, report, setNotice, rowKind])
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  useEffect(() => root ? registerLiveOutput(root, output) : undefined, [output, root])
  const onApi = useCallback((api: GridShellApi | undefined) => { apiRef.current = api }, [])
  const headerSort = useMemo<HeaderSortKey[]>(() => keys.map(key => ({ column: key.column, descending: key.descending })), [keys])
  const filterState = useRef({ bound, filters })
  filterState.current = { bound, filters }
  const funnels = useMemo<GridFunnels | undefined>(() => filterable ? {
    source: localFilterSource({ table: () => filterState.current.bound, filters: () => filterState.current.filters, apply: (column, filter) => setFilter(column, filter) }),
    filtered: new Set(filters.keys()),
    columnName: column => filterState.current.bound.columns[column]?.name
  } : undefined, [filterable, filters, setFilter])
  // What the bounds left out is shown, as a results grid shows truncated values: rows past the first, and cut cells.
  const cut = bound.cutCells > 0 ? `${formatCount(bound.cutCells)} ${bound.cutCells === 1 ? 'value was' : 'values were'} cut to ${formatCount(localTableLimits.cellChars)} characters.` : undefined
  const dropped = bound.droppedColumns > 0 ? `Showing the first ${formatCount(columns)} ${plural(columns, 'column')}.` : undefined
  const truncated = [bound.truncatedRows > 0 ? `Showing the first ${formatCount(bound.rows.length)} ${plural(bound.rows.length, 'row')}.` : undefined, dropped, cut].filter(Boolean).join(' ') || undefined
  const strip = notice ? { text: notice.text, ...notice.error ? { error: true } : { plain: true } } : truncated ? { text: truncated } : undefined
  // A card (unless `fill` gives it a full-height panel) or fitted page is as tall as its header and rows, up to `maxRows`,
  // with room for the platform's scroll bar under columns wider than it and for its strip.
  const height = (preset === 'card' && !fill) || fit ? g.headerHeight + (rows === 0 ? cardEmpty : Math.min(rows, maxRows) * g.rowHeight + (wide ? scrollbarSize() : 0)) + (strip ? g.stripHeight : 0) + 2 : undefined
  const activateActive = () => {
    const activate = latest.current.onActivateRow
    const source = sourceRef.current
    const selection = apiRef.current?.view()?.currentSelection()
    if (!activate || !source || !selection) return false
    const { row, column } = selection.active
    if (row < 0 || row >= source.table.rows.length) return false
    return activate(tableRow(source, row), column) === true
  }
  return <GridShell mountKey={`local|${state ? columnsKey : instanceKey(bound)}|${instanceKey(own)}|${sortable ? 'sortable' : 'fixed'}|${outerScroll ? 'outer' : 'inner'}|${outerScroll && stickyToolbar ? instanceKey(stickyToolbar) : ''}|${label}`} mount={mount} onApi={onApi} contents="rows"
    frameProps={{ className: 'local-grid', 'data-local-grid': preset, ...fit ? { 'data-local-fit': '' } : {}, ...height !== undefined ? { style: { height, flex: 'none' } } : {} }}
    rootProps={{
      'aria-label': label, 'data-output-view': 'live',
      ...onActivateRow ? {
        onKeyDown: event => {
          if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.key !== 'Enter') return
          if (activateActive()) { event.preventDefault(); event.stopPropagation() }
        },
        onDoubleClick: event => {
          // Only on a row: GridView's own hit test through its pointer layer (the event's target is that layer, not a cell),
          // never a header, whose border's double-click fits its column.
          if (event.button !== 0) return
          const root = event.currentTarget, hits = root.ownerDocument.elementsFromPoint(event.clientX, event.clientY)
          // A pinned header covers data rows that elementsFromPoint still includes.
          if (stickyToolbar && hits.some(element => root.contains(element) && element.closest('.rg-head'))) return
          if (!hits.some(element => root.contains(element) && gridTarget(root, element).target?.row !== undefined)) return
          if (activateActive()) { event.preventDefault(); event.stopPropagation() }
        }
      } : {}
    }} rootRef={setRoot}
    sort={headerSort} onSort={(column, add) => setKeys(current => cycleSortKeys(current, column, add, maxSortKeys, descending => ({ column, descending })))}
    {...funnels ? { funnels } : {}}
    // An empty table says so in the surface's words under the header, keeping headers, funnels and the grid's menu live.
    empty={rows === 0 ? filters.size > 0 ? localGridText.noneMatch : empty ?? 'No rows.' : undefined}
    strip={strip}
    summary={showSummary ? <SelectionSummaryBar state={localSummary} label={label} /> : undefined} />
}

export const localGridText = { noneMatch: 'No rows match the column filters. Clear Filters from the grid\'s menu shows them all again.' } as const

/** A local table's grid: a throw while rendering it stays in its frame (GridErrorBoundary), whose Retry renders it again. */
export function LocalGrid(props: LocalGridProps) {
  return <GridFrame preset={props.preset}><KeyedBody {...props} /></GridFrame>
}
const GridFrame = ({ preset, children }: { readonly preset: LocalGridPreset; readonly children: ReactNode }) =>
  <GridErrorBoundary contents="rows" frameProps={{ className: 'local-grid', 'data-local-grid': preset }}>{children}</GridErrorBoundary>
// Another kept state is another grid: its sort, selection and scroll come back together.
const KeyedBody = (props: LocalGridProps) => <LocalGridBody key={props.state ? instanceKey(props.state) : 'own'} {...props} />

export interface GrownGridProps extends LocalGridProps {
  /** The whole table, when the one shown is it filtered by the owner, so that a filter moves no column. */
  readonly sized?: LocalTableData
  /** What the owner read of the list, when it did not read all of it: a filter that reads again moves no column either. */
  readonly part?: string
}
/** A LocalGrid whose owner reads its table again (useGrownColumns). */
export function GrownGrid(props: GrownGridProps) {
  return <GridFrame preset={props.preset}><GrownBody {...props} /></GridFrame>
}
function GrownBody({ sized, part, ...props }: GrownGridProps) {
  useGrownColumns(sized ?? props.table, props.state, part)
  return <KeyedBody {...props} />
}
