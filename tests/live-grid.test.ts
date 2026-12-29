import { describe, expect, it, vi } from 'vitest'
import type { ResultDescriptor } from '../src/shared/contracts'
import type { LiveTableSpec } from '../src/shared/live/catalog'
import { gridLimits } from '../src/renderer/src/grid/constants'
import { GridData } from '../src/renderer/src/grid/data'
import { gridLabel, toneColumnOf, type GridViewport } from '../src/renderer/src/grid/GridView'
import { picksActiveRow, type GridSelection } from '../src/renderer/src/grid/selection'
import { pickedSelection, remapSelection, remapTop, sameSelection, survivingRow, type RowMap } from '../src/renderer/src/grid/swap'
import { tileColumnOf, tileRowOf } from '../src/renderer/src/grid/tiles'
import { keyOfRow, LiveGrid, liveGridText, prepareMs, readSpans, selectedRows, trackedRowMap, wantedRows, type LiveGridHooks, type LiveGridState, type LiveGridView } from '../src/renderer/src/live/LiveGrid'
import type { AppliedTick, LiveProbeOptions, LiveStatus, LiveTable } from '../src/renderer/src/live/LiveService'
import type { LiveTick } from '../src/shared/live/schema'
import { ResultError, type ResultHandle, type RowWindow, type WindowOptions } from '../src/renderer/src/results/ResultClient'
import { FLAG_CAPPED, FLAG_NULL } from '../src/renderer/src/results/worker-protocol'
import { manualTimers } from './fixtures/workbench'

// LiveGrid (docs/ipc.md, Live subscriptions): the swap's selection and scroll mapping (grid/swap.ts), the hidden tone
// column (GridView, GridData), and LiveGrid's own work against a stand-in grid and live view: which rows it follows and
// the keys it sends, the row map it swaps with, departed rows, follow tail and the new-rows count, the sort hook and Copy.

const map = (moves: Record<number, number>): RowMap => row => moves[row] ?? row
const cell = (row: number, column = 0) => ({ row, column })
const selection = (o: Partial<GridSelection> & Pick<GridSelection, 'active'>): GridSelection => ({ entry: 'a', blocks: [{ kind: 'cells', anchor: o.active, focus: o.active }], ...o })

describe('grid swap', () => {
  it('moves the active row with its key, and to the nearest surviving row when it is gone', () => {
    expect(survivingRow(5, map({ 5: 9 }), 20)).toBe(9)
    // Gone: the next row down went to 4, so the selection lands there, among the rows the user was looking at.
    expect(survivingRow(5, map({ 5: -1, 6: 4 }), 20)).toBe(4)
    // Both neighbours survived, at different places: below wins.
    expect(survivingRow(5, row => ({ 5: -1, 6: 8, 4: 2 } as Record<number, number>)[row] ?? -1, 20)).toBe(8)
    // Gone, and nothing below survived within reach: the row above.
    expect(survivingRow(5, row => row === 4 ? 3 : -1, 20)).toBe(3)
    // Nothing survived: the old index, within the new rows.
    expect(survivingRow(30, () => -1, 10)).toBe(9)
    expect(survivingRow(3, () => -1, 0)).toBe(0)
    // A row whose place the map does not know is passed over, not taken at its old index: here row 6 left too, row 7 is
    // unknown (kept at 7, where another row now is), and row 4 survived at 2.
    const partly = Object.assign((row: number) => ({ 5: -1, 6: -1, 4: 2 } as Record<number, number>)[row] ?? row, { known: (row: number) => row >= 4 && row <= 6 })
    expect(survivingRow(5, partly, 20)).toBe(2)
    // Nothing known survived: the old index.
    expect(survivingRow(5, Object.assign((row: number) => row === 5 || row === 6 ? -1 : row, { known: (row: number) => row === 5 || row === 6 }), 20)).toBe(5)
  })
  it('remaps blocks by their rows, collapses a block whose row is gone to the active cell, and keeps whole columns whole', () => {
    const before: GridSelection = {
      entry: 'a', active: cell(4, 1),
      blocks: [{ kind: 'cells', anchor: cell(2, 0), focus: cell(4, 1) }, { kind: 'rows', anchor: cell(7, 0), focus: cell(8, 0) }, { kind: 'columns', anchor: cell(0, 2), focus: cell(0, 2) }]
    }
    const after = remapSelection(before, map({ 2: 12, 4: 14, 7: -1 }), 50, 3)!
    expect(after.active).toEqual(cell(14, 1))
    expect(after.blocks).toEqual([
      { kind: 'cells', anchor: cell(12, 0), focus: cell(14, 1) },
      { kind: 'cells', anchor: cell(14, 1), focus: cell(14, 1) },
      { kind: 'columns', anchor: cell(14, 2), focus: cell(14, 2) }
    ])
    // Two blocks that collapse to the same cell are one; columns stay within the grid's.
    const collapsed = remapSelection({ entry: 'a', active: cell(1, 9), blocks: [{ kind: 'cells', anchor: cell(1, 0), focus: cell(1, 0) }, { kind: 'cells', anchor: cell(3, 0), focus: cell(3, 0) }] }, () => -1, 5, 2)!
    expect(collapsed.blocks).toEqual([{ kind: 'cells', anchor: cell(1, 1), focus: cell(1, 1) }])
    expect(remapSelection(before, map({}), 0, 3)).toBeUndefined()
    expect(remapSelection(undefined, map({}), 5, 3)).toBeUndefined()
  })
  it('keeps exactly the picked rows where rows are what commands act on, never a neighbour of one that left', () => {
    const rows = (from: number, to: number) => ({ kind: 'rows' as const, anchor: cell(from), focus: cell(to) })
    const three: GridSelection = { entry: 'a', active: cell(2), blocks: [rows(0, 2)] }
    // The rows between came back in another order, with another row among them: the block splits around it.
    expect(pickedSelection(three, map({ 0: 5, 1: 2, 2: 6 }), 3, 9, 4)).toEqual({ entry: 'a', active: cell(6), blocks: [rows(2, 2), rows(5, 6)] })
    // The active row left: another picked row is active, and no row takes its place.
    expect(pickedSelection(three, map({ 0: 0, 1: 1, 2: -1 }), 3, 9, 4)).toEqual({ entry: 'a', active: cell(1), blocks: [rows(0, 1)] })
    // None is left, or a row is past the new rows: nothing is selected.
    expect(pickedSelection(three, () => -1, 3, 9, 4)).toBeUndefined()
    expect(pickedSelection(selection({ active: cell(7, 1) }), map({}), 8, 3, 4)).toBeUndefined()
    expect(pickedSelection(undefined, map({}), 3, 3, 4)).toBeUndefined()
    // A block extended upwards stays one: Shift goes on from the end it was extended to.
    expect(pickedSelection({ entry: 'a', active: cell(1), blocks: [rows(3, 1)] }, map({}), 5, 5, 4)!.blocks).toEqual([rows(3, 1)])
    // Everything stays everything over the same rows, and becomes the rows picked once others are listed.
    const all: GridSelection = { entry: 'a', active: cell(0), blocks: [{ kind: 'all', anchor: cell(0), focus: cell(2, 3) }] }
    expect(pickedSelection(all, map({}), 3, 3, 4)!.blocks[0].kind).toBe('all')
    expect(pickedSelection(all, map({ 1: 4 }), 3, 6, 4)!.blocks.map(block => [block.kind, block.anchor.row, block.focus.row])).toEqual([['rows', 0, 0], ['rows', 2, 2], ['rows', 4, 4]])
  })
  it('with one row to act on, clears the picks when the active row leaves and keeps whole columns and Select All whole', () => {
    const pick = (of: GridSelection, to: Record<number, number>, rows: number) => pickedSelection(of, map(to), 3, rows, 4, true)
    const block = (kind: 'cells' | 'columns' | 'all', row: number, to = row) => ({ kind, anchor: cell(row), focus: cell(to) })
    const sel = (active: number, ...blocks: ReturnType<typeof block>[]): GridSelection => ({ entry: 'a', active: cell(active), blocks })
    expect(pick(sel(2, block('cells', 0, 2)), { 2: -1 }, 2)).toBeUndefined()
    expect(pick(sel(2, block('cells', 0), block('cells', 2)), { 2: -1 }, 2)).toBeUndefined()
    // A picked row that is not the active one leaves alone.
    expect(pick(sel(2, block('cells', 0, 2)), { 0: -1, 1: 0, 2: 1 }, 2)).toEqual(sel(1, block('cells', 0, 1)))
    for (const kind of ['columns', 'all'] as const) {
      expect(pick(sel(0, block(kind, 0)), { 0: 2 }, 6)).toEqual(sel(2, block(kind, 2)))
      expect(pick(sel(0, block(kind, 0)), { 0: -1, 1: 0, 2: 1 }, 2)).toEqual(sel(0, block(kind, 0)))
    }
    // Mixed: the column stays without the lost pick; a pick before the column stays, and is still not what commands act on.
    expect(pick(sel(2, block('columns', 0), block('cells', 2)), { 2: -1 }, 2)).toEqual(sel(1, block('columns', 1)))
    const under = pick(sel(0, block('cells', 1), block('columns', 0)), { 0: -1, 1: 0, 2: 1 }, 2)!
    expect(under).toEqual(sel(0, block('cells', 0), block('columns', 0)))
    expect(picksActiveRow(under)).toBe(false)
  })
  it('keeps the first row shown first at the same pixel offset, and a view at the top at the top', () => {
    expect(remapTop(20 * 10 + 7, map({ 10: 30 }))).toBe(20 * 30 + 7)
    expect(remapTop(0, map({ 0: 5 }))).toBe(0)
    expect(remapTop(20 * 10, map({ 10: -1 }))).toBe(200)
  })
  it('tells a moved selection from one that stayed, which a swap reports to the grid\'s owner', () => {
    const before = selection({ active: cell(4, 1), blocks: [{ kind: 'cells', anchor: cell(2), focus: cell(4, 1) }] })
    expect(sameSelection(before, remapSelection(before, map({}), 10, 2))).toBe(true)
    expect(sameSelection(before, remapSelection(before, map({ 4: 5 }), 10, 2))).toBe(false)
    expect(sameSelection(before, remapSelection(before, map({ 2: 1 }), 10, 2))).toBe(false)
    expect(sameSelection(before, { ...before, blocks: [...before.blocks, before.blocks[0]] })).toBe(false)
    expect(sameSelection(undefined, undefined)).toBe(true)
    expect(sameSelection(before, undefined)).toBe(false)
  })
})

describe('grid label', () => {
  it('starts with the owner\'s name for a live grid, and names a query\'s result by its place otherwise', () => {
    expect(gridLabel('Processes', 12, 9, false)).toBe('Processes, 12 rows, 9 columns')
    expect(gridLabel('Result 2 of 3', 1, 1, true)).toBe('Result 2 of 3, 1 row, 1 column, still loading')
    expect(gridLabel('Messages', 12_345, 4, false)).toBe('Messages, 12,345 rows, 4 columns')
  })
})

describe('tone column', () => {
  const columns = (...roles: (string | undefined)[]) => ({ columns: roles.map((role, index) => ({ name: 'c' + index, dataType: 'nvarchar', wire: 'text' as const, nullable: true, ...role ? { role: role as 'tone' } : {} })) })
  it('is the last column when its role is tone, and never the only one', () => {
    expect(toneColumnOf(columns(undefined, undefined, 'tone'))).toBe(2)
    expect(toneColumnOf(columns(undefined, 'tone', undefined))).toBe(-1)
    expect(toneColumnOf(columns('tone'))).toBe(-1)
    expect(toneColumnOf(columns(undefined, 'xml'))).toBe(-1)
  })
  it('is read with the rows it colours: each planned row tile also reads the tile column that holds it', () => {
    const reads: { first: number; o: WindowOptions }[] = []
    const handle = { getWindow: (first: number, _count: number, o: WindowOptions = {}) => { reads.push({ first, o }); return new Promise<RowWindow>(() => {}) }, peekWindow: () => undefined, prefetch: () => {} }
    // 40 shown columns and the tone at 40: columns 0-9 in view need tile column 0 for cells and tile column 1 for the tone.
    const data = new GridData({ handle, columns: 40, tone: 40, changed: () => {}, timers: manualTimers().timers, now: () => 0 })
    data.ensure({ firstRow: 0, lastRow: 30, firstColumn: 0, lastColumn: 9 }, 1000, 0, 30)
    expect(reads.map(read => [read.first, read.o.colStart, read.o.colEnd])).toEqual([[0, 0, 32], [0, 32, 41]])
    // Row 300's tone is in row tile 2, tile column 1.
    const tone = data.toneTile(300)!
    expect([tileRowOf(tone), tileColumnOf(tone)]).toEqual([2, 1])
    // Without a tone, tiles end at the shown columns.
    const plain: number[] = []
    new GridData({ handle: { ...handle, getWindow: (_first: number, _count: number, o: WindowOptions = {}) => { plain.push(o.colEnd!); return new Promise<RowWindow>(() => {}) } }, columns: 40, changed: () => {}, timers: manualTimers().timers, now: () => 0 })
      .ensure({ firstRow: 0, lastRow: 30, firstColumn: 30, lastColumn: 39 }, 1000, 0, 30)
    expect(plain.sort()).toEqual([32, 40])
  })
})

/** A window of key texts for rows [first, first + count) over columns [colStart, colEnd); `null` cells are NULL. */
function windowOf(first: number, rows: (string | null)[][], colStart = 0): RowWindow {
  const width = rows[0]?.length ?? 1
  return { first, count: rows.length, colStart, colEnd: colStart + width, text: rows.flat().map(text => text ?? ''), flags: Uint8Array.from(rows.flat().map(text => text === null ? FLAG_NULL : 0)) }
}

describe('LiveGrid helpers', () => {
  it('maps rows whose keys it knew to where the backend tracked them, and leaves the others', () => {
    const known = new Map([[0, 'a'], [3, 'b'], [5, 'c']])
    const mapRow = trackedRowMap(known, { seq: 4, rows: [7, -1], keys: ['a', 'b'] })
    expect([0, 3, 5, 9].map(mapRow)).toEqual([7, -1, 5, 9])
    // Rows 5 (its key was not answered) and 9 (its key unknown) stay at their index, and the map says it does not know them.
    expect([0, 3, 5, 9].map(row => mapRow.known?.(row))).toEqual([true, true, false, false])
    // Without the keys of the answered list, nothing can be mapped.
    expect(trackedRowMap(known, { seq: 4, rows: [7, -1] })(0)).toBe(0)
    expect(trackedRowMap(known, undefined)(3)).toBe(3)
  })
  it('follows the selected rows first (they linger), then the active row\'s neighbours and the first row shown, each once, within the rows', () => {
    const viewport: GridViewport = { firstRow: 10, lastRow: 40, rows: 100, atEnd: false }
    const chosen: GridSelection = { entry: 'a', active: cell(12), blocks: [{ kind: 'cells', anchor: cell(12), focus: cell(15) }, { kind: 'all', anchor: cell(50), focus: cell(60) }, { kind: 'rows', anchor: cell(200), focus: cell(12) }] }
    expect(selectedRows(chosen)).toEqual([12, 15, 200])
    // 200 is past the rows: the active row and one corner are selected, then the neighbours and the first row shown.
    expect(wantedRows(chosen, viewport)).toEqual({ rows: [12, 15, 13, 11, 10], selected: 2 })
    expect(wantedRows(selection({ active: cell(0) }), viewport)).toEqual({ rows: [0, 1, 10], selected: 1 })
    expect(wantedRows(undefined, viewport)).toEqual({ rows: [10], selected: 0 })
    expect(wantedRows(undefined, { ...viewport, rows: 0 })).toEqual({ rows: [], selected: 0 })
    // A view at the top stays at the top whatever moves there: its first row is not followed (nor kept when it leaves).
    expect(wantedRows(selection({ active: cell(5) }), { ...viewport, firstRow: 0 })).toEqual({ rows: [5, 6, 4], selected: 1 })
    expect(wantedRows(undefined, { ...viewport, firstRow: 0 })).toEqual({ rows: [], selected: 0 })
    const many: GridSelection = { entry: 'a', active: cell(0), blocks: Array.from({ length: 64 }, (_, index) => ({ kind: 'cells' as const, anchor: cell(index * 2), focus: cell(index * 2 + 1) })) }
    expect(wantedRows(many, { ...viewport, rows: 1000 })).toEqual({ rows: Array.from({ length: 64 }, (_, index) => index), selected: 64 })
  })
  it('builds a key from the key columns\' stored text as the backend does: NULL as empty, joined with U+001F, never a cut cell', () => {
    const window = windowOf(10, [['1', 'x', '2020'], ['2', null, null]], 3)
    expect(keyOfRow(window, 10, [3, 5])).toBe('1\u001f2020')
    expect(keyOfRow(window, 11, [3, 5])).toBe('2\u001f')
    expect(keyOfRow(window, 12, [3])).toBeUndefined()
    window.flags[0] = FLAG_CAPPED
    expect(keyOfRow(window, 10, [3])).toBeUndefined()
  })
  it('reads the rows it needs in as few windows as fit', () => {
    expect(readSpans([9000, 3, 7, 3, 4100], 4096)).toEqual([{ first: 3, count: 5 }, { first: 4100, count: 1 }, { first: 9000, count: 1 }])
    expect(readSpans([], 4096)).toEqual([])
  })
})

// A live view and a grid that LiveGrid drives: the test plays the backend (tables) and the user (selection, scroll).
const keySpec: LiveTableSpec = { id: 'items', mode: 'snapshot', key: ['id'], columns: [{ id: 'id', name: 'id', dataType: 'int' }, { id: 'name', name: 'name', dataType: 'nvarchar' }, { id: 'tone', name: 'tone', dataType: 'nvarchar', role: 'tone' }] }
const logSpec: LiveTableSpec = { id: 'log', mode: 'append', key: ['id'], columns: [{ id: 'id', name: 'id', dataType: 'bigint' }, { id: 'text', name: 'text', dataType: 'nvarchar' }] }
let nextId = 1
function table(o: { ids?: string[]; spec?: LiveTableSpec; mode?: 'snapshot' | 'append'; rows?: number; resultId?: number; tracked?: LiveTable['tracked']; departed?: number[]; rolledFrom?: number; restarted?: boolean } = {}): LiveTable & { reads: number[]; lose(): void; release(): void; listeners: Set<() => void> } {
  const ids = o.ids ?? [], reads: number[] = [], listeners = new Set<() => void>()
  let state = 'complete'
  const descriptor = { generation: 1, resultId: o.resultId ?? nextId++, columns: o.mode === 'append' ? logSpec.columns.map(column => ({ name: column.name, dataType: column.dataType, wire: 'text', nullable: true })) : (o.spec ?? keySpec).columns.map(column => ({ name: column.name, dataType: column.dataType, wire: 'text', nullable: true, ...column.role ? { role: column.role } : {} })) } as unknown as ResultDescriptor
  const handle = {
    key: { generation: 1, resultId: descriptor.resultId },
    getSnapshot: () => ({ rowsAvailable: o.rows ?? ids.length, state }),
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    getWindow: (first: number, count: number, w: WindowOptions = {}) => {
      reads.push(first)
      expect(w).toMatchObject({ colStart: 0, colEnd: 1, display: false })
      return Promise.resolve(windowOf(first, ids.slice(first, first + count).map(id => [id])))
    }
  } as unknown as ResultHandle
  const lose = () => { state = 'lost'; for (const listener of [...listeners]) listener() }
  const release = () => { state = 'released'; for (const listener of [...listeners]) listener() }
  return { probe: 'debug.synthetic.grid', index: 0, mode: o.mode ?? 'snapshot', descriptor, handle, reads, lose, release, listeners, ...o.tracked ? { tracked: o.tracked } : {}, ...o.departed ? { departed: o.departed } : {}, ...o.rolledFrom !== undefined ? { rolledFrom: o.rolledFrom } : {}, ...o.restarted ? { restarted: true } : {} }
}
function harness(spec: LiveTableSpec = keySpec, own: { index?: number; state?: LiveGridState; options?: LiveProbeOptions; selection?: GridSelection; pickedRows?: boolean; columnSelection?: boolean } = {}) {
  let current: LiveTable | undefined
  const timers = manualTimers()
  const ticks = new Set<(tick: AppliedTick) => void>()
  // The view: its status (why a released result is gone) and the probe's settings, which setProbe changes as LiveService does.
  let status: LiveStatus = 'live', options: LiveProbeOptions = { ...own.options }
  const statusListeners = new Set<() => void>()
  const live = {
    table: () => current, onTick: (listener: (tick: AppliedTick) => void) => { ticks.add(listener); return { dispose: () => { ticks.delete(listener) } } }, track: vi.fn(),
    setProbe: vi.fn((_probe: string, patch: LiveProbeOptions) => { options = { ...options, ...patch } }), probeOptions: () => options,
    getSnapshot: () => ({ status, probes: {}, connectionId: 'c' }), subscribe: (listener: () => void) => { statusListeners.add(listener); return () => { statusListeners.delete(listener) } }
  }
  const setStatus = (next: LiveStatus) => { status = next; for (const listener of [...statusListeners]) listener() }
  const view = {
    swaps: [] as { handle: ResultHandle; mapRow: RowMap; muted?: readonly number[]; top?: number; unplaced?: readonly number[] }[], ends: 0, disposed: false,
    unplaced: [] as (readonly number[])[],
    /** The rows whose cells are in memory (peekRow); none unless the test gives them. */
    memory: undefined as (string | null)[][] | undefined,
    // As GridView restores a kept state's selection, silently.
    selection: own.selection, rows: 0, viewport: undefined as GridViewport | undefined, hooks: undefined as LiveGridHooks | undefined, created: undefined as LiveTable | undefined,
    /** Each prepare's first row and signal; it finishes at once unless the test holds it. */
    prepares: [] as { handle: ResultHandle; firstRow: number; signal?: AbortSignal; finish(): void }[], hold: false
  }
  const fake: LiveGridView = {
    // As GridView does: the selection and the first row shown move through mapRow, and a moved selection is reported.
    swap: (handle, _descriptor, mapRow, o) => {
      view.swaps.push({ handle, mapRow, ...o?.muted ? { muted: o.muted } : {}, ...o?.top !== undefined ? { top: o.top } : {}, ...o?.unplaced ? { unplaced: o.unplaced } : {} })
      view.unplaced.push(o?.unplaced ?? [])
      const rows = handle.getSnapshot().rowsAvailable, before = view.selection
      view.selection = own.pickedRows ? pickedSelection(view.selection, mapRow, view.rows, rows, 2, own.columnSelection === true) : remapSelection(view.selection, mapRow, rows, 2)
      view.rows = rows
      if (view.selection && !sameSelection(before, view.selection)) view.hooks!.onSelection(view.selection)
      if (view.viewport) view.viewport = { ...view.viewport, rows, firstRow: Math.max(0, Math.min(rows - 1, mapRow(view.viewport.firstRow))) }
    },
    setUnplaced: rows => { view.unplaced.push([...rows]) },
    revealEnd: () => { view.ends++ },
    prepare: (handle, firstRow, signal) => new Promise<void>(finish => { view.prepares.push({ handle, firstRow, signal, finish }); if (!view.hold) finish() }),
    currentSelection: () => view.selection,
    clearSelection: () => { view.selection = undefined; view.hooks!.onSelection(undefined) },
    peekRow: (row, columns) => view.memory?.[row] && columns.map(column => view.memory![row][column] ?? null),
    lastViewport: () => view.viewport,
    dispose: () => { view.disposed = true }
  }
  const copies: unknown[] = []
  const api = { copyResults: vi.fn(async (request: unknown) => { copies.push(request); return { ok: true as const, value: { rows: 1, bytes: 1, truncatedCells: 0, partial: false, capped: 0 } } }), saveResults: vi.fn(async () => ({ ok: true as const, value: null })) }
  const grid = new LiveGrid({
    live, probe: 'debug.synthetic.grid', spec, api, newId: () => 'job', timers: timers.timers, ...own.index !== undefined ? { table: own.index } : {}, ...own.state ? { state: own.state } : {}, ...own.pickedRows ? { pickedRows: true, columnSelection: own.columnSelection === true } : {},
    createView: (first, hooks) => { view.created = first; view.hooks = hooks; view.rows = first.handle.getSnapshot().rowsAvailable; if (hooks.unplaced) view.unplaced.push([...hooks.unplaced]); if (own.state?.selection) view.selection = own.state.selection; return fake }
  })
  const emit = (next: LiveTable) => { current = next; for (const listener of [...ticks]) listener({ subscriptionId: 's', tick: {} as LiveTick }) }
  /** The user scrolled or selected: the grid reports a frame. */
  const frame = (o: { selection?: GridSelection; viewport?: GridViewport }) => {
    if (o.selection) { view.selection = o.selection; view.hooks!.onSelection(o.selection) }
    if (o.viewport) { view.viewport = o.viewport; view.hooks!.onViewport(o.viewport) }
  }
  return { grid, live, view, emit, frame, api, copies, ticks, timers, setStatus, statusListeners }
}
/** Holds a table's next reads until the test lets them finish, or fails them as a released result does. */
function holdReads(of: LiveTable) {
  const handle = of.handle as { getWindow: ResultHandle['getWindow'] }, read = handle.getWindow
  let open!: () => void, fail!: (error: Error) => void
  const gate = new Promise<void>((resolve, reject) => { open = resolve; fail = reject })
  handle.getWindow = async (...args) => { const window = read(...args); await gate; return window }
  return { finish: open, release: () => fail(new Error('released')) }
}
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

describe('LiveGrid', () => {
  it('builds the grid on the table\'s first result, and follows the selected and first rows by key', async () => {
    const { grid, live, view, emit, frame } = harness()
    expect(view.created).toBeUndefined()
    const first = table({ ids: ['10', '11', '12', '13', '14'] })
    emit(first)
    expect(view.created).toBe(first)
    expect(grid.getSnapshot().table).toBe(first)
    frame({ selection: selection({ active: cell(3, 1) }), viewport: { firstRow: 1, lastRow: 4, rows: 5, atEnd: true } })
    await settle()
    // One read covers the rows; the keys go once, in order: the active row, its neighbours, then the first row shown.
    expect(first.reads).toEqual([1])
    // Only the active row lingers when it leaves.
    expect(live.track).toHaveBeenLastCalledWith('debug.synthetic.grid', ['13', '14', '12', '11'], 0, 1)
    // The same rows again: nothing new is read or sent.
    frame({ viewport: { firstRow: 1, lastRow: 4, rows: 5, atEnd: false } })
    await settle()
    expect(live.track).toHaveBeenCalledTimes(1)
    expect(first.reads).toEqual([1])
  })

  it('swaps each revision with the rows the backend tracked, mutes departed rows, and knows the tracked rows without reading', async () => {
    const { live, view, emit, frame } = harness()
    emit(table({ ids: ['10', '11', '12', '13', '14'] }))
    frame({ selection: selection({ active: cell(3, 1) }), viewport: { firstRow: 1, lastRow: 4, rows: 5, atEnd: true } })
    await settle()
    // The backend moved 13 to row 0 and 11 left (still shown one revision, departed, at row 4).
    const second = table({ ids: ['13', '12', '14', '15', '11'], tracked: { seq: 1, rows: [0, 2, 1, 4], keys: ['13', '14', '12', '11'] }, departed: [4] })
    emit(second)
    // Its first rows are read first, from where the first row shown went (11, departed, now at row 4).
    expect(view.prepares.map(prepare => [prepare.handle, prepare.firstRow])).toEqual([[second.handle, 4]])
    await settle()
    expect(view.swaps).toHaveLength(1)
    const swap = view.swaps[0]
    expect(swap.handle).toBe(second.handle)
    expect(swap.muted).toEqual([4])
    expect([3, 1, 2, 4, 0].map(swap.mapRow)).toEqual([0, 4, 1, 2, 0])
    // The grid moved its selection and top through mapRow; the keys of their rows (0, 1 and 4) are known from the tracking.
    await settle()
    expect(view.selection?.active).toEqual(cell(0, 1))
    expect(second.reads).toEqual([])
    // Then 11 is gone for good, and an untracked list (no keys) leaves rows where they are.
    const third = table({ ids: ['13', '12'], tracked: { seq: 9, rows: [0, -1] } })
    emit(third)
    await settle()
    expect([0, 4].map(view.swaps[1].mapRow)).toEqual([0, 4])
    expect(view.swaps[1].muted).toBeUndefined()
    // The same result again (a tick without this table) swaps nothing.
    emit({ ...third })
    await settle()
    expect(view.swaps).toHaveLength(2)
    await settle()
    expect(live.track).toHaveBeenCalled()
  })

  it('places picked rows by their own keys, and drops one that left while it is still shown', async () => {
    const { grid, view, emit, frame, timers } = harness(keySpec, { pickedRows: true })
    emit(table({ ids: ['10', '11', '12', '13'] }))
    await settle()
    frame({ selection: { entry: 'a', active: cell(2), blocks: [{ kind: 'rows', anchor: cell(0), focus: cell(2) }] } })
    // Row 11 left (muted for one revision) and 20 came in between: only 10 and 12 stay picked.
    const second = table({ ids: ['10', '20', '12', '13', '11'], departed: [4] })
    let answer = () => {}
    const read = second.handle.getWindow.bind(second.handle)
    second.handle.getWindow = async (...args: Parameters<typeof read>) => { await new Promise<void>(done => { answer = done }); return read(...args) }
    emit(second)
    timers.advance(prepareMs)
    await settle()
    // Without its keys a row could only be placed by its index: the revision waits for them, past the usual moment.
    expect(view.swaps).toHaveLength(0)
    answer()
    await settle()
    expect(view.swaps[0]!.muted).toEqual([4])
    expect(selectedRows(grid.getSnapshot().selection)).toEqual([2, 0])
    // The list without any of them selects nothing, and what was picked does not come back with the rows.
    emit(table({ ids: ['13'] }))
    await settle()
    expect(grid.getSnapshot().selection).toBeUndefined()
    emit(table({ ids: ['10', '11', '12', '13'] }))
    await settle()
    expect(grid.getSnapshot().selection).toBeUndefined()
  })

  it('places a remounted grid\'s picked rows before it is built over a newer revision', async () => {
    const state: LiveGridState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true }
    const before = harness(keySpec, { state, pickedRows: true })
    before.emit(table({ ids: ['10', '11', '12'] }))
    await settle()
    const picked: GridSelection = { entry: 'a', active: cell(1), blocks: [{ kind: 'rows', anchor: cell(0), focus: cell(1) }] }
    before.frame({ selection: picked })
    await settle()
    before.grid.dispose()
    state.selection = picked
    const after = harness(keySpec, { state, pickedRows: true })
    after.emit(table({ ids: ['9', '11', '12'] }))
    expect(after.view.created).toBeUndefined()
    await settle()
    expect(after.view.created).toBeDefined()
    expect(selectedRows(after.grid.getSnapshot().selection)).toEqual([1])
    // Job 11 left meanwhile: the revision still shows it, but it is not picked any more.
    after.grid.dispose()
    Object.assign(state, { selection: { entry: 'a', active: cell(1), blocks: [{ kind: 'rows', anchor: cell(1), focus: cell(1) }] }, keysIn: 'before', rowKeys: new Map([[0, '10'], [1, '11'], [2, '12']]), rowCount: 3, allKeys: true })
    const left = harness(keySpec, { state, pickedRows: true })
    left.emit(table({ ids: ['10', '12', '11'], departed: [2] }))
    await settle()
    expect(left.view.created).toBeDefined()
    expect(left.grid.getSnapshot().selection).toBeUndefined()
  })

  it.each([[false, [['rows', 1, 3]]], [true, [['all', 1, 1]]]] as const)('resumes Select All with columnSelection %s: narrowed to its rows for bulk commands, else whole', async (columnSelection, blocks) => {
    const state: LiveGridState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, selection: { entry: 'a', active: cell(0), blocks: [{ kind: 'all', anchor: cell(0), focus: cell(0) }] }, keysIn: 'before', rowKeys: new Map([[0, '10'], [1, '11'], [2, '12']]), rowCount: 3, allKeys: true }
    const { grid, emit } = harness(keySpec, { state, pickedRows: true, columnSelection })
    emit(table({ ids: ['9', '10', '11', '12'] }))
    await settle()
    expect(grid.getSnapshot().selection?.blocks.map(block => [block.kind, block.anchor.row, block.focus.row])).toEqual(blocks)
  })

  const pickThree: GridSelection = { entry: 'a', active: cell(2), blocks: [{ kind: 'rows', anchor: cell(0), focus: cell(2) }] }
  /** The next reads of a table fail with these codes, one each; then it answers. */
  const refuse = (next: ReturnType<typeof table>, ...codes: ('TOO_MANY_REQUESTS' | 'SQL_ERROR' | 'RESULT_RELEASED')[]) => {
    const read = next.handle.getWindow.bind(next.handle)
    next.handle.getWindow = (...args: Parameters<typeof read>) => { const code = codes.shift(); return code ? Promise.reject(new ResultError(code, code)) : read(...args) }
    return next
  }

  it('keeps every picked row through a refused, a failed and a released read of the next revision', async () => {
    const ids = ['10', '11', '12', '13'], { grid, view, emit, frame, timers } = harness(keySpec, { pickedRows: true })
    emit(table({ ids }))
    await settle()
    frame({ selection: pickThree })
    // A full results port answers later, however often it refuses; another failure is tried once more.
    emit(refuse(table({ ids }), 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS', 'SQL_ERROR'))
    for (let read = 0; read < 3; read++) { await settle(); expect(view.swaps).toHaveLength(0); timers.advance(gridLimits.busyRetryMs) }
    await settle()
    expect(view.swaps).toHaveLength(1)
    expect(grid.getSnapshot().selection).toEqual(pickThree)
    // A revision gone before it was read says nothing of its rows: the grid waits for the next one.
    emit(refuse(table({ ids }), 'RESULT_RELEASED'))
    await settle()
    expect(view.swaps).toHaveLength(1)
    emit(table({ ids: ['9', ...ids] }))
    await settle()
    expect(view.swaps).toHaveLength(2)
    expect(selectedRows(grid.getSnapshot().selection)).toEqual([3, 1])
  })

  it('swaps in revisions whose keys take longer to read than the next one takes to come', async () => {
    const { grid, view, emit, frame, timers } = harness(keySpec, { pickedRows: true })
    emit(table({ ids: ['10', '11', '12'] }))
    await settle()
    frame({ selection: pickThree })
    const answers: (() => void)[] = []
    for (let next = 0; next < 6; next++) {
      const slow = table({ ids: [String(next), '10', '11', '12'] }), read = slow.handle.getWindow.bind(slow.handle)
      slow.handle.getWindow = async (...args: Parameters<typeof read>) => { await new Promise<void>(done => { answers.push(done) }); return read(...args) }
      emit(slow)
      timers.advance(prepareMs)
      await settle()
      // Each read is answered only after the next revision came.
      if (next > 0) answers.shift()?.()
      await settle()
    }
    expect(view.swaps.length).toBeGreaterThan(1)
    for (const answer of answers.splice(0)) answer()
    await settle()
    expect(selectedRows(grid.getSnapshot().selection)).toEqual([3, 1])
    // The newest one is shown in the end, and only one revision is read at a time.
    timers.advance(prepareMs)
    await settle()
    for (const answer of answers.splice(0)) answer()
    await settle()
    expect(view.swaps.at(-1)!.handle).toBe(grid.shown!.handle)
    expect(answers).toEqual([])
  })

  it('keeps a remounted grid\'s picked rows when the revision it reads is refused or gone', async () => {
    const state: LiveGridState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, selection: pickThree, keysIn: 'before', rowKeys: new Map([[0, '10'], [1, '11'], [2, '12']]), rowCount: 3, allKeys: true }
    const { grid, view, emit, timers } = harness(keySpec, { state, pickedRows: true })
    const gone = refuse(table({ ids: ['10', '11', '12'] }), 'RESULT_RELEASED')
    emit(gone)
    await settle()
    expect(view.created).toBeUndefined()
    gone.lose()
    expect(grid.getSnapshot().lost).toBe(true)
    emit(refuse(table({ ids: ['9', '10', '11', '12'] }), 'TOO_MANY_REQUESTS'))
    await settle()
    timers.advance(gridLimits.busyRetryMs)
    await settle()
    expect(view.created).toBeDefined()
    expect(grid.getSnapshot().lost).toBe(false)
    expect(selectedRows(grid.getSnapshot().selection)).toEqual([3, 1])
  })

  it('never narrows a picked range to the rows whose keys it happened to know', async () => {
    const ids = ['10', '11', '12', '13', '14'], all: GridSelection = { entry: 'a', active: cell(4), blocks: [{ kind: 'rows', anchor: cell(0), focus: cell(4) }] }
    /** A grid that unmounts while a full results port still refuses its first read of every key: it knows the clicked row's and its neighbour's only. */
    const left = async (picked: GridSelection) => {
      const state: LiveGridState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true }, shown = refuse(table({ ids }), 'TOO_MANY_REQUESTS')
      const before = harness(keySpec, { state, pickedRows: true })
      before.emit(shown)
      await settle()
      before.frame({ selection: selection({ active: cell(0) }) })
      await settle()
      expect(state.rowKeys?.size).toBe(2)
      before.grid.dispose()
      state.selection = picked
      return { state, shown }
    }
    // Built again over the same result, it reads the rest, so a range picked then is followed whole.
    const same = await left(selection({ active: cell(0) })), again = harness(keySpec, { state: same.state, pickedRows: true })
    again.emit(same.shown)
    await settle()
    again.frame({ selection: all })
    again.emit(table({ ids: ['9', ...ids] }))
    await settle()
    expect(again.grid.getSnapshot().selection?.blocks).toEqual([{ kind: 'rows', anchor: cell(1), focus: cell(5) }])
    // Over a newer one, a picked row it knows is followed; a range it knows in part is dropped whole, not cut to some of its jobs.
    for (const [picked, after] of [[selection({ active: cell(0) }), [1]], [all, []]] as const) {
      const { state } = await left(picked), newer = harness(keySpec, { state, pickedRows: true })
      newer.emit(table({ ids: ['9', ...ids] }))
      await settle()
      expect(newer.view.created).toBeDefined()
      expect(selectedRows(newer.grid.getSnapshot().selection)).toEqual(after)
    }
    // So is one whose result went before its keys were read.
    const { grid, emit, frame } = harness(keySpec, { pickedRows: true })
    const gone = refuse(table({ ids }), 'RESULT_RELEASED')
    emit(gone)
    await settle()
    frame({ selection: selection({ active: cell(0) }) })
    await settle()
    refuse(gone, 'RESULT_RELEASED')
    frame({ selection: all })
    await settle()
    emit(table({ ids }))
    await settle()
    expect(grid.getSnapshot().selection).toBeUndefined()
  })

  it('never cuts a picked range to a few rows when a read of the rows\' keys failed twice and ended short', async () => {
    const ids = ['10', '11', '12', '13', '14', '15', '16'], all: GridSelection = { entry: 'a', active: cell(6), blocks: [{ kind: 'rows', anchor: cell(0), focus: cell(6) }] }
    const failing = () => refuse(table({ ids }), 'SQL_ERROR', 'SQL_ERROR')
    /** Emits a revision whose first read may fail, and lets it be tried again. */
    const show = async ({ emit, timers }: ReturnType<typeof harness>, next: LiveTable) => { emit(next); await settle(); timers.advance(gridLimits.busyRetryMs); await settle() }
    const click = async ({ frame }: ReturnType<typeof harness>, picked: GridSelection) => { frame({ selection: picked }); await settle() }
    // The first revision's read, a swapped-in one's, and the one a remounted grid was built over.
    const kept = (): LiveGridState => ({ topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, selection: selection({ active: cell(0) }), keysIn: 'before', rowKeys: new Map([[0, '10']]), rowCount: 1, allKeys: true })
    for (const from of ['first', 'swapped in', 'remounted']) for (const [extended, after] of [[false, [1]], [true, []]] as const) {
      const shown = harness(keySpec, { pickedRows: true, ...from === 'remounted' ? { state: kept() } : {} })
      if (from === 'swapped in') await show(shown, table({ ids }))
      await show(shown, failing())
      expect(shown.view.created).toBeDefined()
      expect(shown.view.swaps).toHaveLength(from === 'swapped in' ? 1 : 0)
      // The clicked row's key is read for it, so that row is followed; a range extended from it is known in part
      // only, but for a remounted grid, which reads the rows again once it is built.
      await click(shown, selection({ active: cell(0) }))
      if (extended) await click(shown, all)
      await show(shown, table({ ids: ['9', ...ids] }))
      expect(selectedRows(shown.grid.getSnapshot().selection), from).toEqual(extended && from === 'remounted' ? [7, 1] : after)
    }
    // A range known whole is dropped too when the next revision's read stops part of the way, not cut to the rows it reached.
    const many = Array.from({ length: 5000 }, (_, row) => String(row)), range = (from: number, to: number): GridSelection => ({ entry: 'a', active: cell(to), blocks: [{ kind: 'rows', anchor: cell(from), focus: cell(to) }] })
    for (const [picked, after] of [[range(4090, 4100), []], [range(10, 12), [13, 11]]] as const) {
      const shown = harness(keySpec, { pickedRows: true }), next = table({ ids: ['new', ...many] }), read = next.handle.getWindow.bind(next.handle)
      next.handle.getWindow = (first, ...rest) => first > 0 ? Promise.reject(new ResultError('SQL_ERROR', 'SQL_ERROR')) : read(first, ...rest)
      await show(shown, table({ ids: many }))
      await click(shown, picked)
      await show(shown, next)
      expect(shown.view.swaps).toHaveLength(1)
      expect(selectedRows(shown.grid.getSnapshot().selection)).toEqual(after)
    }
  })

  it('goes on to a revision that came while an earlier one was read, without waiting for another', async () => {
    /** A table whose first read waits until it is let go, and then answers or fails. */
    const held = (ids: string[]) => {
      const next = table({ ids }), read = next.handle.getWindow.bind(next.handle)
      let end!: (failed?: boolean) => void
      const ended = new Promise<boolean | undefined>(done => { end = done })
      next.handle.getWindow = async (...args: Parameters<typeof read>) => { if (await ended) throw new ResultError('RESULT_RELEASED', 'gone'); return read(...args) }
      return { next, end }
    }
    const { grid, view, emit, frame, timers } = harness(keySpec, { pickedRows: true })
    emit(table({ ids: ['10', '11', '12'] }))
    await settle()
    frame({ selection: pickThree })
    const gone = held(['8', '10', '11', '12']), newest = table({ ids: ['9', '10', '11', '12'] })
    emit(gone.next)
    await settle()
    emit(newest)
    await settle()
    expect(view.swaps).toHaveLength(0)
    gone.end(true)
    await settle()
    timers.advance(prepareMs)
    await settle()
    expect(view.swaps.map(swap => swap.handle)).toEqual([newest.handle])
    expect(selectedRows(grid.getSnapshot().selection)).toEqual([3, 1])
    // So does a grid that is built again: the first revision places its rows, the one that came meanwhile swaps in.
    const state: LiveGridState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, selection: pickThree, keysIn: 'before', rowKeys: new Map([[0, '10'], [1, '11'], [2, '12']]), rowCount: 3, allKeys: true }
    const again = harness(keySpec, { state, pickedRows: true }), first = held(['10', '11', '12']), later = table({ ids: ['9', '10', '11', '12'] })
    again.emit(first.next)
    await settle()
    again.emit(later)
    await settle()
    expect(again.view.created).toBeUndefined()
    first.end()
    await settle()
    again.timers.advance(prepareMs)
    await settle()
    expect(again.view.created).toBe(first.next)
    expect(again.view.swaps.map(swap => swap.handle)).toEqual([later.handle])
    expect(selectedRows(again.grid.getSnapshot().selection)).toEqual([3, 1])
  })

  it('drops keys read from a revision that was swapped out while they were read', async () => {
    const { live, emit, frame } = harness()
    let release!: () => void
    const slow = table({ ids: ['1', '2', '3'] })
    const read = slow.handle.getWindow.bind(slow.handle)
    ;(slow.handle as { getWindow: ResultHandle['getWindow'] }).getWindow = (...args) => new Promise(resolve => { release = () => resolve(read(...args)) })
    emit(slow)
    frame({ selection: selection({ active: cell(2) }), viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    await settle()
    const next = table({ ids: ['9', '8', '7'] })
    emit(next)
    await settle()
    release()
    await settle()
    // The old revision's keys never went; the new revision's rows were read and sent instead (a view at the top does
    // not follow its first row).
    expect(live.track.mock.calls.map(call => call[1])).toEqual([['7', '8']])
  })

  it('reads a revision\'s first rows before it swaps in, at most a moment, and swaps a newer one in at once', async () => {
    const { grid, view, emit, frame, timers } = harness()
    const first = table({ ids: ['1', '2', '3'] })
    emit(first)
    frame({ viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    view.hold = true
    // While its rows are read, the grid shows the revision it had: nothing swaps, and Copy reads that one.
    const second = table({ ids: ['2', '3', '4'] })
    emit(second)
    await settle()
    expect(view.swaps).toHaveLength(0)
    expect(grid.getSnapshot().table).toBe(first)
    // A view at the top prepares the top.
    expect(view.prepares.at(-1)?.firstRow).toBe(0)
    view.prepares.at(-1)!.finish()
    await settle()
    expect(view.swaps.map(swap => swap.handle)).toEqual([second.handle])
    expect(grid.getSnapshot().table).toBe(second)
    // A prepare that takes too long: the revision swaps in after prepareMs anyway.
    const third = table({ ids: ['3', '4', '5'] })
    emit(third)
    timers.advance(prepareMs - 1)
    expect(view.swaps).toHaveLength(1)
    timers.advance(1)
    expect(view.swaps.map(swap => swap.handle)).toEqual([second.handle, third.handle])
    expect(view.prepares.at(-1)?.signal?.aborted).toBe(true)
    // A newer revision while one is prepared retired the one shown: it swaps in at once, and the prepared one never does.
    const fourth = table({ ids: ['4', '5', '6'] }), fifth = table({ ids: ['5', '6', '7'] })
    emit(fourth)
    emit(fifth)
    expect(view.swaps.map(swap => swap.handle)).toEqual([second.handle, third.handle, fifth.handle])
    view.prepares.at(-1)!.finish()
    timers.advance(prepareMs)
    await settle()
    expect(view.swaps).toHaveLength(3)
    grid.dispose()
  })

  it('follows an append table\'s tail, counts the rows that arrive while scrolled up, and keeps following through a roll', () => {
    const { grid, view, emit, frame } = harness(logSpec)
    const segment = table({ mode: 'append', rows: 100 })
    emit(segment)
    frame({ viewport: { firstRow: 80, lastRow: 99, rows: 100, atEnd: true } })
    expect(grid.getSnapshot()).toMatchObject({ following: true, newRows: 0 })
    // The user scrolled up; 30 rows arrive in the same segment (no swap), then the grid's next frame reports them.
    frame({ viewport: { firstRow: 20, lastRow: 39, rows: 100, atEnd: false } })
    emit({ ...segment, descriptor: { ...segment.descriptor, rowsAvailable: 130 } })
    frame({ viewport: { firstRow: 20, lastRow: 39, rows: 130, atEnd: false } })
    expect(view.swaps).toHaveLength(0)
    expect(grid.getSnapshot()).toMatchObject({ following: false, newRows: 30 })
    // Jump to latest scrolls to the end, which follows again.
    grid.jumpToEnd()
    expect(view.ends).toBe(1)
    frame({ viewport: { firstRow: 110, lastRow: 129, rows: 130, atEnd: true } })
    expect(grid.getSnapshot()).toMatchObject({ following: true, newRows: 0 })
    // A roll swaps to the new segment, maps no rows, and stays at the tail.
    emit(table({ mode: 'append', rows: 5, rolledFrom: segment.descriptor.resultId }))
    expect(view.swaps).toHaveLength(1)
    expect(view.swaps[0].mapRow(3)).toBe(-1)
    expect(view.ends).toBe(2)
    // Scrolled up, a restart (a new filter) keeps the view where it is; a roll still goes to the tail.
    frame({ viewport: { firstRow: 0, lastRow: 2, rows: 5, atEnd: false } })
    emit(table({ mode: 'append', rows: 4, restarted: true }))
    expect(view.ends).toBe(2)
    expect(view.swaps.at(-1)?.top).toBe(0)
    expect(view.swaps[0].top).toBeUndefined()
    // No row arrived since the restart: none is new, before or after the grid's first frame of it.
    expect(grid.getSnapshot().newRows).toBe(0)
    frame({ viewport: { firstRow: 0, lastRow: 3, rows: 4, atEnd: false } })
    expect(grid.getSnapshot().newRows).toBe(0)
    emit(table({ mode: 'append', rows: 2, rolledFrom: 1 }))
    expect(view.ends).toBe(3)
  })

  it('counts only the rows that arrive after a restart while scrolled up, however many the new segment starts with', () => {
    const { grid, emit, frame } = harness(logSpec)
    emit(table({ mode: 'append', rows: 100 }))
    frame({ viewport: { firstRow: 80, lastRow: 99, rows: 100, atEnd: true } })
    frame({ viewport: { firstRow: 20, lastRow: 39, rows: 100, atEnd: false } })
    const restarted = table({ mode: 'append', rows: 1000, restarted: true })
    emit(restarted)
    frame({ viewport: { firstRow: 0, lastRow: 19, rows: 1000, atEnd: false } })
    expect(grid.getSnapshot()).toMatchObject({ following: false, newRows: 0 })
    emit({ ...restarted })
    frame({ viewport: { firstRow: 0, lastRow: 19, rows: 1012, atEnd: false } })
    expect(grid.getSnapshot().newRows).toBe(12)
  })

  it('reports where a swap moved the selection, with the active row\'s key, to the grid\'s owner', async () => {
    const { grid, emit, frame } = harness()
    emit(table({ ids: ['10', '11', '12', '13', '14'] }))
    frame({ selection: selection({ active: cell(3, 1) }), viewport: { firstRow: 0, lastRow: 4, rows: 5, atEnd: true } })
    await settle()
    expect(grid.getSnapshot()).toMatchObject({ selection: { active: cell(3, 1) }, activeKey: '13' })
    // 13 left the source; the row below it (14) is now at row 2, so the selection moves there, and the owner hears of it.
    emit(table({ ids: ['10', '12', '14', '15'], tracked: { seq: 1, rows: [-1, 2, 1, 0], keys: ['13', '14', '12', '10'] } }))
    await settle()
    expect(grid.getSnapshot()).toMatchObject({ selection: { active: cell(2, 1) }, activeKey: '14' })
  })

  it('reads the active row\'s cells for its owner\'s row actions, never a row the selection only sits on before a swap is placed', async () => {
    const { grid, emit, frame } = harness()
    expect(await grid.activeRow(['id'])).toBeUndefined()
    emit(table({ ids: ['10', '11', '12'] }))
    frame({ selection: selection({ active: cell(1, 1) }), viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    await settle()
    expect(await grid.activeRow(['id'])).toEqual({ id: '11' })
    expect(await grid.activeRow(['nope'])).toBeUndefined()
    // A revision the backend sampled under an older track list: the selection stays at row 1, which now holds 12, while
    // the grid still follows 11, so no action may name what row 1 holds.
    emit(table({ ids: ['10', '12'] }))
    await settle()
    expect(grid.getSnapshot().activeKey).toBe('11')
    expect(await grid.activeRow(['id'])).toBeUndefined()
  })

  it('says what the row just made active holds from the rows in memory, before any read answers', async () => {
    const { grid, view, emit, frame } = harness()
    expect(grid.peekActiveRow(['name'])).toBeUndefined()
    emit(table({ ids: ['10', '11', '12'] }))
    frame({ selection: selection({ active: cell(0, 1) }), viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    await settle()
    // Not in memory yet: nothing is said.
    expect(grid.peekActiveRow(['name'])).toBeUndefined()
    view.memory = [['10', 'ten'], ['11', null], ['12', 'twelve']]
    frame({ selection: selection({ active: cell(1, 1) }) })
    expect(grid.peekActiveRow(['name', 'id'])).toEqual({ name: null, id: '11' })
    expect(grid.peekActiveRow(['nope'])).toBeUndefined()
    await settle()
    // As activeRow: a revision that placed no rows yet has another row at that index, which nobody chose.
    emit(table({ ids: ['10', '12'] }))
    await settle()
    view.memory = [['10', 'ten'], ['12', 'twelve']]
    expect(grid.getSnapshot().activeKey).toBe('11')
    expect(grid.peekActiveRow(['name'])).toBeUndefined()
  })

  it('answers a row action whose read a new revision overtook, with the row the user chose', async () => {
    const { grid, emit, frame } = harness()
    const first = table({ ids: ['10', '11', '12'] })
    emit(first)
    frame({ selection: selection({ active: cell(1, 1) }), viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    await settle()
    // The next sample moves 11 to row 0 while the action reads row 1: what it read is still the row chosen.
    const held = holdReads(first)
    const read = grid.activeRow(['id'])
    emit(table({ ids: ['11', '10', '12'], tracked: { seq: 1, rows: [0, 2, 1], keys: ['11', '12', '10'] } }))
    await settle()
    held.finish()
    expect(await read).toEqual({ id: '11' })
  })

  it('reads a row action again when a new revision released the one it was reading, only for the same row\'s key', async () => {
    const { grid, emit, frame } = harness()
    const start = async (ids: string[]) => {
      const shown = table({ ids, tracked: { seq: 1, rows: [0, 1, 2], keys: ids } })
      emit(shown)
      await settle()
      frame({ selection: selection({ active: cell(1, 1) }), viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
      await settle()
      return { held: holdReads(shown), read: grid.activeRow(['id']) }
    }
    const moved = await start(['10', '11', '12'])
    emit(table({ ids: ['11', '10', '12'], tracked: { seq: 1, rows: [0, 2, 1], keys: ['11', '12', '10'] } }))
    await settle()
    moved.held.release()
    expect(await moved.read).toEqual({ id: '11' })
    // 11 left the sample: the selection moved to its neighbour, which the user did not choose.
    const left = await start(['10', '11', '12'])
    emit(table({ ids: ['10', '12'], tracked: { seq: 2, rows: [0, -1, 1], keys: ['10', '11', '12'] } }))
    await settle()
    expect(grid.getSnapshot().activeKey).toBe('12')
    left.held.release()
    expect(await left.read).toBeUndefined()
    // Released with no newer revision shown: nothing to read.
    const gone = await start(['10', '11', '12'])
    gone.held.release()
    expect(await gone.read).toBeUndefined()
  })

  it('moves a selection whose row and tracked neighbours all left to its old index, not to a row it only guessed', async () => {
    // As the synthetic grid does: each revision drops the lowest ids and adds new ones at the bottom.
    const { grid, live, emit, frame } = harness()
    emit(table({ ids: ['10', '11', '12', '13', '14'] }))
    frame({ selection: selection({ active: cell(0, 1) }), viewport: { firstRow: 0, lastRow: 4, rows: 5, atEnd: true } })
    await settle()
    expect(live.track).toHaveBeenLastCalledWith('debug.synthetic.grid', ['10', '11'], 0, 1)
    // 10 and its neighbour 11 left; row 2 (12) was never tracked, and its old index now holds 14.
    emit(table({ ids: ['12', '13', '14', '15', '16'], tracked: { seq: 1, rows: [-1, -1], keys: ['10', '11'] } }))
    await settle()
    expect(grid.getSnapshot()).toMatchObject({ selection: { active: cell(0, 1) }, activeKey: '12' })
  })

  it('says when the result it shows is lost, and listens only to the result it shows', async () => {
    const { grid, emit } = harness()
    const shown = table({ ids: ['1'] })
    emit(shown)
    expect(grid.getSnapshot().lost).toBe(false)
    const published = vi.fn()
    grid.subscribe(published)
    shown.lose()
    expect(grid.getSnapshot().lost).toBe(true)
    expect(published).toHaveBeenCalledTimes(1)
    const next = table({ ids: ['1'] })
    emit(next)
    await settle()
    expect(grid.getSnapshot()).toMatchObject({ table: next, lost: false })
    expect([shown.listeners.size, next.listeners.size]).toEqual([0, 1])
    grid.dispose()
    expect(next.listeners.size).toBe(0)
  })

  it('publishes only what changed: scrolling a snapshot table renders nothing', async () => {
    const { grid, emit, frame } = harness()
    emit(table({ ids: Array.from({ length: 100 }, (_, index) => String(index)) }))
    frame({ viewport: { firstRow: 0, lastRow: 10, rows: 100, atEnd: false } })
    await settle()
    const published = vi.fn()
    grid.subscribe(published)
    for (let first = 1; first <= 20; first++) frame({ viewport: { firstRow: first, lastRow: first + 10, rows: 100, atEnd: false } })
    await settle()
    expect(published).not.toHaveBeenCalled()
  })

  it('sorts a snapshot by catalogue column id for its own table, never by the tone, and clears the sort', () => {
    const { grid, live, emit } = harness()
    emit(table({ ids: ['1'] }))
    grid.sortBy(1, true)
    expect(live.setProbe).toHaveBeenLastCalledWith('debug.synthetic.grid', { sort: [{ column: 'name', descending: true, table: 0 }] })
    expect(grid.getSnapshot().sort).toEqual([{ column: 'name', descending: true }])
    grid.sortBy('id')
    expect(live.setProbe).toHaveBeenLastCalledWith('debug.synthetic.grid', { sort: [{ column: 'id', descending: false, table: 0 }] })
    grid.sortBy(2)
    grid.sortBy('nope')
    expect(live.setProbe).toHaveBeenCalledTimes(2)
    grid.sortBy(undefined)
    expect(live.setProbe).toHaveBeenLastCalledWith('debug.synthetic.grid', { sort: undefined })
    expect(grid.getSnapshot().sort).toBeUndefined()
    // An append table is in id order: no sort.
    const log = harness(logSpec)
    log.grid.sortBy(0)
    expect(log.live.setProbe).not.toHaveBeenCalled()
  })

  it('cycles a header sort as a results grid does, with a modifier adding keys, and shows it by shown column', () => {
    const { grid, live, emit } = harness()
    emit(table({ ids: ['1'] }))
    expect(grid.sortable).toBe(true)
    const last = () => live.setProbe.mock.lastCall?.[1].sort
    grid.cycleSort(1)
    expect(last()).toEqual([{ column: 'name', descending: false, table: 0 }])
    grid.cycleSort(1)
    expect(last()).toEqual([{ column: 'name', descending: true, table: 0 }])
    expect(grid.headerSort()).toEqual([{ column: 1, descending: true }])
    grid.cycleSort(1)
    expect(last()).toBeUndefined()
    // Another column without the modifier starts again; with it, the column is a further key that cycles off.
    grid.cycleSort(1)
    grid.cycleSort(0, true)
    expect(last()).toEqual([{ column: 'name', descending: false, table: 0 }, { column: 'id', descending: false, table: 0 }])
    expect(grid.headerSort()).toEqual([{ column: 1, descending: false }, { column: 0, descending: false }])
    grid.cycleSort(0, true)
    expect(last()).toEqual([{ column: 'name', descending: false, table: 0 }, { column: 'id', descending: true, table: 0 }])
    grid.cycleSort(0, true)
    expect(last()).toEqual([{ column: 'name', descending: false, table: 0 }])
    // With two keys a plain click sorts by the column alone; the tone column never sorts.
    grid.cycleSort(0, true)
    grid.cycleSort(0)
    expect(last()).toEqual([{ column: 'id', descending: false, table: 0 }])
    const calls = live.setProbe.mock.calls.length
    grid.cycleSort(2)
    expect(live.setProbe).toHaveBeenCalledTimes(calls)
    const log = harness(logSpec)
    expect(log.grid.sortable).toBe(false)
    log.grid.cycleSort(0)
    expect(log.live.setProbe).not.toHaveBeenCalled()
  })

  it('copies the selection of the revision it shows, over the shown columns only, and saves that revision', async () => {
    const { grid, view, emit, copies, api } = harness()
    const shown = table({ ids: ['1', '2', '3'] })
    emit(shown)
    view.selection = { entry: 'a', active: cell(0), blocks: [{ kind: 'rows', anchor: cell(0), focus: cell(1) }] }
    await grid.copy(true)
    expect(copies).toEqual([{ jobId: 'job', generation: 1, resultId: shown.descriptor.resultId, headers: true, parts: [{ rows: [[0, 1]], columns: [[0, 1]] }] }])
    await grid.save('Processes.csv', 'csv')
    expect(api.saveResults).toHaveBeenCalledWith({ jobId: 'job', generation: 1, resultId: shown.descriptor.resultId, suggestedName: 'Processes.csv', format: 'csv' })
  })

  it('never shows, copies or sorts a hidden identity column', async () => {
    // A Job History row: the job's full reference stays in the row for the owner's actions, after the shown columns.
    const hiddenSpec: LiveTableSpec = { ...keySpec, columns: [keySpec.columns[0], keySpec.columns[1], { id: 'ref', name: 'Ref', dataType: 'nvarchar', role: 'hidden' }, keySpec.columns[2]] }
    const { grid, view, emit, copies, live } = harness(hiddenSpec)
    const shown = table({ ids: ['1', '2'], spec: hiddenSpec })
    emit(shown)
    view.selection = { entry: 'a', active: cell(0), blocks: [{ kind: 'all', anchor: cell(0), focus: cell(0) }] }
    await grid.copy(false)
    expect(copies).toEqual([{ jobId: 'job', generation: 1, resultId: shown.descriptor.resultId, headers: false, parts: [{ rows: [[0, Number.MAX_SAFE_INTEGER]], columns: [[0, 1]] }] }])
    grid.sortBy(2)
    grid.sortBy('ref')
    grid.cycleSort(2)
    expect(live.setProbe).not.toHaveBeenCalled()
    expect(grid.canSort(1)).toBe(true)
    expect(grid.canSort(2)).toBe(false)
    // A probe sort that names the hidden column marks no header: it has none to draw on.
    expect(grid.headerSort([{ column: 'ref', descending: false }, { column: keySpec.columns[1]!.id, descending: true }])).toEqual([{ column: 1, descending: true }])
  })

  it('sorts only its own table of a probe, keeps the other tables\' keys, and shows a sort the probe already had', () => {
    // Table 1 of a probe whose table 0 is sorted by cpu: its grid sorts by id without touching table 0's key.
    const second = harness(keySpec, { index: 1, options: { sort: [{ column: 'id', descending: true, table: 0 }] } })
    second.emit(table({ ids: ['1'] }))
    expect(second.grid.getSnapshot().sort).toBeUndefined()
    second.grid.sortBy('name', true)
    expect(second.live.setProbe).toHaveBeenLastCalledWith('debug.synthetic.grid', { sort: [{ column: 'name', descending: true, table: 1 }, { column: 'id', descending: true, table: 0 }] })
    second.grid.sortBy(undefined)
    expect(second.live.setProbe).toHaveBeenLastCalledWith('debug.synthetic.grid', { sort: [{ column: 'id', descending: true, table: 0 }] })
    // Its own keys never evict a sibling table's: table 1's four keys stay while table 0 sorts by two (six in all).
    const siblings = ['groupName', 'items', 'a', 'b'].map(column => ({ column, descending: false, table: 1 }))
    const crowded = harness(keySpec, { options: { sort: siblings } })
    crowded.emit(table({ ids: ['1'] }))
    crowded.grid.cycleSort('id')
    crowded.grid.cycleSort('name', true)
    expect(crowded.live.setProbe).toHaveBeenLastCalledWith('debug.synthetic.grid', { sort: [{ column: 'id', descending: false, table: 0 }, { column: 'name', descending: false, table: 0 }, ...siblings] })
    // A grid built again over a sorted probe shows its sort from the start, as does a probe-wide key on a column it has.
    const remounted = harness(keySpec, { options: { sort: [{ column: 'id', descending: true, table: 0 }, { column: 'name', descending: false, table: 1 }] } })
    expect(remounted.grid.getSnapshot().sort).toEqual([{ column: 'id', descending: true }])
    expect(harness(keySpec, { index: 1, options: { sort: [{ column: 'name', descending: false }] } }).grid.getSnapshot().sort).toEqual([{ column: 'name', descending: false }])
    // A probe-wide key sorts every table with its column: sorting table 0 keeps it on the groups table (table 1, which has
    // items), and clearing table 0's sort keeps it there too.
    const wide = harness(keySpec, { options: { sort: [{ column: 'items', descending: true }, { column: 'name', descending: false }] } })
    wide.grid.sortBy('id')
    expect(wide.live.setProbe).toHaveBeenLastCalledWith('debug.synthetic.grid', { sort: [{ column: 'id', descending: false, table: 0 }, { column: 'items', descending: true, table: 1 }] })
    wide.grid.sortBy(undefined)
    expect(wide.live.setProbe).toHaveBeenLastCalledWith('debug.synthetic.grid', { sort: [{ column: 'items', descending: true, table: 1 }] })
    // A table with its own key for the column keeps only that one.
    const both = harness(keySpec, { options: { sort: [{ column: 'items', descending: false, table: 1 }, { column: 'items', descending: true }] } })
    both.grid.sortBy(undefined)
    expect(both.live.setProbe).toHaveBeenLastCalledWith('debug.synthetic.grid', { sort: [{ column: 'items', descending: false, table: 1 }] })
  })

  it('keeps following the selected row\'s key while the next revision has not answered it, and moves there once one does', async () => {
    const { grid, live, emit, frame } = harness()
    emit(table({ ids: ['10', '11', '12', '13', '14'] }))
    frame({ selection: selection({ active: cell(3, 1) }), viewport: { firstRow: 0, lastRow: 4, rows: 5, atEnd: true } })
    await settle()
    expect(live.track).toHaveBeenLastCalledWith('debug.synthetic.grid', ['13', '14', '12'], 0, 1)
    // Sampled under an older list (10, 11): 13 is now at row 0 and row 3 holds 11, but this revision cannot say so.
    emit(table({ ids: ['13', '12', '14', '11', '10'], tracked: { seq: 1, rows: [4, 3], keys: ['10', '11'] } }))
    await settle()
    // The selection stays at row 3 for now, but the grid still means 13: it says so, and goes on sending 13, not 11.
    expect(grid.getSnapshot()).toMatchObject({ selection: { active: cell(3, 1) }, activeKey: '13' })
    expect(live.track.mock.lastCall![1][0]).toBe('13')
    // The next revision answers 13's list: the selection moves to it.
    emit(table({ ids: ['13', '12', '14', '11', '10'], tracked: { seq: 2, rows: [0, 4, 2], keys: ['13', '10', '14'] } }))
    await settle()
    expect(grid.getSnapshot()).toMatchObject({ selection: { active: cell(0, 1) }, activeKey: '13' })
  })

  it('takes a click on a row whose key it still waits for as the row the user sees', async () => {
    const { grid, live, emit, frame } = harness()
    emit(table({ ids: ['10', '11', '12', '13', '14'] }))
    frame({ selection: selection({ active: cell(3, 1) }), viewport: { firstRow: 0, lastRow: 4, rows: 5, atEnd: true } })
    await settle()
    emit(table({ ids: ['13', '12', '14', '11', '10'], tracked: { seq: 1, rows: [4, 3], keys: ['10', '11'] } }))
    await settle()
    expect(grid.getSnapshot().activeKey).toBe('13')
    // The user clicks row 3 again: they chose 11, which the revision placed there.
    frame({ selection: selection({ active: cell(3, 0) }) })
    await settle()
    expect(grid.getSnapshot().activeKey).toBe('11')
    expect(live.track.mock.lastCall![1][0]).toBe('11')
  })

  it('says when the view stopped and its result was released, dormant or for good, and copies nothing then', async () => {
    const { grid, view, emit, setStatus, api } = harness()
    const shown = table({ ids: ['1', '2'] })
    emit(shown)
    view.selection = selection({ active: cell(0) })
    // Hidden long enough: the view went dormant, and its end released the rows.
    setStatus('dormant')
    shown.release()
    expect(grid.getSnapshot()).toMatchObject({ released: 'dormant', lost: false })
    setStatus('ended')
    expect(grid.getSnapshot().released).toBe('stopped')
    await expect(grid.copy(false)).resolves.toEqual({ ok: false, error: liveGridText.stopped, code: 'RESULT_UNAVAILABLE' })
    await expect(grid.save('Processes.csv')).resolves.toMatchObject({ ok: false, error: liveGridText.stopped })
    expect(api.copyResults).not.toHaveBeenCalled()
    // A copy whose result is released while it runs answers in the same words.
    const next = table({ ids: ['1', '2'] })
    emit(next)
    await settle()
    expect(grid.getSnapshot().released).toBeUndefined()
    api.copyResults.mockImplementationOnce((async () => { next.release(); return { ok: false as const, error: 'These results were closed. Execute the query again to see them.', code: 'NOT_FOUND' as const } }) as never)
    await expect(grid.copy(false)).resolves.toMatchObject({ ok: false, error: liveGridText.stopped })
  })

  it('reports the selection a grid built over kept state shows, and follows its rows by the kept keys', async () => {
    const shown = table({ ids: ['10', '11', '12', '13'] })
    const key = `1:${shown.descriptor.resultId}`
    // The same result: the kept keys are its rows' keys, so nothing is read again.
    const same = harness(keySpec, { selection: selection({ active: cell(2, 1) }), state: { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, keys: [[2, '12']], keysIn: key } })
    same.emit(shown)
    expect(same.grid.getSnapshot()).toMatchObject({ selection: { active: cell(2, 1) }, activeKey: '12' })
    // A newer revision than the kept keys: they are pinned until a revision places them, and sent as they are.
    const newer = harness(keySpec, { selection: selection({ active: cell(2, 1) }), state: { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, keys: [[2, '99']], keysIn: '1:12345' } })
    newer.emit(table({ ids: ['10', '11', '12', '13'] }))
    newer.frame({ viewport: { firstRow: 0, lastRow: 3, rows: 4, atEnd: true } })
    await settle()
    expect(newer.grid.getSnapshot().activeKey).toBe('99')
    expect(newer.live.track.mock.lastCall![1][0]).toBe('99')
    // The grid writes where it is into the state it was given.
    const state: LiveGridState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false }
    const fresh = harness(keySpec, { state })
    const first = table({ ids: ['10', '11', '12'] })
    fresh.emit(first)
    fresh.frame({ selection: selection({ active: cell(1) }), viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    await settle()
    expect(state).toMatchObject({ keys: [[1, '11']], keysIn: `1:${first.descriptor.resultId}` })
  })

  it('opens a kept append grid where it was: not following, counting the rows that came since', () => {
    const segment = table({ mode: 'append', rows: 130 })
    const state: LiveGridState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, following: false, seenRows: 100, seenIn: `1:${segment.descriptor.resultId}` }
    const { grid, emit, frame } = harness(logSpec, { state })
    emit(segment)
    frame({ viewport: { firstRow: 20, lastRow: 39, rows: 130, atEnd: false } })
    expect(grid.getSnapshot()).toMatchObject({ following: false, newRows: 30 })
    // Another segment than the one counted: every row in it is new.
    const other = harness(logSpec, { state: { ...state, seenIn: '1:1' } })
    other.emit(table({ mode: 'append', rows: 40 }))
    other.frame({ viewport: { firstRow: 0, lastRow: 19, rows: 40, atEnd: false } })
    expect(other.grid.getSnapshot()).toMatchObject({ following: false, newRows: 40 })
  })

  it('stops listening and disposes its grid', () => {
    const { grid, view, emit, ticks, statusListeners } = harness()
    emit(table({ ids: ['1'] }))
    grid.dispose()
    expect(view.disposed).toBe(true)
    expect(ticks.size).toBe(0)
    expect(statusListeners.size).toBe(0)
  })

  it('clears its table\'s track list when disposed, so the backend stops following the rows it selected', async () => {
    const { grid, live, emit, frame } = harness()
    emit(table({ ids: ['10', '11', '12'] }))
    frame({ selection: selection({ active: cell(1) }), viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    await settle()
    expect(live.track).toHaveBeenLastCalledWith('debug.synthetic.grid', ['11', '12', '10'], 0, 1)
    grid.dispose()
    expect(live.track).toHaveBeenLastCalledWith('debug.synthetic.grid', [], 0, 0)
    grid.dispose()
    expect(live.track).toHaveBeenCalledTimes(2)
    // A grid that never sent a list leaves the table's alone.
    const quiet = harness()
    quiet.emit(table({ ids: ['1'] }))
    quiet.grid.dispose()
    expect(quiet.live.track).not.toHaveBeenCalled()
  })

  it('names the selection the grid shows through a revision with no rows and back, where the grid selects the first cell', async () => {
    const { grid, live, view, emit, frame } = harness()
    emit(table({ ids: ['10', '11', '12', '13'] }))
    frame({ selection: selection({ active: cell(1, 1) }), viewport: { firstRow: 0, lastRow: 3, rows: 4, atEnd: true } })
    await settle()
    expect(grid.getSnapshot()).toMatchObject({ selection: { active: cell(1, 1) }, activeKey: '11' })
    // A filter that matches nothing: the swap drops the selection without reporting it, as GridView does.
    emit(table({ ids: [], tracked: { seq: 1, rows: [-1, -1, -1], keys: ['11', '12', '10'] } }))
    await settle()
    expect(view.selection).toBeUndefined()
    expect(grid.getSnapshot().selection).toBeUndefined()
    expect(grid.getSnapshot().activeKey).toBeUndefined()
    // The filter is cleared: GridView's first frame over the rows selects the first cell without reporting it.
    emit(table({ ids: ['20', '21', '22'] }))
    await settle()
    view.selection = selection({ active: cell(0, 0) })
    frame({ viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    await settle()
    expect(grid.getSnapshot()).toMatchObject({ selection: { active: cell(0, 0) }, activeKey: '20' })
    expect(live.track.mock.lastCall![1][0]).toBe('20')
  })

  it('keeps a job\'s own failure while the view goes on, though the samples retired the revision it started on', async () => {
    const { grid, view, emit, api } = harness()
    const shown = table({ ids: ['1', '2'] })
    emit(shown)
    view.selection = selection({ active: cell(0) })
    // Save Results As stays open for two samples, which retire the revision shown; the file was in use.
    const inUse = { ok: false as const, error: 'Could not save Processes.csv: the file is in use by another program.', code: 'EXPORT_FAILED' as const }
    const later = [table({ ids: ['1', '2'] }), table({ ids: ['2', '3'] })]
    api.saveResults.mockImplementationOnce((async () => { for (const next of later) emit(next); shown.release(); return inUse }) as never)
    await expect(grid.save('Processes.csv')).resolves.toEqual(inUse)
    await settle()
    expect(grid.getSnapshot().released).toBeUndefined()
    // A job whose own result was gone while the view still has its rows keeps the backend's words too: the view did not stop.
    const closed = { ok: false as const, error: 'These results were closed before they could be saved.', code: 'RESULT_UNAVAILABLE' as const }
    const newer = table({ ids: ['3'] })
    api.saveResults.mockImplementationOnce((async () => { emit(newer); later[1].release(); return closed }) as never)
    await expect(grid.save('Processes.csv')).resolves.toEqual(closed)
    await settle()
    const copyFailed = { ok: false as const, error: 'The selection is too large to copy.', code: 'TOO_LARGE' as const }
    api.copyResults.mockImplementationOnce((async () => { emit(table({ ids: ['4'] })); newer.release(); return copyFailed }) as never)
    await expect(grid.copy(false)).resolves.toEqual(copyFailed)
    await settle()
    // The view stops while a save runs: its result is gone, and it says so in the live view's words, as it does to a save
    // asked for once it stopped.
    const current = grid.shown as ReturnType<typeof table>
    api.saveResults.mockImplementationOnce((async () => { current.release(); return closed }) as never)
    await expect(grid.save('Processes.csv')).resolves.toEqual({ ...closed, error: liveGridText.stopped })
    await expect(grid.save('Processes.csv')).resolves.toEqual({ ok: false, error: liveGridText.stopped, code: 'RESULT_UNAVAILABLE' })
    expect(api.saveResults).toHaveBeenCalledTimes(3)
  })

  it('marks pinned rows as unplaced on remount over a newer revision until tracked or the user selects a row', async () => {
    const state: LiveGridState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true }
    const first = harness(keySpec, { state })
    first.emit(table({ ids: ['101', '102', '103'] }))
    first.frame({ selection: selection({ active: cell(1, 0) }), viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    await settle()
    expect(first.grid.getSnapshot().activeKey).toBe('102')
    expect(state.keys).toEqual([[1, '102']])
    first.grid.dispose()
    state.selection = selection({ active: cell(1, 0) })

    // Returning to the tab while a newer revision arrived (a new run inserted at top pushed 102 to row 2,
    // so row 1 is now 101 until the backend tracks 102).
    const second = harness(keySpec, { state })
    second.emit(table({ ids: ['104', '101', '102', '103'] }))
    await settle()
    // Row 1 is pinned and marked unplaced so the wrong row (101) is not highlighted while tracking catches up.
    expect(second.view.unplaced.at(-1)).toEqual([1])

    // Once the backend answers with 102's tracked index (row 2), the swap clears unplaced and moves the selection to row 2.
    second.emit(table({ ids: ['104', '101', '102', '103'], tracked: { seq: 1, rows: [2], keys: ['102'] } }))
    await settle()
    expect(second.view.swaps.at(-1)?.unplaced).toBeUndefined()
    expect(second.view.unplaced.at(-1)).toEqual([])
    expect(second.view.selection?.active).toEqual(cell(2, 0))

    // If the user explicitly selects a row while another is unplaced, unplaced clears right away.
    second.grid.dispose()
    state.selection = selection({ active: cell(2, 0) })
    const third = harness(keySpec, { state })
    third.emit(table({ ids: ['105', '104', '101', '102', '103'] }))
    await settle()
    expect(third.view.unplaced.at(-1)).toEqual([2])
    third.frame({ selection: selection({ active: cell(0, 0) }) })
    expect(third.view.unplaced.at(-1)).toEqual([])
  })

  it('keeps the highlight of a row chosen while a sample was on its way when the order did not change, and withholds it when it did', async () => {
    const pick = async () => {
      const made = harness()
      made.emit(table({ ids: ['10', '11', '12', '13'] }))
      made.frame({ selection: selection({ active: cell(2, 0), blocks: [{ kind: 'cells', anchor: cell(1, 0), focus: cell(2, 0) }] }), viewport: { firstRow: 0, lastRow: 3, rows: 4, atEnd: true } })
      await settle()
      return made
    }
    // Sampled before the choice was sent: the revision answers no key, but its rows are where they were.
    const same = await pick()
    same.emit(table({ ids: ['10', '11', '12', '13'], tracked: { seq: 1, rows: [], keys: [] } }))
    await settle()
    expect([same.view.swaps.length, same.view.unplaced.at(-1), same.grid.getSnapshot().activeKey]).toEqual([1, [], '12'])

    const moved = await pick()
    moved.emit(table({ ids: ['9', '10', '11', '12', '13'], tracked: { seq: 1, rows: [], keys: [] } }))
    await settle()
    expect([moved.view.swaps.length, moved.view.unplaced.at(-1), moved.grid.getSnapshot().activeKey]).toEqual([1, [2, 1], '12'])

    // Also a row chosen while the revision's first rows were being read.
    const late = harness()
    late.emit(table({ ids: ['10', '11', '12', '13'] }))
    late.view.hold = true
    late.emit(table({ ids: ['10', '11', '12', '13'], tracked: { seq: 1, rows: [], keys: [] } }))
    late.frame({ selection: selection({ active: cell(2, 0) }), viewport: { firstRow: 0, lastRow: 3, rows: 4, atEnd: true } })
    await settle()
    late.view.prepares[0].finish()
    await settle()
    expect([late.view.swaps.length, late.view.unplaced.at(-1), late.grid.getSnapshot().activeKey]).toEqual([1, [], '12'])
  })

  it('shows the highlight again as soon as the row at its index is read to be the chosen one, without waiting for a sample', async () => {
    const remount = async (ids: string[]) => {
      const state: LiveGridState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, selection: selection({ active: cell(1, 0) }), keys: [[1, '102']], keysIn: 'gone' }
      const made = harness(keySpec, { state })
      made.emit(table({ ids }))
      expect(made.view.unplaced).toEqual([[1]])
      await settle()
      expect(made.grid.getSnapshot().activeKey).toBe('102')
      expect(made.live.track.mock.lastCall![1][0]).toBe('102')
      return made.view.unplaced.at(-1)
    }
    expect(await remount(['101', '102', '103'])).toEqual([])
    expect(await remount(['104', '101', '102', '103'])).toEqual([1])

    // A revision that a newer one overtook swaps in unread; its rows are read right after.
    const { view, emit, frame } = harness()
    emit(table({ ids: ['10', '11', '12'] }))
    frame({ selection: selection({ active: cell(1, 0) }), viewport: { firstRow: 0, lastRow: 2, rows: 3, atEnd: true } })
    await settle()
    view.hold = true
    emit(table({ ids: ['10', '11', '12'] }))
    emit(table({ ids: ['10', '11', '12'] }))
    expect(view.unplaced.at(-1)).toEqual([1])
    await settle()
    expect(view.unplaced.at(-1)).toEqual([])
  })
})
