// A live table in a grid (docs/ipc.md, Live subscriptions, LiveGrid): GridView over the result a LiveService view's
// table holds now. A snapshot table's next revision swaps in place and keeps the user's rows (the active cell, each
// block and the first row shown follow their keys, which the backend tracks for the grid); a selected row that left the
// source stays one revision, muted (with `pickedRows` it leaves the selection at once). An append table grows in place and follows its tail while the view is at the end;
// when the user scrolls up, the rows that arrive since are counted for a "n new rows" button. A roll or restart swaps to
// the new segment. Copy reads the revision the grid shows (the backend leases it, so a retire mid-copy loses nothing);
// Save writes the table's newest revision once the file is chosen, since the samples retire the one shown while the
// dialog is open.
import type { ApiResult, CopyFormat, ResultsFormat, ResultsJobResult, SavedResults, SqlDialect, VariaApi } from '../../../shared/contracts'
import { resolveCopyFormat, type CopyMultilineMode } from '../../../shared/results/text-writer'
import { gridLimits } from '../grid/constants'
import { portBusy } from '../grid/data'
import { cycleSortKeys, sortKeysBy } from '../grid/sort-keys'
import { limits, type ErrorCode } from '../../../shared/ipc/wire/protocol'
import { liveProbes, type LiveProbeId, type LiveTableSpec } from '../../../shared/live/catalog'
import type { LiveSort } from '../../../shared/live/schema'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import { browserTimers, type Timers } from '../core/timers'
import type { Disposable } from '../core/types'
import type { GridViewport, HeaderSortKey } from '../grid/GridView'
import { blockRange, copyPlan, hasOverlappingCopyBlocks, isSingleCellSelection, isSingleColumnSelection, overlappingSelectionMessage, type GridSelection } from '../grid/selection'
import { pickedSelection, type RowMap } from '../grid/swap'
import type { ResultHandle, RowWindow } from '../results/ResultClient'
import type { GridViewState } from '../results/ResultsService'
import { FLAG_CAPPED, FLAG_ERROR, FLAG_NULL } from '../results/worker-protocol'
import { isTransientResultError, sameSort, type LiveHandle, type LiveTable } from './LiveService'
import { visibleColumnCount } from '../grid/hidden-columns'

/** A column the header sorts and a sibling's sort may name: neither the row's tone nor a hidden identity column. */
const isDataColumn = (column: LiveTableSpec['columns'][number]): boolean => column.role !== 'tone' && column.role !== 'hidden'

/** The parts of GridView a LiveGrid drives (tests use a stand-in). */
export interface LiveGridView extends Disposable {
  swap(handle: ResultHandle, descriptor: LiveTable['descriptor'], mapRow: RowMap, o?: { readonly muted?: readonly number[]; readonly top?: number; readonly unplaced?: readonly number[] }): void
  setUnplaced?(rows: readonly number[]): void
  prepare(handle: ResultHandle, firstRow: number, signal?: AbortSignal): Promise<void>
  revealEnd(): void
  currentSelection(): GridSelection | undefined
  clearSelection(): void
  peekRow(row: number, columns: readonly number[]): readonly (string | null)[] | undefined
  lastViewport(): GridViewport | undefined
}
/** What the grid tells its LiveGrid; the shell passes these to GridView's options. */
export interface LiveGridHooks {
  onViewport(viewport: GridViewport): void
  onSelection(selection: GridSelection | undefined): void
  /** Rows whose restored key is pinned (not yet placed in this revision), passed into GridView before its first paint. */
  readonly unplaced?: readonly number[]
}
export interface LiveGridSnapshot {
  /** The table the grid shows: undefined until the view's first sample of it. */
  readonly table?: LiveTable
  /** An append table: rows that arrived since the view left its last row; 0 while it follows the tail. */
  readonly newRows: number
  readonly following: boolean
  /** The sort this grid's table has (the probe's keys for it, by catalogue column id). */
  readonly sort?: readonly LiveSort[]
  /** The shown result is lost (the backend restarted): the pane says so, since the grid can no longer read its rows. */
  readonly lost: boolean
  /** The shown result was released because the view's subscription ended: `dormant` while the view is hidden long enough
   *  to stop (it subscribes again when shown), `stopped` otherwise (a failure, a Reconnect, its tab's disconnect). */
  readonly released?: 'dormant' | 'stopped'
  /** The grid's selection as it last reported it, including where a swap moved it. */
  readonly selection?: GridSelection
  /** The active row's key (its key columns' stored texts joined with U+001F), once the grid knows it: what an owner's
   *  details pane, Kill or context menu acts on. While a swap waits for the backend to say where the selected row went,
   *  it is that row's key, not the key of the row now at its index. */
  readonly activeKey?: string
}
/** What an owner keeps across remounts: the grid's own state, and where the live grid was in the result it showed
 *  (`seenIn` and `keysIn` name that result, generation:resultId). */
export interface LiveGridState extends GridViewState {
  /** An append table scrolled up: the rows its segment had when the view left its last row. */
  seenRows?: number
  seenIn?: string
  /** The selected rows' keys, so a remount over a newer revision follows the same rows. */
  keys?: readonly (readonly [number, string])[]
  keysIn?: string
  /** `pickedRows`: the row keys read in that result, so a remount over a newer one keeps exactly the picked rows. */
  rowKeys?: ReadonlyMap<number, string>
  /** `identity`: what those rows' identity columns read. */
  rowIdentities?: ReadonlyMap<number, RowIdentity>
  /** How many rows that result had, and whether `rowKeys` came from a read of them all rather than of a few. */
  rowCount?: number
  allKeys?: boolean
}
export interface LiveGridOptions {
  readonly live: Pick<LiveHandle, 'table' | 'onTick' | 'track' | 'setProbe' | 'probeOptions' | 'subscribe' | 'getSnapshot'>
  readonly probe: LiveProbeId
  /** The table's index in the probe's catalogue entry (0 by default). */
  readonly table?: number
  /** The table's catalogue entry; the shipped catalogue's by default. */
  readonly spec?: LiveTableSpec
  /**
   * The rows are what the owner's commands act on (Job Activity Monitor, Activity Monitor's session panes; GridView's
   * `pickedRows`, which the created view has too). A snapshot revision then swaps in only once its rows' keys are read,
   * so every picked row is placed by its own key, and one that left the source leaves the selection at once, also while
   * it is still shown muted.
   */
  readonly pickedRows?: boolean
  /** GridView's `columnSelection`, which the created view has too. */
  readonly columnSelection?: boolean
  /** With `pickedRows`, groups of columns (catalogue ids) that tell a row from a later one with the same key, since SQL Server
   *  reuses session ids: a picked row stays while the texts of any one group are unchanged, and has left, as if its key had, once
   *  every group changed. A group after the first says nothing while its first column is NULL. */
  readonly identity?: readonly (readonly string[])[]
  /** Kept by the owner across remounts; the grid writes where it is into it. */
  readonly state?: LiveGridState
  /** Builds the grid once the table's first result is there (a GridView over the shell's root in the app). */
  createView(table: LiveTable, hooks: LiveGridHooks): LiveGridView
  readonly api?: Pick<VariaApi, 'copyResults' | 'saveResults'>
  readonly newId?: () => string
  readonly timers?: Timers
}

/** A snapshot revision waits at most this long for its first rows to be read before it swaps in anyway. */
export const prepareMs = 250

/** What the pane shows, and Copy and Save answer, when the shown result is gone. */
export const liveGridText = {
  lost: 'This live view lost its rows because the SQL backend restarted.',
  stopped: 'This live view stopped; its rows are no longer available.',
  dormant: 'Paused while hidden; the rows come back when the view is shown.'
} as const

/** The failures that mean a job's result was gone (released, lost or never there), rather than that the job failed. */
const goneCodes: ReadonlySet<ErrorCode> = new Set(['RESULT_UNAVAILABLE', 'RESULT_RELEASED', 'RESULT_NOT_FOUND', 'NOT_FOUND', 'BACKEND_LOST', 'BACKEND_UNAVAILABLE'])
const unitSeparator = '\u001f'
const resultKey = (table: LiveTable) => `${table.descriptor.generation}:${table.descriptor.resultId}`

/**
 * Where each row of the shown revision went, from the rows whose keys the grid knew and where the backend says the
 * tracked keys are now (`tracked.keys[i]` is at `tracked.rows[i]`, −1 when gone). A row whose key the grid did not know,
 * or did not send yet, keeps its index: the grid cannot tell where it went, and the map's `known` says so (the search for
 * a gone active row's neighbour passes such rows over).
 */
export function trackedRowMap(known: ReadonlyMap<number, string>, tracked: LiveTable['tracked']): RowMap {
  if (!tracked?.keys || tracked.keys.length !== tracked.rows.length) return row => row
  const moved = new Map<string, number>()
  tracked.keys.forEach((key, index) => moved.set(key, tracked.rows[index]))
  const placed = (row: number) => { const key = known.get(row); return key === undefined ? undefined : moved.get(key) }
  return Object.assign((row: number) => placed(row) ?? row, { known: (row: number) => placed(row) !== undefined })
}
/** The keys a revision's tracked rows answer (none without the answered list's keys). */
function answeredKeys(tracked: LiveTable['tracked']): ReadonlySet<string> {
  return new Set(tracked?.keys && tracked.keys.length === tracked.rows.length ? tracked.keys : [])
}
/** A row's text for each `identity` group; undefined for a group that says nothing about the row. */
export type RowIdentity = readonly (string | undefined)[]
/** Row keys known in a revision, and whether they came from a read of all its rows rather than of some. */
interface RowKeys { readonly keys: ReadonlyMap<number, string>; readonly all: boolean; /** With `identity`. */ readonly identities?: ReadonlyMap<number, RowIdentity> }
/**
 * Where picked rows went, from the keys known in the old revision (of `count` rows) and those read in `next`; a row that left
 * the source is in no place, though `next` still shows it. When either revision's keys were not all read, where a picked row
 * went may be unknown: then none of them is placed, as the owner's commands would go on with some of the picked rows only,
 * and nothing would say so.
 */
function pickedMap(selection: GridSelection | undefined, before: RowKeys, count: number, next: LiveTable, after: RowKeys): RowMap {
  const gone = new Set(next.departed), places = new Map([...after.keys].map(([row, key]) => [key, gone.has(row) ? -1 : row] as const))
  const untold = (row: number) => { const key = before.keys.get(row); return key === undefined ? !before.all : !after.all && !places.has(key) }
  const partly = (block: GridSelection['blocks'][number]) => {
    const { top, bottom } = blockRange(block, count, 1)
    for (let row = top; row <= bottom; row++) if (untold(row)) return true
    return false
  }
  if (!(before.all && after.all) && selection?.blocks.some(partly)) return () => -1
  return row => {
    const at = places.get(before.keys.get(row) ?? '') ?? -1
    if (at < 0 || !after.identities) return at
    const was = before.identities?.get(row), now = after.identities.get(at)
    return was?.some((text, group) => text !== undefined && text === now?.[group]) ? at : -1
  }
}
/** The rows a selection holds across a swap: the active row and each block of cells' or rows' anchor and focus rows. */
export function selectedRows(selection: GridSelection | undefined): number[] {
  if (!selection) return []
  const rows = new Set([selection.active.row])
  for (const block of selection.blocks) {
    if (block.kind === 'columns' || block.kind === 'all') continue
    rows.add(block.anchor.row)
    rows.add(block.focus.row)
  }
  return [...rows]
}
/**
 * The rows a grid follows across revisions, each once, within the rows, at most limits.live.trackedKeys: first the
 * selected rows (selectedRows; the backend keeps these one revision when they leave), then the active row's neighbours
 * (where the selection goes when the active row leaves) and the first row shown, unless that is the first row: a view at
 * the top stays at the top. `selected` counts the selected rows at the front.
 */
export function wantedRows(selection: GridSelection | undefined, viewport: GridViewport | undefined): { rows: number[]; selected: number } {
  const inside = (row: number) => row >= 0 && (!viewport || row < viewport.rows)
  const selected = selectedRows(selection).filter(inside)
  const rows = new Set(selected)
  if (selection) for (const row of [selection.active.row + 1, selection.active.row - 1]) if (inside(row)) rows.add(row)
  if (viewport && viewport.rows > 0 && viewport.firstRow > 0) rows.add(viewport.firstRow)
  const list = [...rows].slice(0, limits.live.trackedKeys)
  return { rows: list, selected: Math.min(selected.length, list.length) }
}
/** A row's key as the backend builds it: the key columns' stored texts (NULL as empty) joined with U+001F; undefined when
 *  a cell could not be read or was cut. `columns` are the key columns' indexes; the window holds [colStart, colEnd). */
export function keyOfRow(window: RowWindow, row: number, columns: readonly number[]): string | undefined {
  if (row < window.first || row >= window.first + window.count) return undefined
  const width = window.colEnd - window.colStart, texts: string[] = []
  for (const column of columns) {
    const index = (row - window.first) * width + column - window.colStart
    const flags = window.flags[index]
    if (flags & (FLAG_ERROR | FLAG_CAPPED)) return undefined
    texts.push(flags & FLAG_NULL ? '' : window.text[index])
  }
  const key = texts.join(unitSeparator)
  return key.length <= limits.live.keyCharacters ? key : undefined
}
/** A row's text for one `identity` group, from the windows that hold its columns; undefined when a cell could not be read or was
 *  cut, or, for a group that says nothing without its first column (`needsFirst`), when that is NULL. */
function identityOf(windows: readonly RowWindow[], row: number, columns: readonly number[], needsFirst: boolean): string | undefined {
  const texts: string[] = []
  for (const [at, column] of columns.entries()) {
    const window = windows.find(item => column >= item.colStart && column < item.colEnd)
    const text = window && keyOfRow(window, row, [column])
    if (text === undefined || needsFirst && at === 0 && text === '') return undefined
    texts.push(text)
  }
  return texts.join(unitSeparator)
}
/** Groups sorted rows (or columns) into reads of at most `span` rows each. */
export function readSpans(rows: readonly number[], span: number): { first: number; count: number }[] {
  const sorted = [...new Set(rows)].sort((a, b) => a - b), spans: { first: number; count: number }[] = []
  for (const row of sorted) {
    const last = spans.at(-1)
    if (last && row - last.first < span) last.count = row - last.first + 1
    else spans.push({ first: row, count: 1 })
  }
  return spans
}

export class LiveGrid extends SnapshotStore<LiveGridSnapshot> implements Disposable {
  private readonly o: LiveGridOptions
  private readonly index: number
  private readonly spec: LiveTableSpec
  private readonly keyColumns: number[]
  /** `identity`'s groups as column indexes, and the spans of columns their reads take. */
  private readonly identityGroups: number[][]
  private readonly identitySpans: { readonly first: number; readonly count: number }[]
  private view: LiveGridView | undefined
  private table: LiveTable | undefined
  /** Row → key, for rows of the shown revision whose keys are known (read, or placed there by tracking). */
  private known = new Map<number, string>()
  /** `pickedRows`: every row of the shown revision was read for `known`, not just the ones `track` follows. */
  private allKnown = false
  /** `identity`: what the shown revision's rows read. */
  private identities: ReadonlyMap<number, RowIdentity> | undefined
  /**
   * Row → key, for selected rows whose key the grid knew before a swap that the backend had not answered yet (it sampled
   * under an older track list) and that the new revision does not hold at the same index, as far as it was read: the
   * selection stays there without a highlight, and the grid goes on following the key it knew, and moves the selection
   * once a revision says where that key went. A choice of the user's replaces them: they chose by what they see.
   */
  private pinned = new Map<number, string>()
  /** Bumps on every swap: reads of an older revision's keys are dropped. */
  private revision = 0
  private sent: { readonly keys: readonly string[]; readonly linger: number } = { keys: [], linger: 0 }
  private reading = false
  private again = false
  private queued = false
  /** A swap is reporting where it moved the selection: that is no choice of the user's. */
  private swapping = false
  private following: boolean
  /** The rows there were when the view left its last row. */
  private seenRows = 0
  private selection: GridSelection | undefined
  /** The rows the grid's last frame had (the new segment's after a swap, until its first frame). */
  private viewRows = 0
  /** The shown table's handle this grid listens to (its state: lost, released), and how to stop. */
  private watched: { readonly handle: LiveTable['handle']; readonly stop: () => void } | undefined
  /** A snapshot revision whose first rows are being read before it swaps in (`due`: read, or waited for long enough), and
   *  with `pickedRows` its rows' keys, which it always waits for. `at`: the keys it holds at the selected rows it does not
   *  answer (undefined: could not be read). */
  private pending: { readonly table: LiveTable; readonly abort: AbortController; readonly at: Map<number, string | undefined>; timer: unknown; due?: boolean; keys?: RowKeys } | undefined
  /** `pickedRows`: the last read of a revision's keys (a revision's are read after the ones before it). */
  private keysRead: Promise<unknown> = Promise.resolve()
  /** `pickedRows`: the result a remounted grid places its kept selection in before it is built (`reading`: its keys are
   *  being read; else it was gone before they were, and the grid waits for a newer one). */
  private resuming: { readonly table: LiveTable; reading: boolean } | undefined
  private readonly timers: Timers
  private readonly stopTick: Disposable
  private readonly stopLive: () => void
  private disposed = false

  constructor(o: LiveGridOptions) {
    super({ newRows: 0, following: o.state?.following ?? true, lost: false })
    this.o = o
    this.index = o.table ?? 0
    this.timers = o.timers ?? browserTimers
    this.following = o.state?.following ?? true
    const spec = o.spec ?? liveProbes[o.probe]?.tables?.[this.index]
    if (!spec) throw new Error('The probe has no such table.')
    this.spec = spec
    this.keyColumns = spec.mode === 'snapshot' ? spec.key.map(id => spec.columns.findIndex(column => column.id === id)) : []
    this.identityGroups = (o.pickedRows && o.identity || []).map(group => group.map(id => spec.columns.findIndex(column => column.id === id)))
    if (this.identityGroups.some(group => group.includes(-1))) throw new Error('The table has no such identity column.')
    // The columns can be far apart, with every cell between them: only those close together share a read.
    this.identitySpans = readSpans(this.identityGroups.flat(), 4)
    // After each applied tick, before it is acknowledged: the grid shows the newest revision when the next one is written.
    this.stopTick = o.live.onTick(() => { try { this.sync() } catch (error) { onUnexpectedError(error) } })
    // The view's status says why a released result is gone (dormant or stopped), and its settings hold the sort.
    this.stopLive = o.live.subscribe(() => this.changed())
    this.sync()
    // A probe sorted before this grid was built (a remount) shows its sort from the start.
    this.changed()
  }

  /** The table the grid shows, if any. */
  get shown(): LiveTable | undefined { return this.table }

  /** Selects nothing until the user does (GridView.clearSelection): what the owner changed took the chosen row away. */
  clearSelection(): void { this.view?.clearSelection() }
  /** Scrolls to the last row; follow tail goes on from there. */
  jumpToEnd(): void {
    this.view?.revealEnd()
  }

  /**
   * Sorts this grid's snapshot table by a shown column (its index) or a catalogue column id; `undefined` goes back to the
   * source's order. The backend sorts, and its next revision arrives sorted: the probe's sort setting holds a key for
   * this table (`table`), so the probe's other tables keep theirs. A probe-wide key (no table) gives way to it here, and
   * stays on the other tables as their own keys. With `add` the column becomes a further key (Then Sort).
   */
  sortBy(column: number | string | undefined, descending = false, add = false): void {
    if (this.spec.mode !== 'snapshot') return
    if (column === undefined) return this.setSort([])
    const id = this.sortColumn(column)
    // Then Sort: the column becomes the last key, as in a results grid (the shared sortKeysBy).
    if (id) this.setSort(sortKeysBy(this.sortOf() ?? [], id, descending ? 'descending' : 'ascending', add, limits.live.sortColumns, key(id)))
  }
  /**
   * A header's sort button, as in a results grid (the shared cycleSortKeys, which ResultsService.cycleSort uses): without
   * `add` only the sole key cycles (ascending, descending, unsorted) and any other click sorts by the column alone,
   * ascending; with `add` the column becomes a further key, or its key cycles (ascending, descending, removed). At most
   * limits.live.sortColumns keys for this table: the oldest goes first.
   */
  cycleSort(column: number | string, add = false): void {
    if (this.spec.mode !== 'snapshot') return
    const id = this.sortColumn(column)
    if (id) this.setSort(cycleSortKeys(this.sortOf() ?? [], id, add, limits.live.sortColumns, key(id)))
  }
  /** Whether a shown column sorts (never the tone or a hidden column). */
  canSort(column: number): boolean { return this.sortable && this.sortColumn(column) !== undefined }
  /** Whether the header sorts this table: snapshot tables only, since an append table keeps its arrival order. */
  get sortable(): boolean { return this.spec.mode === 'snapshot' }
  /** This table's sort as its header shows it: shown column indexes, in order. */
  headerSort(sort: readonly LiveSort[] | undefined = this.getSnapshot().sort): HeaderSortKey[] {
    // A hidden column has no header to mark, so a key on it (or on the tone) shows nowhere.
    return (sort ?? []).flatMap(key => { const column = this.spec.columns.findIndex(item => item.id === key.column); return column < 0 || !isDataColumn(this.spec.columns[column]!) ? [] : [{ column, descending: key.descending }] })
  }
  /** A shown column index or catalogue id as a sortable column's id (never the tone or a hidden column). */
  private sortColumn(column: number | string): string | undefined {
    const spec = typeof column === 'number' ? this.spec.columns[column] : this.spec.columns.find(item => item.id === column)
    return spec && isDataColumn(spec) ? spec.id : undefined
  }
  /** Replaces this table's keys in the probe's sort setting; the probe's other tables keep theirs. */
  private setSort(own: readonly { readonly column: string; readonly descending: boolean }[]): void {
    // Each table has its own limits.live.sortColumns keys: this one's never evict a sibling's (the probe sort holds both).
    const sort = [...own.slice(-limits.live.sortColumns).map(key => ({ column: key.column, descending: key.descending, table: this.index })), ...this.siblingKeys()]
    this.o.live.setProbe(this.o.probe, { sort: sort.length > 0 ? sort : undefined })
    this.changed()
  }

  /**
   * The active row's stored texts (NULL as null) for these catalogue column ids, read from the revision the grid shows:
   * what an owner's row actions (the Activity Monitor's Details and Kill Process) act on. Undefined without a row, when a
   * cell could not be read whole, or when the row at the active index is not the row whose key the grid follows (a swap
   * the backend has not placed yet), so an action never names a row the user did not choose. A revision that swaps in
   * during the read changes nothing: what was read is the row as it was chosen, and when the swap released the revision
   * being read, the row is read again from the new one, only while the grid still follows the same key there.
   */
  async activeRow(columns: readonly string[]): Promise<Readonly<Record<string, string | null>> | undefined> {
    return this.readActiveRow(columns, undefined, 3)
  }
  /** `activeRow` from the rows the grid has in memory, at once: whether an action applies to a row a right-click has just made active.
   *  Undefined also while its cells are not all there yet. */
  peekActiveRow(columns: readonly string[]): Readonly<Record<string, string | null>> | undefined {
    const table = this.table, selection = this.selection ?? this.view?.currentSelection()
    if (!table || !selection || !this.view || this.disposed) return undefined
    const row = selection.active.row, key = this.keyAt(row)
    const indexes = columns.map(id => this.spec.columns.findIndex(column => column.id === id))
    if (row < 0 || row >= table.descriptor.rowsAvailable || indexes.some(index => index < 0)) return undefined
    const texts = this.view.peekRow(row, [...indexes, ...this.keyColumns])
    if (!texts || key !== undefined && this.keyColumns.length && texts.slice(indexes.length).map(text => text ?? '').join(unitSeparator) !== key) return undefined
    return Object.fromEntries(columns.map((id, at) => [id, texts[at]]))
  }
  private async readActiveRow(columns: readonly string[], chosen: string | undefined, tries: number): Promise<Readonly<Record<string, string | null>> | undefined> {
    const table = this.table, selection = this.selection ?? this.view?.currentSelection()
    if (!table || !selection || this.disposed) return undefined
    const row = selection.active.row, key = this.keyAt(row)
    if (chosen !== undefined && key !== chosen) return undefined
    const indexes = columns.map(id => this.spec.columns.findIndex(column => column.id === id))
    if (row < 0 || row >= table.descriptor.rowsAvailable || indexes.some(index => index < 0)) return undefined
    const wanted = [...new Set([...indexes, ...this.keyColumns])]
    const colStart = Math.min(...wanted), colEnd = Math.max(...wanted) + 1
    let window: RowWindow
    try { window = await table.handle.getWindow(row, 1, { colStart, colEnd, display: false, maxCellChars: limits.live.keyCharacters + 1 }) } catch {
      return key !== undefined && this.table !== table && tries > 1 ? this.readActiveRow(columns, key, tries - 1) : undefined
    }
    if (window.count < 1 || this.disposed) return undefined
    if (this.keyColumns.length && key !== undefined && keyOfRow(window, row, this.keyColumns) !== key) return undefined
    const width = window.colEnd - window.colStart, values: Record<string, string | null> = {}
    for (const [at, id] of columns.entries()) {
      const flags = window.flags[indexes[at] - window.colStart]
      if (flags & (FLAG_ERROR | FLAG_CAPPED)) return undefined
      values[id] = flags & FLAG_NULL ? null : window.text[indexes[at] - window.colStart]
    }
    return width > 0 ? values : undefined
  }

  hasSingleColumnSelection(): boolean {
    const table = this.table, selection = this.view?.currentSelection()
    return !!table && !!selection && isSingleColumnSelection(selection, table.handle.getSnapshot().rowsAvailable, this.shownColumns(table))
  }

  /** Copy: the grid's selection of the revision it shows, as Copy in a results grid (the tone column is never copied). */
  async copy(headers: boolean, format?: CopyFormat, multiline: CopyMultilineMode = 'flatten', options?: { dialect?: SqlDialect; tableName?: string; distinct?: boolean }): Promise<ApiResult<ResultsJobResult> | undefined> {
    const table = this.table, selection = this.view?.currentSelection()
    if (!table || !selection || !this.o.api) return undefined
    const shownColumns = this.shownColumns(table)
    const available = table.handle.getSnapshot().rowsAvailable
    if (hasOverlappingCopyBlocks(selection, shownColumns, available)) return { ok: false, error: overlappingSelectionMessage, code: 'INVALID_PARAMS' }
    const parts = copyPlan(selection, shownColumns)
    if (parts.length === 0) return undefined
    const resolvedFormat = format ?? resolveCopyFormat({
      headers,
      singleCell: isSingleCellSelection(selection, available, shownColumns),
      multiline
    })
    return this.gone(table, () => this.o.api!.copyResults({ jobId: this.newId(), generation: table.descriptor.generation, resultId: table.descriptor.resultId, headers, parts, ...resolvedFormat !== 'tsv' ? { format: resolvedFormat } : {}, ...options?.dialect ? { dialect: options.dialect } : {}, ...options?.tableName !== undefined ? { tableName: options.tableName } : {}, ...options?.distinct ? { distinct: true } : {} }))
  }
  /** Save Results As (main asks for the file): of a snapshot table, the revision it has once the file is chosen (main's
   *  ResultsPortHost.liveNewest); of an append table, the segment shown, once it is complete. */
  async save(suggestedName: string, format?: ResultsFormat): Promise<ApiResult<SavedResults | null> | undefined> {
    const table = this.table
    if (!table || !this.o.api) return undefined
    return this.gone(table, () => this.o.api!.saveResults({ jobId: this.newId(), generation: table.descriptor.generation, resultId: table.descriptor.resultId, suggestedName, ...format ? { format } : {} }))
  }
  /**
   * Runs a job on the shown result, and says in a live view's words when the view's rows are gone (before or during it).
   * Only the view's loss counts: the samples retire the revision a job started on as a matter of course, and a job that
   * failed for its own reason (a file in use) keeps its own words.
   */
  private async gone<T>(table: LiveTable, job: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> {
    const before = this.goneText(table) && this.viewGone()
    if (before) return { ok: false, error: before, code: 'RESULT_UNAVAILABLE' }
    const result = await job()
    if (result.ok || !result.code || !goneCodes.has(result.code)) return result
    const after = this.viewGone()
    return after ? { ...result, error: after } : result
  }
  /** Why the view no longer has rows: the table it holds now (the newest revision, or the one shown) is lost or released. */
  private viewGone(): string | undefined {
    const current = this.o.live.table(this.o.probe, this.index) ?? this.table
    return current && this.goneText(current)
  }
  private goneText(table: LiveTable): string | undefined {
    const state = table.handle.getSnapshot().state
    if (state === 'lost') return liveGridText.lost
    if (state === 'released') return liveGridText.stopped
    return undefined
  }

  dispose(): void {
    if (this.disposed) return
    // The table's track list is this grid's: left behind, the backend would go on following (and keeping) its rows for a
    // grid that no longer selects them, and a new grid's first list, if empty, would never replace it.
    if (this.sent.keys.length > 0 || this.sent.linger > 0) {
      try { this.o.live.track(this.o.probe, [], this.index, 0) } catch (error) { onUnexpectedError(error) }
    }
    this.disposed = true
    this.stopTick.dispose()
    this.stopLive()
    this.watched?.stop()
    this.watched = undefined
    this.cancelPending()
    this.view?.dispose()
    this.view = undefined
    this.clearListeners()
  }

  /**
   * The view's latest table: the first creates the grid; the same result grew (append) in place; another one swaps in. A
   * snapshot revision first reads the rows it will show (GridView.prepare, at most prepareMs), so the swap never paints
   * empty cells; a newer revision arriving meanwhile swaps in at once, since it retired the one the grid still shows.
   * With `pickedRows` the one being read swaps in first, once its keys are there: the backend keeps it until the revision
   * after the newer one, and starting over for each newer one would never end where the reads are slower than the samples.
   */
  private sync(): void {
    if (this.disposed) return
    const next = this.o.live.table(this.o.probe, this.index)
    const latest = this.pending?.table ?? this.table
    if (!next || next === latest) return
    if (!this.view) {
      if (!this.resumes(next)) this.build(next)
      return
    }
    if (latest && resultKey(latest) === resultKey(next)) {
      if (this.pending) this.pending = { ...this.pending, table: next }
      else { this.table = next; this.changed() }
      return
    }
    if (this.pending && this.o.pickedRows) { this.commitPending(this.pending.abort); return }
    if (next.mode === 'snapshot' && !this.pending) {
      const map = trackedRowMap(this.intent(), next.tracked), viewport = this.view.lastViewport()
      const top = !viewport || viewport.firstRow === 0 ? 0 : map(viewport.firstRow) >= 0 ? map(viewport.firstRow) : viewport.firstRow
      const pending = { table: next, abort: new AbortController(), at: new Map<number, string | undefined>(), timer: undefined as unknown }
      this.pending = pending
      if (this.o.pickedRows) this.readKeys(next, () => this.pending?.abort === pending.abort).then(keys => {
        if (this.pending?.abort !== pending.abort) return
        if (!keys) {
          // Gone before its keys were read: the grid keeps its rows, and what is picked, until the next revision.
          this.cancelPending()
          this.takeNewer(next)
          return
        }
        this.pending = { ...this.pending, keys }
        if (this.pending.due) this.commitPending(pending.abort)
      }, onUnexpectedError)
      pending.timer = this.timers.setTimeout(() => this.commitPending(pending.abort, true), prepareMs)
      this.view.prepare(next.handle, top, pending.abort.signal).then(() => this.commitPending(pending.abort), () => this.commitPending(pending.abort))
      return
    }
    this.cancelPending()
    this.swapTo(next)
  }
  private build(first: LiveTable): void {
    this.table = first
    this.restore(first)
    const unplaced = this.pinned.size > 0 ? [...this.pinned.keys()] : undefined
    this.view = this.o.createView(first, { onViewport: viewport => this.viewportChanged(viewport), onSelection: selection => this.selectionChanged(selection), ...unplaced ? { unplaced } : {} })
    // A grid built over kept state shows its selection at once, without telling: the owner hears of it here.
    this.selection = this.view.currentSelection()
    this.changed()
    this.updateTracking()
    if (this.o.pickedRows && !this.allKnown) this.readShownKeys(first)
  }
  /** Goes on to the revision that came while `after` was read, if one did; `after` itself is not tried again before a tick. */
  private takeNewer(after: LiveTable): void {
    const newest = this.o.live.table(this.o.probe, this.index)
    if (newest && resultKey(newest) !== resultKey(after)) this.sync()
  }

  /** Where a remounted grid was, from its owner's kept state: the rows it had seen, and its selected rows' keys (known
   *  when the result is the one they were read in, else pinned until a revision places them). */
  private restore(first: LiveTable): void {
    const state = this.o.state
    if (!state) return
    const here = resultKey(first)
    if (!this.following && state.seenIn === here) this.seenRows = state.seenRows ?? 0
    if (this.o.pickedRows) {
      if (state.keysIn === here && state.rowKeys) { this.known = new Map(state.rowKeys); this.allKnown = !!state.allKeys; this.identities = state.rowIdentities }
      return
    }
    const into = state.keysIn === here ? this.known : this.pinned
    for (const [row, key] of state.keys ?? []) into.set(row, key)
  }

  /** The pending revision swaps in, unless it was superseded (its abort controller is no longer the pending one's). */
  private commitPending(abort: AbortController, late = false): void {
    const pending = this.pending
    if (this.disposed || pending?.abort !== abort) return
    if (this.o.pickedRows && !pending.keys) { this.pending = { ...pending, due: true }; return }
    // Read at the last moment, so a row chosen while the first rows were read counts too.
    const unread = this.o.pickedRows || late ? [] : [...this.unanswered(pending.table).keys()].filter(row => !pending.at.has(row))
    if (unread.length > 0) {
      for (const row of unread) pending.at.set(row, undefined)
      Promise.allSettled(this.readRowKeys(pending.table, unread, (row, key) => pending.at.set(row, key))).then(() => this.commitPending(abort), onUnexpectedError)
      return
    }
    this.cancelPending()
    this.swapTo(pending.table, pending.keys, pending.at)
    if (this.o.pickedRows) this.sync()
  }

  /**
   * Every row's key in a revision, for `pickedRows`; undefined when they are not `wanted` any more or the revision was gone
   * first, which says nothing about its rows. A refused read (a full results port) is tried until it is answered, any other
   * failure once more, and then the read ends short of `all` rows. A row whose key came cut or unreadable is left out, and a
   * selection that cannot follow it drops it.
   */
  private readKeys(table: LiveTable, wanted: () => boolean): Promise<RowKeys | undefined> {
    const read = async () => {
      const keys = new Map<number, string>(), identities = new Map<number, RowIdentity>(), rows = table.handle.getSnapshot().rowsAvailable
      if (this.keyColumns.length === 0) return { keys, all: true }
      const answer = (all: boolean): RowKeys => ({ keys, all, ...this.identityGroups.length > 0 ? { identities } : {} })
      const windowOf = (first: number, count: number, colStart: number, colEnd: number) => table.handle.getWindow(first, count, { colStart, colEnd, display: false, maxCellChars: limits.live.keyCharacters + 1 })
      let failed = false
      for (let first = 0; first < rows;) {
        if (this.disposed || !wanted()) return undefined
        try {
          const count = Math.min(4096, rows - first)
          const [window, ...spans] = await Promise.all([windowOf(first, count, Math.min(...this.keyColumns), Math.max(...this.keyColumns) + 1), ...this.identitySpans.map(span => windowOf(first, count, span.first, span.first + span.count))])
          const read = Math.min(window.count, ...spans.map(span => span.count))
          if (read <= 0) throw new Error('No rows came.')
          for (let row = first; row < first + read; row++) {
            const key = keyOfRow(window, row, this.keyColumns)
            if (key !== undefined) keys.set(row, key)
            if (spans.length > 0) identities.set(row, this.identityGroups.map((group, at) => identityOf(spans, row, group, at > 0)))
          }
          first += read
        } catch (error) {
          if (isTransientResultError(error)) return undefined
          if (!portBusy(error)) { if (failed) return answer(false); failed = true }
          await new Promise<void>(done => { this.timers.setTimeout(done, gridLimits.busyRetryMs) })
        }
      }
      return answer(true)
    }
    const keys = this.keysRead.then(read)
    this.keysRead = keys
    return keys
  }
  private readShownKeys(table: LiveTable): void {
    const revision = this.revision
    this.readKeys(table, () => revision === this.revision).then(read => {
      if (!read || this.disposed || revision !== this.revision) return
      // A read that ended short leaves the keys that following the selection found.
      this.known = new Map([...this.known, ...read.keys])
      this.allKnown = read.all
      this.identities = read.identities
      this.changed()
      this.updateTracking()
    }, onUnexpectedError)
  }
  /** Whether a remounted grid waits to be built: its kept selection is of another result than the one there now, so where its
   *  rows went is read first. Built at once, it would show, and hand to its owner, whatever rows sit at the old places. */
  private resumes(next: LiveTable): boolean {
    const state = this.o.state, here = resultKey(next)
    if (!this.o.pickedRows || !state?.selection || state.keysIn === here) return false
    // One at a time, as revisions swap in: a newer one is taken once the grid is built.
    if (this.resuming?.reading) return true
    const resuming = { table: next, reading: true }
    this.resuming = resuming
    // Its result's end is told also while there is no grid yet.
    this.changed()
    const before = { keys: state.rowKeys ?? new Map<number, string>(), all: !!state.allKeys, ...state.rowIdentities ? { identities: state.rowIdentities } : {} }, count = state.rowCount ?? 0
    this.readKeys(next, () => this.resuming === resuming).then(read => {
      if (this.disposed || this.resuming !== resuming) return
      resuming.reading = false
      if (read) {
        const rows = next.handle.getSnapshot().rowsAvailable
        state.selection = pickedSelection(state.selection, pickedMap(state.selection, before, count, next, read), count, rows, this.shownColumns(next), this.o.columnSelection !== false)
        state.drawnSelection = undefined
        state.keys = undefined
        state.rowKeys = read.keys
        state.rowIdentities = read.identities
        state.rowCount = rows
        state.allKeys = read.all
        state.keysIn = here
        this.resuming = undefined
        this.build(next)
      }
      this.takeNewer(next)
    }, onUnexpectedError)
    return true
  }
  private cancelPending(): void {
    const pending = this.pending
    if (!pending) return
    this.pending = undefined
    this.timers.clearTimeout(pending.timer)
    pending.abort.abort()
  }

  /** The selected rows whose key `next` does not answer, at the index it leaves them, with that key. */
  private unanswered(next: LiveTable): Map<number, string> {
    const answered = answeredKeys(next.tracked), rows = next.handle.getSnapshot().rowsAvailable, out = new Map<number, string>()
    if (rows > 0) for (const row of selectedRows(this.view?.currentSelection())) {
      const key = this.keyAt(row)
      if (key !== undefined && !answered.has(key)) out.set(Math.min(row, rows - 1), key)
    }
    return out
  }
  /** Reads these rows' keys in a revision, in as few windows as fit; a key that could not be read whole is left out. */
  private readRowKeys(table: LiveTable, rows: readonly number[], take: (row: number, key: string) => void): Promise<void>[] {
    const colStart = Math.min(...this.keyColumns), colEnd = Math.max(...this.keyColumns) + 1
    return readSpans(rows, 4096).map(span => table.handle.getWindow(span.first, span.count, { colStart, colEnd, display: false, maxCellChars: limits.live.keyCharacters + 1 }).then(window => {
      for (let row = span.first; row < span.first + window.count; row++) {
        const key = keyOfRow(window, row, this.keyColumns)
        if (key !== undefined) take(row, key)
      }
    }))
  }

  /** `read`: the rows' keys in `next`, with `pickedRows`; `at`: the keys `next` holds at rows it does not answer. */
  private swapTo(next: LiveTable, read?: RowKeys, at?: ReadonlyMap<number, string | undefined>): void {
    const view = this.view
    if (!view) return
    const count = this.table?.handle.getSnapshot().rowsAvailable ?? 0
    this.table = next
    if (next.mode === 'snapshot' && read) {
      const map = pickedMap(view.currentSelection(), { keys: this.known, all: this.allKnown, ...this.identities ? { identities: this.identities } : {} }, count, next, read)
      this.known = new Map(read.keys)
      this.allKnown = read.all
      this.identities = read.identities
      this.revision++
      this.swapping = true
      try {
        view.swap(next.handle, next.descriptor, map, next.departed ? { muted: next.departed } : {})
      } finally { this.swapping = false }
      this.selection = view.currentSelection()
      this.updateTracking()
    } else if (next.mode === 'snapshot') {
      const intent = this.intent()
      const map = trackedRowMap(intent, next.tracked)
      // The tracked keys are where the backend put them; other rows are read again when wanted. Known before the swap, so
      // the selection it reports already has its active row's key.
      const known = new Map<number, string>()
      next.tracked?.keys?.forEach((key, index) => { const row = next.tracked!.rows[index]; if (row >= 0) known.set(row, key) })
      // A selected row whose key this revision does not answer stays at its index (map keeps it there): it is pinned,
      // unless the revision holds that very row there, as it does when nothing moved.
      const pinned = this.unanswered(next)
      for (const [row, key] of at ?? []) if (key !== undefined) known.set(row, key)
      for (const [row, key] of [...pinned]) if (known.get(row) === key) pinned.delete(row)
      this.known = known
      this.pinned = pinned
      this.revision++
      this.swapping = true
      try {
        view.swap(next.handle, next.descriptor, map, {
          ...next.departed ? { muted: next.departed } : {},
          ...pinned.size > 0 ? { unplaced: [...pinned.keys()] } : {}
        })
      } finally { this.swapping = false }
      // A swap to a revision with no rows drops the selection without a word: the snapshot must not go on naming it.
      this.selection = view.currentSelection()
      this.updateTracking()
    } else {
      // A new segment holds other rows: nothing maps. A roll keeps following the tail; a restart keeps the view's intent,
      // the tail, or else the first of the new rows.
      const follow = this.following || next.rolledFrom !== undefined
      this.revision++
      this.known = new Map()
      this.pinned = new Map()
      view.swap(next.handle, next.descriptor, () => -1, follow ? {} : { top: 0 })
      this.selection = view.currentSelection()
      // Scrolled up, only rows that arrive after the restart are new.
      this.viewRows = this.seenRows = follow ? 0 : next.handle.getSnapshot().rowsAvailable
      if (follow) view.revealEnd()
    }
    this.changed()
  }

  private viewportChanged(viewport: GridViewport): void {
    this.viewRows = viewport.rows
    // A frame that finds rows and no selection selects the first cell without reporting it (GridView's current cell);
    // the snapshot names what the grid shows.
    if (this.view) this.selection = this.view.currentSelection()
    if (viewport.atEnd) { this.following = true; this.seenRows = viewport.rows }
    else if (this.following) { this.following = false; this.seenRows = Math.min(this.seenRows || viewport.rows, viewport.rows) }
    this.changed()
    this.updateTracking()
  }
  private selectionChanged(selection: GridSelection | undefined): void {
    this.selection = selection
    if (!this.swapping && this.pinned.size > 0) {
      this.pinned.clear()
      this.view?.setUnplaced?.([])
    }
    this.changed()
    this.updateTracking()
  }

  /** Takes the pins off rows that are known to hold the row they stand for: their highlight shows again. */
  private settlePinned(): void {
    let placed = false
    for (const [row, key] of [...this.pinned]) if (this.known.get(row) === key) { this.pinned.delete(row); placed = true }
    if (placed) this.view?.setUnplaced?.([...this.pinned.keys()])
  }
  /** What the grid means by each row it follows: a pinned key over the key of the row now at that index. */
  private intent(): Map<number, string> {
    return this.pinned.size === 0 ? this.known : new Map([...this.known, ...this.pinned])
  }
  private keyAt(row: number): string | undefined { return this.pinned.get(row) ?? this.known.get(row) }

  /** Once a task, after a swap, a selection or a frame: what a click and the frame after it change goes as one round. */
  private updateTracking(): void {
    if (this.queued || this.disposed) return
    this.queued = true
    queueMicrotask(() => { this.queued = false; this.track() })
  }
  /** Sends the keys of the rows the grid follows, reading the ones it does not know yet; one round at a time. */
  private track(): void {
    if (this.disposed || this.spec.mode !== 'snapshot' || this.keyColumns.length === 0 || !this.view || !this.table) return
    if (this.reading) { this.again = true; return }
    const { rows, selected } = wantedRows(this.view.currentSelection(), this.view.lastViewport())
    const held = new Set(rows.slice(0, selected))
    let dropped = false
    for (const row of [...this.pinned.keys()]) if (!held.has(row)) { this.pinned.delete(row); dropped = true }
    if (dropped) this.view.setUnplaced?.([...this.pinned.keys()])
    // A pinned row is read too: when the row at its index is the one it stands for, it is in its place after all.
    const missing = rows.filter(row => !this.known.has(row))
    if (rows.every(row => this.keyAt(row) !== undefined)) this.sendTrack(rows, selected)
    if (missing.length === 0) return
    this.reading = true
    const revision = this.revision
    const reads = this.readRowKeys(this.table, missing, (row, key) => { if (revision === this.revision) this.known.set(row, key) })
    Promise.allSettled(reads).then(() => {
      this.reading = false
      if (this.disposed) return
      if (revision === this.revision) { this.settlePinned(); this.sendTrack(rows, selected); this.changed() }
      if (this.again || revision !== this.revision) { this.again = false; this.track() }
    }, onUnexpectedError)
  }

  /** The keys of `rows`, each once; the keys of the first `selected` rows linger when they leave. */
  private sendTrack(rows: readonly number[], selected: number): void {
    const keys: string[] = [], seen = new Set<string>()
    let linger = 0
    rows.forEach((row, index) => {
      const key = this.keyAt(row)
      if (key === undefined || seen.has(key)) return
      seen.add(key)
      keys.push(key)
      if (index < selected) linger = keys.length
    })
    if (linger === this.sent.linger && keys.length === this.sent.keys.length && keys.every((key, index) => key === this.sent.keys[index])) return
    this.sent = { keys, linger }
    this.o.live.track(this.o.probe, keys, this.index, linger)
  }

  private shownColumns(table: LiveTable): number {
    return visibleColumnCount(table.descriptor)
  }
  private newId(): string { return this.o.newId?.() ?? crypto.randomUUID() }
  /** The probe's sort keys for its other tables, in order: theirs, and each probe-wide key as a key of every other snapshot
   *  table with that column (which it sorted), so that sorting this grid leaves its siblings' order as it was. */
  private siblingKeys(): LiveSort[] {
    const keys = this.o.live.probeOptions(this.o.probe)?.sort ?? [], tables = liveProbes[this.o.probe]?.tables ?? [], out: LiveSort[] = []
    const has = (table: number, column: string) => [...keys, ...out].some(key => key.table === table && key.column === column)
    for (const key of keys) {
      if (key.table !== undefined) { if (key.table !== this.index) out.push(key); continue }
      tables.forEach((table, at) => {
        if (at !== this.index && table.mode === 'snapshot' && table.columns.some(column => column.id === key.column && isDataColumn(column)) && !has(at, key.column)) {
          out.push({ column: key.column, descending: key.descending, table: at })
        }
      })
    }
    return out
  }
  /** This table's sort keys in the probe's sort setting: those for it, and probe-wide ones on a column it has. */
  private sortOf(): LiveSort[] | undefined {
    if (this.spec.mode !== 'snapshot') return undefined
    const keys = (this.o.live.probeOptions(this.o.probe)?.sort ?? [])
      .filter(key => key.table === undefined ? this.spec.columns.some(column => column.id === key.column) : key.table === this.index)
    return keys.length > 0 ? keys.map(({ column, descending }) => ({ column, descending })) : undefined
  }

  /** Publishes what the pane and the owner see, only when some of it changed: a scrolled frame of a snapshot table
   *  changes none of it, and each publish renders the pane. */
  private changed(): void {
    if (this.disposed) return
    const table = this.table, held = table ?? this.resuming?.table
    this.watch(held)
    this.keep(table)
    const newRows = this.following || table?.mode !== 'append' ? 0 : Math.max(0, this.viewRows - this.seenRows)
    const state = held?.handle.getSnapshot().state
    const lost = state === 'lost'
    const released = state === 'released' ? this.o.live.getSnapshot().status === 'dormant' ? 'dormant' : 'stopped' : undefined
    const activeKey = this.selection && this.keyAt(this.selection.active.row)
    const now = this.getSnapshot(), wanted = this.sortOf()
    const sort = sameSort(now.sort, wanted) ? now.sort : wanted
    if (now.table === table && now.newRows === newRows && now.following === this.following && now.sort === sort && now.lost === lost && now.released === released
      && now.selection === this.selection && now.activeKey === activeKey) return
    this.publish({
      ...table ? { table } : {}, newRows, following: this.following, lost, ...released ? { released } : {}, ...sort ? { sort } : {},
      ...this.selection ? { selection: this.selection } : {}, ...activeKey !== undefined ? { activeKey } : {}
    })
  }
  /** Writes where the grid is into the owner's kept state, for a remount. */
  private keep(table: LiveTable | undefined): void {
    const state = this.o.state
    if (!state || !table) return
    const here = resultKey(table)
    state.seenRows = this.seenRows
    state.seenIn = here
    if (this.spec.mode !== 'snapshot') return
    const rows = selectedRows(this.selection)
    if (this.o.pickedRows) { state.rowKeys = this.known; state.rowIdentities = this.identities; state.rowCount = table.handle.getSnapshot().rowsAvailable; state.allKeys = this.allKnown }
    state.keys = rows.flatMap(row => { const key = this.keyAt(row); return key === undefined ? [] : [[row, key] as const] })
    // A pinned key is not the key of the row at its index here: a remount pins them all again rather than know them.
    state.keysIn = rows.some(row => this.pinned.has(row)) ? undefined : here
  }
  /** Listens to the shown result: a backend loss or a stream's end changes its state, and nothing else would tell the pane. */
  private watch(table: LiveTable | undefined): void {
    if (this.watched?.handle === table?.handle) return
    this.watched?.stop()
    this.watched = table && { handle: table.handle, stop: table.handle.subscribe(() => this.changed()) }
  }
}

/** A live sort key on a catalogue column, as the shared sort functions make one. */
const key = (column: string) => (descending: boolean) => ({ column, descending })
