import { gridLimits as g } from './constants'
import { topRowOf } from './scroll'
import { blockRange, picksRows, type Cell, type GridSelection, type SelectionBlock } from './selection'

// A live grid (LiveGrid) swaps the result it shows for each new revision of its table, and the user keeps their place on
// the same rows: the selection stays index-based (selection.ts), and only a swap moves it, through where each old row
// went in the new revision.

/** Where a row of the old revision is in the new one: its index, or -1 when it is gone. `known`, when the map has it, tells
 *  a row whose place it knows from one it only keeps at its index, not knowing where it went. */
export type RowMap = ((oldRow: number) => number) & { readonly known?: (oldRow: number) => boolean }

const clampRow = (row: number, rows: number) => Math.max(0, Math.min(row, rows - 1))

/**
 * The active row's place after a swap: where it went; when it is gone, where the nearest old row that survived went
 * (below first, then above, at most 64 rows away), so the selection stays among the rows the user was looking at; else
 * its old index, within the new rows. Rows whose place the map does not know (`known`) are passed over: kept at their old
 * index, they would land the selection on whatever row now sits there.
 */
export function survivingRow(oldRow: number, mapRow: RowMap, rows: number): number {
  if (rows <= 0) return 0
  const direct = mapRow(oldRow)
  if (direct >= 0) return clampRow(direct, rows)
  const place = (row: number) => mapRow.known && !mapRow.known(row) ? -1 : mapRow(row)
  for (let step = 1; step <= g.swapSearchRows; step++) {
    const below = place(oldRow + step)
    if (below >= 0) return clampRow(below, rows)
    if (oldRow - step < 0) continue
    const above = place(oldRow - step)
    if (above >= 0) return clampRow(above, rows)
  }
  return clampRow(oldRow, rows)
}

const sameBlock = (a: SelectionBlock, b: SelectionBlock) => a.kind === b.kind && a.anchor.row === b.anchor.row && a.anchor.column === b.anchor.column && a.focus.row === b.focus.row && a.focus.column === b.focus.column
/** Whether two selections select the same cells with the same active cell (a swap tells the grid's owner only of a change). */
export function sameSelection(a: GridSelection | undefined, b: GridSelection | undefined): boolean {
  if (!a || !b) return a === b
  return a.entry === b.entry && a.active.row === b.active.row && a.active.column === b.active.column && a.blocks.length === b.blocks.length && a.blocks.every((block, index) => sameBlock(block, b.blocks[index]))
}

/**
 * The selection over the new revision: the active cell moves with its row (survivingRow); a block of cells or rows moves
 * its anchor and focus with theirs, and collapses to the active cell when either row is gone; whole columns and
 * everything stay whole. Undefined when the new revision has no rows (the grid selects its first cell once rows come).
 */
export function remapSelection(selection: GridSelection | undefined, mapRow: RowMap, rows: number, columns: number): GridSelection | undefined {
  if (!selection || rows <= 0 || columns <= 0) return undefined
  const column = (cell: Cell) => Math.max(0, Math.min(cell.column, columns - 1))
  const active: Cell = { row: survivingRow(selection.active.row, mapRow, rows), column: column(selection.active) }
  const blocks: SelectionBlock[] = []
  const seen = new Set<string>()
  for (const block of selection.blocks) {
    let next: SelectionBlock
    if (block.kind === 'columns' || block.kind === 'all') {
      // Every row stays selected; the corners only say where a later Shift move starts, so they follow the active row.
      next = { kind: block.kind, anchor: { row: active.row, column: column(block.anchor) }, focus: { row: active.row, column: column(block.focus) } }
    } else {
      const anchor = mapRow(block.anchor.row), focus = mapRow(block.focus.row)
      next = anchor < 0 || focus < 0
        ? { kind: 'cells', anchor: active, focus: active }
        : { kind: block.kind, anchor: { row: clampRow(anchor, rows), column: column(block.anchor) }, focus: { row: clampRow(focus, rows), column: column(block.focus) } }
    }
    const key = `${next.kind}:${next.anchor.row}:${next.anchor.column}:${next.focus.row}:${next.focus.column}`
    if (!seen.has(key)) { seen.add(key); blocks.push(next) }
  }
  return { entry: selection.entry, blocks: blocks.length > 0 ? blocks : [{ kind: 'cells', anchor: active, focus: active }], active }
}

/**
 * The selection over the new revision in a grid whose rows are what commands act on (GridView's `pickedRows`): exactly the
 * rows picked before that are still there, wherever they went. A row that left leaves the selection, and none that came in
 * between joins it, so a block may come out as several; whole columns and everything stay whole only while the grid holds
 * the same rows. `before` is the old revision's row count. Undefined when no picked row is left.
 *
 * With `oneRow` (Activity Monitor's session panes) commands act on the active row alone. Once it has left, no other picked row
 * may take its place, so the picked cells and rows go with it. Whole columns and everything pick no row for a command: they stay
 * whole whatever leaves, and only their active cell moves on (survivingRow).
 */
export function pickedSelection(selection: GridSelection | undefined, mapRow: RowMap, before: number, rows: number, columns: number, oneRow = false): GridSelection | undefined {
  if (!selection || rows <= 0 || columns <= 0) return undefined
  const column = (cell: Cell) => Math.max(0, Math.min(cell.column, columns - 1))
  const place = (row: number) => { const at = mapRow(row); return at < rows ? at : -1 }
  let same: boolean | undefined
  const sameRows = () => {
    if (same === undefined) {
      same = before === rows
      for (let row = 0; same && row < before; row++) same = place(row) >= 0
    }
    return same
  }
  const active = place(selection.active.row), blocks: SelectionBlock[] = []
  // The active row was picked unless the last block is a whole column or everything (selection.ts, picksActiveRow).
  const last = selection.blocks.at(-1), lost = oneRow && active < 0 && !!last && picksRows(last)
  const shown = oneRow && active < 0 ? survivingRow(selection.active.row, mapRow, rows) : active
  for (const block of selection.blocks) {
    const open = block.kind === 'columns' || block.kind === 'all'
    if (lost && !open) continue
    if (open && (oneRow || sameRows())) {
      const row = Math.max(0, shown)
      blocks.push({ kind: block.kind, anchor: { row, column: column(block.anchor) }, focus: { row, column: column(block.focus) } })
      continue
    }
    const range = blockRange(block, before, columns), places: number[] = []
    for (let row = range.top; row <= range.bottom; row++) { const at = place(row); if (at >= 0) places.push(at) }
    places.sort((a, b) => a - b)
    const kind = block.kind === 'all' || block.kind === 'rows' ? 'rows' : 'cells'
    // Shift goes on from the end the block was extended to.
    const upwards = !open && block.focus.row < block.anchor.row
    for (let from = 0, at = 1; at <= places.length; at++) {
      if (at < places.length && places[at] <= places[at - 1] + 1) continue
      const top = { row: places[from], column: 0 }, bottom = { row: places[at - 1], column: 0 }, [anchor, focus] = upwards ? [bottom, top] : [top, bottom]
      blocks.push({ kind, anchor: { ...anchor, column: column(block.anchor) }, focus: { ...focus, column: column(block.focus) } })
      from = at
    }
  }
  const end = blocks.at(-1)
  if (!end) return undefined
  return { entry: selection.entry, blocks, active: shown >= 0 ? { row: shown, column: column(selection.active) } : end.focus }
}

/**
 * The scroll offset over the new revision: the first row shown stays first, at the same pixel offset, wherever it went.
 * A view at the very top stays at the top (rows that arrive above are seen, as at the end of a log), and a first row
 * that is gone keeps the offset.
 */
export function remapTop(virtualTop: number, mapRow: RowMap): number {
  if (virtualTop <= 0) return 0
  const top = topRowOf(virtualTop), mapped = mapRow(top)
  return mapped >= 0 ? mapped * g.rowHeight + (virtualTop - top * g.rowHeight) : virtualTop
}
