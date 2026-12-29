import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { liveProbes, type LiveProbeId, type LiveTone } from '../../../shared/live/catalog'
import type { LiveFacet } from '../../../shared/live/schema'
import { onUnexpectedError } from '../core/errors'
import { useWorkbench } from '../core/WorkbenchContext'
import { beginCopy } from '../grid/copy-generation'
import GridShell, { GridErrorBoundary, instanceKey, type GridFunnels, type GridShellApi, type GridSpec } from '../grid/GridShell'
import type { GridView } from '../grid/GridView'
import type { StartMost } from '../grid/measure'
import { registerLiveOutput, type LiveOutput, type LiveRowActions } from '../menus/targets'
import { formatCount, plural } from '../results/status'
import { liveFilterSource, type LiveValueFilter } from './live-filter'
import { LiveGrid, liveGridText, type LiveGridSnapshot, type LiveGridState } from './LiveGrid'
import type { LiveHandle } from './LiveService'

/**
 * Value filters the owner sends to the backend as the source's args (an Activity Monitor pane's ActivityColumnFilter):
 * the headers of `columns` get the results grid's funnel, which opens ColumnFilterPopover over the source's facets.
 */
export interface LiveFilters {
  /** Catalogue column ids the source filters by value. */
  readonly columns: readonly string[]
  /** The filters on, by catalogue column id. */
  readonly filters: readonly ({ readonly column: string } & LiveValueFilter)[]
  /** A column's most frequent values in the last sample. */
  facet(column: string): LiveFacet | undefined
  /** A column's new filter; undefined takes it off. */
  apply(column: string, filter: LiveValueFilter | undefined): void
  /** Takes every column's filter off (Clear Filters). */
  clear(): void
  /** The most values one filter holds. */
  readonly maxValues: number
}

export interface LiveGridPaneProps {
  readonly live: LiveHandle
  readonly probe: LiveProbeId
  /** The table's index in the probe's catalogue entry. */
  readonly table?: number
  /** The grid's accessible name ("Sessions"), which its label starts with ("Sessions, 12 rows, 9 columns"); read when the grid is built. */
  readonly label: string
  /** What a screen reader hears for a toned row ("blocked"). */
  readonly toneLabel?: (tone: LiveTone) => string | undefined
  /** Scroll, widths and selection, and where the live grid was (follow tail, rows seen, the selected rows' keys), kept by
   *  the owner across remounts; the pane keeps its own otherwise. */
  readonly state?: LiveGridState
  /** The new-rows button's text for a count; "n new rows · Jump to latest" by default (an SSIS log names messages). */
  newRowsLabel?(count: number): string
  /** The LiveGrid, for the owner's commands (sort, copy, save) and its snapshot (the selection and the active row's key);
   *  undefined once the pane unmounts. */
  onGrid?(grid: LiveGrid | undefined): void
  /** Header funnels for the columns the source filters; none without it. Its presence is read when the grid is built. */
  readonly filters?: LiveFilters
  /**
   * Query Output's context menu and keys (view `live`: Ctrl+C, Ctrl+Shift+C, Ctrl+A, Ctrl+S, Alt+Down and Ctrl+F run the
   * catalogue's output.* commands, remappable in Shortcut Mapping); false for an owner with a menu of its own (SSIS
   * Operations), whose grid serves its own Ctrl+C, Ctrl+Shift+C and Ctrl+A.
   */
  readonly contextMenu?: boolean
  /** False for a table whose order is its meaning (Blocking's chains in tree order): no header sort, no Sort items. */
  readonly sortable?: boolean
  /** By catalogue column id, a text the column's first width always has room for (the longest of a fixed set of words, a whole
   *  time): the first sample sizes the columns, and may hold only short ones. Read when the grid is built. */
  readonly widest?: Readonly<Record<string, string>>
  /** By catalogue column id, the most a column's first width takes, as LocalGrid's. */
  readonly startMost?: Readonly<Record<string, StartMost>>
  /** The rows are what the owner's commands act on (Job Activity Monitor, Activity Monitor's session panes): none is picked
   *  but by the user, and a picked row that leaves leaves the selection (LiveGridOptions). Read when the grid is built. */
  readonly pickedRows?: boolean
  /** Whether a whole column can be selected from its header or with Ctrl+Space (true by default; false in Job Activity Monitor). Read when the grid is built. */
  readonly columnSelection?: boolean
  /** With `pickedRows`, the groups of columns that tell a row from a later one with its key (LiveGridOptions). Read when the grid is built. */
  readonly identity?: readonly (readonly string[])[]
  /** The column (its index in the probe's table) that takes the room the others leave: a log's message. Read when the grid is built. */
  readonly fillColumn?: number
  /** Find in Results (Ctrl+F) in this grid: the owner's own filter box, since a live view has no Find. */
  onFind?(): void
  /** Why the owner's view reads nothing, once it knows (its server is disconnected): shown in place of the rows, in the
   *  owner's words instead of the grid's. */
  readonly stopped?: string
  /** The owner's actions on the active row, offered in Query Output's menu and by their commands (an Activity Monitor
   *  pane's Details and Kill Process). Its presence and kind are read when the grid is built. */
  readonly rows?: LiveRowActions
  /** A click or Enter on a link cell (a column of role `link`, such as the Activity Monitor's Agent Job): the owner opens what
   *  the active row names. Without it no cell is a link. Its presence is read when the grid is built. */
  onOpenLink?(): void
  /** Hands the owner a way to open a filtered column's funnel from its own toolbar (Job Activity Monitor's Category ▾), by catalogue column id;
   *  undefined once the grid is gone. */
  onFunnelOpener?(open: ((columnId: string) => void) | undefined): void
}

const defaultNewRows = (count: number) => `${formatCount(count)} new ${plural(count, 'row')} · Jump to latest`
const indexesOf = (ids: readonly string[], columns: readonly { readonly id: string }[]) =>
  new Set(ids.map(id => columns.findIndex(column => column.id === id)).filter(index => index >= 0))

/**
 * A live table in the results grid (GridShell, the shell ResultGrid mounts): the same header with its sort buttons and
 * funnels (ColumnFilterPopover), selection, keys, column sizing, copy and Query Output's menu. Only the source differs: a
 * LiveGrid swaps in each revision (key-stable selection, tones, follow tail), the backend sorts and filters each sample by
 * the source's args, and the grid says so when its rows are gone. This adds the "n new rows" button. Until the view's
 * first sample the grid area is empty.
 */
function LiveGridBody({ live, probe, table = 0, label, toneLabel, state, newRowsLabel = defaultNewRows, onGrid, filters, contextMenu = true, sortable = true, pickedRows = false, columnSelection = true, identity, fillColumn, widest, startMost, onFind, stopped, rows: rowActions, onOpenLink, onFunnelOpener }: LiveGridPaneProps) {
  const { commands, settings } = useWorkbench()
  const columns = liveProbes[probe]?.tables?.[table]?.columns ?? []
  const [grid, setGrid] = useState<LiveGrid>()
  const [notice, setNotice] = useState<string>()
  const apiRef = useRef<GridShellApi | undefined>(undefined)
  const latest = useRef({ toneLabel, onGrid, filters, label, onFind, rowActions, onOpenLink })
  latest.current = { toneLabel, onGrid, filters, label, onFind, rowActions, onOpenLink }
  const rowKind = rowActions?.kind
  const report = useCallback((what: string) => (result: { ok: boolean; error?: string; code?: string } | undefined) =>
    setNotice(result && !result.ok && result.code !== 'CANCELLED' ? `Could not ${what}: ${result.error}` : undefined), [])
  const mount = (create: (spec: GridSpec) => GridView) => {
    const own: LiveGridState = state ?? { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false }
    const created: LiveGrid = new LiveGrid({
      live, probe, table, state: own, api: window.varia, pickedRows, columnSelection, ...identity ? { identity } : {},
      createView: (first, hooks) => create({
        handle: first.handle, descriptor: first.descriptor, state: own,
        // No SQL type hints: a live catalogue's columns name a type without its length, so a header would invent one
        // ("nvarchar(max)"), and live views follow SSMS's monitors, whose headers are names alone.
        entry: 'live', resultNumber: 1, resultCount: 1, label, followTail: first.mode === 'append', showTypes: false,
        ...widest ? { widest: columns.map(column => Object.hasOwn(widest, column.id) ? widest[column.id] : undefined) } : {},
        ...startMost ? { startMost: columns.map(column => Object.hasOwn(startMost, column.id) ? startMost[column.id] : undefined) } : {},
        // With Query Output's menu its keys are the catalogue's (outputGridFocus); without, the grid serves its own.
        clipboardKeys: !contextMenu, pickedRows, columnSelection, growColumns: true, fillColumn,
        // The header sorts a snapshot table as a results grid's does; the backend sorts each sample (the probe's sort).
        sortable: sortable && first.mode === 'snapshot',
        onSelection: hooks.onSelection, onViewport: hooks.onViewport,
        ...hooks.unplaced ? { unplaced: hooks.unplaced } : {},
        // Edit › Copy's copy event: output.copy, as in a results grid, or the grid's own copy without the menu.
        onCopy: headers => {
          if (contextMenu) void commands.execute(headers ? 'output.copyWithHeaders' : 'output.copy', undefined, 'keybinding')
          else { beginCopy(); void created.copy(headers ?? settings.getSnapshot().values['queryResults.grid.copyColumnHeaders'], undefined, settings.getSnapshot().values['queryResults.grid.copyMultiline']).then(report('copy the rows'), onUnexpectedError) }
        },
        onEscape: () => false,
        // A link cell's click selects its row first, so the owner reads the active row.
        ...latest.current.onOpenLink ? { onOpenValue: () => latest.current.onOpenLink?.() } : {},
        toneLabel: tone => latest.current.toneLabel?.(tone)
      })
    })
    setGrid(created)
    latest.current.onGrid?.(created)
    return () => {
      latest.current.onGrid?.(undefined)
      created.dispose()
      setGrid(undefined)
    }
  }
  const snapshot = useSyncExternalStore(grid?.subscribe ?? noSubscribe, grid?.getSnapshot ?? noSnapshot)
  // The header shows the sort the backend applies (the probe's).
  const headerSort = useMemo(() => grid?.headerSort(snapshot.sort) ?? [], [grid, snapshot.sort])
  const filterKey = filters ? filters.columns.join('\u001f') + '|' + filters.filters.map(item => item.column).join('\u001f') : undefined
  // By content: owners build these lists each render.
  const funnels = useMemo<GridFunnels | undefined>(() => filters && {
    filterable: indexesOf(filters.columns, columns),
    filtered: indexesOf(filters.filters.map(item => item.column), columns),
    columnName: column => columns[column]?.name,
    source: liveFilterSource({
      columnId: column => { const id = columns[column]?.id; return id && latest.current.filters?.columns.includes(id) ? id : undefined },
      facet: id => latest.current.filters?.facet(id),
      filterOf: id => latest.current.filters?.filters.find(item => item.column === id),
      apply: (id, filter) => latest.current.filters?.apply(id, filter),
      maxValues: filters.maxValues
    })
  }, [filterKey, columns])
  // Query Output's menu and commands, in this grid (OutputTarget view `live`).
  const output = useMemo<LiveOutput | undefined>(() => {
    if (!grid) return undefined
    const view = () => apiRef.current?.view()
    const rows = () => !!grid.shown && grid.shown.descriptor.rowsAvailable > 0 && columns.length > 0
    return {
      sortable: sortable && grid.sortable,
      filterable: !!latest.current.filters?.columns.length,
      hasRows: rows,
      hasSelection: () => rows() && !!view()?.currentSelection(),
      hasSingleColumnSelection: () => rows() && grid.hasSingleColumnSelection(),
      activeColumn: () => view()?.currentSelection()?.active.column,
      columnName: column => columns[column]?.name,
      canSort: column => sortable && grid.canSort(column),
      find: () => latest.current.onFind?.(),
      canFind: () => !!latest.current.onFind,
      canFilter: column => !!view()?.canFilter(column),
      sorted: () => (grid.getSnapshot().sort?.length ?? 0) > 0,
      filtered: () => (latest.current.filters?.filters.length ?? 0) > 0,
      copy: (headers, format, options) => {
        void grid.copy(headers, format, settings.getSnapshot().values['queryResults.grid.copyMultiline'], options).then(result => {
          if (!result) return
          if (!result.ok) { report('copy the rows')(result); return }
          const { bytes, nullsOmitted = 0 } = result.value
          if (format === 'sqlIn' && bytes === 0) {
            setNotice(nullsOmitted > 0 ? `Selection contains only NULL values (${nullsOmitted} omitted).` : 'Selection contains no values to copy.')
          } else if (format === 'sqlIn' && nullsOmitted > 0) {
            setNotice(`Copied SQL IN list (${nullsOmitted} ${nullsOmitted === 1 ? 'NULL value' : 'NULL values'} omitted).`)
          } else {
            setNotice(undefined)
          }
        }, onUnexpectedError)
      },
      selectAll: () => view()?.selectAll(),
      sort: (column, descending, add) => grid.sortBy(column, descending, add),
      clearSort: () => grid.sortBy(undefined),
      fitColumn: column => view()?.fitColumn(column),
      filterColumn: column => apiRef.current?.openFunnel(column),
      clearFilters: () => latest.current.filters?.clear(),
      save: () => { void grid.save(latest.current.label).then(report('save the rows'), onUnexpectedError) },
      // The owner's latest actions: it builds them each render.
      ...rowKind ? { rows: { kind: rowKind, can: action => !!latest.current.rowActions?.can(action), run: action => latest.current.rowActions?.run(action) } satisfies LiveRowActions } : {}
    }
  }, [grid, columns, report, sortable, rowKind])
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  useEffect(() => output && root && contextMenu ? registerLiveOutput(root, output) : undefined, [output, root, contextMenu])
  const funnelOpener = useRef(onFunnelOpener)
  funnelOpener.current = onFunnelOpener
  const onApi = useCallback((api: GridShellApi | undefined) => {
    apiRef.current = api
    funnelOpener.current?.(api ? columnId => { const column = columns.findIndex(item => item.id === columnId); if (column >= 0) apiRef.current?.openFunnel(column) } : undefined)
  }, [columns])
  // The grid can no longer read its rows: say why, rather than leave cells that read as loading.
  const gone = stopped ?? (snapshot.lost ? liveGridText.lost : snapshot.released ? liveGridText[snapshot.released] : undefined)
  return <GridShell mountKey={`${probe}|${table}|${instanceKey(live)}|${state ? instanceKey(state) : 0}`} mount={mount} onApi={onApi} contents="rows"
    frameProps={{ className: 'live-grid', 'data-live-probe': probe, 'data-live-table': table }}
    rootProps={{ 'aria-label': label, ...contextMenu ? { 'data-output-view': 'live' } : {} }} rootRef={setRoot}
    sort={headerSort} onSort={(column, add) => grid?.cycleSort(column, add)} {...funnels ? { funnels } : {}}
    gone={gone} strip={notice ? { text: notice, error: true } : undefined} {...contextMenu ? {} : { whitespace: 'none' as const }}>
    {snapshot.newRows > 0 && <button className="live-grid-new-rows" onClick={() => grid?.jumpToEnd()}>{newRowsLabel(snapshot.newRows)}</button>}
  </GridShell>
}

/** A live table's grid: a throw while rendering it stays in its frame (GridErrorBoundary), whose Retry renders it again. */
export function LiveGridPane(props: LiveGridPaneProps) {
  return <GridErrorBoundary contents="rows" frameProps={{ className: 'live-grid', 'data-live-probe': props.probe, 'data-live-table': props.table ?? 0 }}><LiveGridBody {...props} /></GridErrorBoundary>
}

const noSubscribe = () => () => {}
const empty: LiveGridSnapshot = { newRows: 0, following: true, lost: false }
const noSnapshot = () => empty
