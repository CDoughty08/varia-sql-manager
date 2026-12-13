import type { ColumnRange, CopyPart } from '../../../shared/contracts'
import { gridLimits as g } from './constants'
import type { ColumnAxis } from './layout'
import { copyPlan, type GridSelection, type SelectionBlock } from './selection'

/** Maximum number of columns that may be pinned simultaneously on the left edge. */
export const MAX_PINNED_COLUMNS = 8
/** Maximum share of the grid viewport width that pinned columns may occupy (60%). */
export const MAX_PINNED_WIDTH_RATIO = 0.6

/**
 * Per-result-entry user column layout (independent of `hidden-columns.ts` protocol trailing suffixes).
 * Stored in `GridViewState` so switching Result tabs or re-rendering preserves pinning, visibility and order
 * for that result set, and resets cleanly on a new query execution.
 */
export interface ColumnLayoutState {
  /** Base descriptor column indices pinned on the left, in display order (at most MAX_PINNED_COLUMNS). */
  readonly pinned: readonly number[]
  /** Base descriptor column indices hidden by the user (never all columns). */
  readonly hidden: readonly number[]
  /** Full permutation of base descriptor column indices (length === totalColumns); absent means natural order. */
  readonly order?: readonly number[]
}

export const emptyColumnLayoutState: ColumnLayoutState = { pinned: [], hidden: [] }

export interface ColumnLayoutChange {
  readonly state: ColumnLayoutState
  readonly changed: boolean
  readonly blockedReason?: string
}

export type PinBlockReason = 'already-pinned' | 'max-count' | 'max-width' | 'invalid'
export type PinCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: PinBlockReason; readonly message: string }

/** Compiled, allocation-free-per-frame mapping between display columns (0..visibleCount-1) and base descriptor columns (0..totalColumns-1). */
export interface ColumnViewLayout {
  readonly totalColumns: number
  /** True when 0 pinned, 0 hidden and natural descriptor order [0..totalColumns-1]: enables the zero-overhead fast path. */
  readonly isDefault: boolean
  /** Pinned columns in leading display positions 0..pinnedCount-1. */
  readonly pinnedCount: number
  /** Visible display columns (pinned + unpinned visible; >= 1 whenever totalColumns >= 1). */
  readonly visibleCount: number
  /** User-hidden column count (totalColumns - visibleCount). */
  readonly hiddenCount: number
  /** Display index (0..visibleCount-1) -> base descriptor column index. */
  readonly displayToDescriptor: Int32Array
  /** Base descriptor column index (0..totalColumns-1) -> display index, or -1 if hidden. */
  readonly descriptorToDisplay: Int32Array
  /** Pinned base descriptor column indices in display order. */
  readonly pinnedDescriptors: readonly number[]
  /** Set of user-hidden base descriptor column indices. */
  readonly hiddenSet: ReadonlySet<number>
  /** All base descriptor columns in picker order: pinned first (pin order), then remaining in user/natural order. */
  readonly pickerOrder: readonly number[]
  descriptorOf(displayIndex: number): number
  displayOf(descriptorIndex: number): number
  isPinned(descriptorIndex: number): boolean
  isHidden(descriptorIndex: number): boolean
  /** Explicit ordered list of visible base descriptor column indices (pinned first, then unpinned visible). */
  visibleDescriptorColumns(): readonly number[]
}

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max)
const validColumn = (index: number, totalColumns: number): boolean => Number.isInteger(index) && index >= 0 && index < totalColumns

function isIdentityOrder(order: readonly number[] | undefined, totalColumns: number): boolean {
  if (!order || order.length !== totalColumns) return true
  for (let i = 0; i < totalColumns; i++) if (order[i] !== i) return false
  return true
}

/** Normalizes any raw `ColumnLayoutState` against `totalColumns`, enforcing all invariants. */
export function normalizeColumnLayout(totalColumns: number, state?: ColumnLayoutState): ColumnLayoutState {
  const count = Math.max(0, Math.floor(totalColumns))
  if (count === 0 || !state) return emptyColumnLayoutState
  const pinned: number[] = []
  const pinnedSet = new Set<number>()
  for (const col of state.pinned) {
    if (!validColumn(col, count) || pinnedSet.has(col)) continue
    if (pinned.length >= MAX_PINNED_COLUMNS) break
    pinnedSet.add(col)
    pinned.push(col)
  }
  const hidden: number[] = []
  const hiddenSet = new Set<number>()
  for (const col of state.hidden) {
    if (!validColumn(col, count) || pinnedSet.has(col) || hiddenSet.has(col)) continue
    if (hidden.length + 1 >= count) break
    hiddenSet.add(col)
    hidden.push(col)
  }
  let order: number[] | undefined
  if (state.order && state.order.length > 0) {
    const seen = new Set<number>()
    const next: number[] = []
    for (const col of state.order) {
      if (validColumn(col, count) && !seen.has(col)) { seen.add(col); next.push(col) }
    }
    for (let col = 0; col < count; col++) if (!seen.has(col)) next.push(col)
    if (!isIdentityOrder(next, count)) order = next
  }
  if (pinned.length === 0 && hidden.length === 0 && !order) return emptyColumnLayoutState
  return order ? { pinned, hidden, order } : { pinned, hidden }
}

/** Whether `state` is completely unmodified (no pins, no hidden columns, natural order). */
export function isDefaultColumnLayout(state: ColumnLayoutState | undefined, totalColumns?: number): boolean {
  if (!state) return true
  if (state.pinned.length > 0 || state.hidden.length > 0) return false
  if (!state.order) return true
  const count = totalColumns ?? state.order.length
  return isIdentityOrder(state.order, count)
}

/** Structural equality check for two normalized column layout states. */
export function sameColumnLayoutState(a: ColumnLayoutState | undefined, b: ColumnLayoutState | undefined): boolean {
  const left = a ?? emptyColumnLayoutState, right = b ?? emptyColumnLayoutState
  if (left === right) return true
  if (left.pinned.length !== right.pinned.length || left.hidden.length !== right.hidden.length) return false
  if ((left.order?.length ?? 0) !== (right.order?.length ?? 0)) return false
  for (let i = 0; i < left.pinned.length; i++) if (left.pinned[i] !== right.pinned[i]) return false
  for (let i = 0; i < left.hidden.length; i++) if (left.hidden[i] !== right.hidden[i]) return false
  if (left.order && right.order) {
    for (let i = 0; i < left.order.length; i++) if (left.order[i] !== right.order[i]) return false
  }
  return true
}

/**
 * Maximum width in CSS pixels that pinned columns may occupy in a viewport of `viewportWidth`.
 * Enforces both the 60% viewport width cap and leaves room for at least one minimum-width scrollable column
 * beside `rowHeader` when `rowHeader > 0`.
 */
export function pinnedWidthCap(viewportWidth: number, rowHeader = 0): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return Number.POSITIVE_INFINITY
  const byRatio = Math.floor(viewportWidth * MAX_PINNED_WIDTH_RATIO)
  if (rowHeader > 0) {
    const scrollableRoom = Math.max(0, Math.floor(viewportWidth - rowHeader - g.columnMinWidth))
    return Math.min(byRatio, scrollableRoom)
  }
  return byRatio
}

/** Compiles a `ColumnViewLayout` lookup structure from `totalColumns` and optional user `state`. */
export function buildColumnViewLayout(totalColumns: number, state?: ColumnLayoutState): ColumnViewLayout {
  const count = Math.max(0, Math.floor(totalColumns))
  const norm = normalizeColumnLayout(count, state)
  const pinnedSet = new Set(norm.pinned)
  const hiddenSet = new Set(norm.hidden)
  const baseOrder = norm.order ?? Array.from({ length: count }, (_, index) => index)
  const pickerOrder: number[] = [...norm.pinned]
  for (const col of baseOrder) if (!pinnedSet.has(col)) pickerOrder.push(col)

  const visibleList: number[] = []
  for (const col of pickerOrder) if (!hiddenSet.has(col)) visibleList.push(col)
  // Defensive invariant: never produce 0 visible columns when totalColumns > 0.
  if (count > 0 && visibleList.length === 0) {
    visibleList.push(pickerOrder[0])
    hiddenSet.delete(pickerOrder[0])
  }

  const displayToDescriptor = Int32Array.from(visibleList)
  const descriptorToDisplay = new Int32Array(count)
  descriptorToDisplay.fill(-1)
  for (let d = 0; d < displayToDescriptor.length; d++) descriptorToDisplay[displayToDescriptor[d]] = d

  let identity = norm.pinned.length === 0 && hiddenSet.size === 0 && displayToDescriptor.length === count
  if (identity) {
    for (let i = 0; i < count; i++) if (displayToDescriptor[i] !== i) { identity = false; break }
  }

  const pinnedCount = norm.pinned.length
  const visibleCount = displayToDescriptor.length
  const hiddenCount = count - visibleCount
  const pinnedDescriptors = Object.freeze([...norm.pinned])
  const frozenVisible = Object.freeze(visibleList)
  const frozenPicker = Object.freeze(pickerOrder)

  return {
    totalColumns: count,
    isDefault: identity,
    pinnedCount,
    visibleCount,
    hiddenCount,
    displayToDescriptor,
    descriptorToDisplay,
    pinnedDescriptors,
    hiddenSet,
    pickerOrder: frozenPicker,
    descriptorOf: (displayIndex: number) => displayIndex >= 0 && displayIndex < visibleCount ? displayToDescriptor[displayIndex] : -1,
    displayOf: (descriptorIndex: number) => descriptorIndex >= 0 && descriptorIndex < count ? descriptorToDisplay[descriptorIndex] : -1,
    isPinned: (descriptorIndex: number) => pinnedSet.has(descriptorIndex),
    isHidden: (descriptorIndex: number) => hiddenSet.has(descriptorIndex),
    visibleDescriptorColumns: () => frozenVisible
  }
}

/**
 * How many leading pinned columns fit within the 60% viewport width cap at the current column widths.
 * Allocation-free: safe to call per frame.
 */
export function effectivePinnedCount(view: ColumnViewLayout, axis: ColumnAxis, viewportWidth: number, rowHeader = 0): number {
  const max = Math.min(view.pinnedCount, axis.count)
  if (max <= 0) return 0
  const cap = pinnedWidthCap(viewportWidth, rowHeader)
  if (!Number.isFinite(cap)) return max
  let sum = 0
  let kept = 0
  for (let i = 0; i < max; i++) {
    const w = axis.width(i)
    if (sum + w > cap) break
    sum += w
    kept++
  }
  return kept
}

/** Checks whether `descriptorIndex` can be pinned without exceeding the 8-column or 60%-width cap. */
export function canPinColumn(
  state: ColumnLayoutState | undefined,
  totalColumns: number,
  descriptorIndex: number,
  widths?: ArrayLike<number>,
  viewportWidth?: number,
  rowHeader = 0
): PinCheck {
  if (!validColumn(descriptorIndex, totalColumns)) return { ok: false, reason: 'invalid', message: 'Column is out of range.' }
  const norm = normalizeColumnLayout(totalColumns, state)
  if (norm.pinned.includes(descriptorIndex)) return { ok: false, reason: 'already-pinned', message: 'Column is already pinned.' }
  if (norm.pinned.length >= MAX_PINNED_COLUMNS) {
    return { ok: false, reason: 'max-count', message: `At most ${MAX_PINNED_COLUMNS} columns can be pinned at once.` }
  }
  if (widths && viewportWidth !== undefined && viewportWidth > 0) {
    const cap = pinnedWidthCap(viewportWidth, rowHeader)
    let used = 0
    for (const col of norm.pinned) used += Number.isFinite(widths[col]) ? widths[col] : g.columnMinWidth
    const candidate = Number.isFinite(widths[descriptorIndex]) ? widths[descriptorIndex] : g.columnMinWidth
    if (used + candidate > cap) {
      return { ok: false, reason: 'max-width', message: 'Pinned columns cannot exceed 60% of the grid width.' }
    }
  }
  return { ok: true }
}

/** Pins a single base descriptor column (automatically unhiding it if hidden), enforcing the 8-column and 60%-width caps. */
export function pinColumn(
  state: ColumnLayoutState | undefined,
  totalColumns: number,
  descriptorIndex: number,
  widths?: ArrayLike<number>,
  viewportWidth?: number,
  rowHeader = 0
): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  const check = canPinColumn(norm, totalColumns, descriptorIndex, widths, viewportWidth, rowHeader)
  if (!check.ok) return { state: norm, changed: false, blockedReason: check.message }
  const pinned = [...norm.pinned, descriptorIndex]
  const hidden = norm.hidden.filter(col => col !== descriptorIndex)
  return { state: normalizeColumnLayout(totalColumns, { ...norm, pinned, hidden }), changed: true }
}

/** Unpins a single base descriptor column. */
export function unpinColumn(state: ColumnLayoutState | undefined, totalColumns: number, descriptorIndex: number): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (!norm.pinned.includes(descriptorIndex)) return { state: norm, changed: false }
  const pinned = norm.pinned.filter(col => col !== descriptorIndex)
  return { state: normalizeColumnLayout(totalColumns, { ...norm, pinned }), changed: true }
}

/** Toggles pin state for a base descriptor column. */
export function togglePinColumn(
  state: ColumnLayoutState | undefined,
  totalColumns: number,
  descriptorIndex: number,
  widths?: ArrayLike<number>,
  viewportWidth?: number,
  rowHeader = 0
): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (norm.pinned.includes(descriptorIndex)) return unpinColumn(norm, totalColumns, descriptorIndex)
  return pinColumn(norm, totalColumns, descriptorIndex, widths, viewportWidth, rowHeader)
}

/**
 * Pins every visible column from the leading edge up to and including `descriptorIndex` in display order,
 * stopping cleanly if the 8-column or 60%-width cap is reached.
 */
export function pinColumnsUpTo(
  state: ColumnLayoutState | undefined,
  totalColumns: number,
  descriptorIndex: number,
  widths?: ArrayLike<number>,
  viewportWidth?: number,
  rowHeader = 0
): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (!validColumn(descriptorIndex, totalColumns)) return { state: norm, changed: false, blockedReason: 'Column is out of range.' }
  const view = buildColumnViewLayout(totalColumns, norm)
  const displayTarget = view.displayOf(descriptorIndex)
  if (displayTarget < 0) {
    // Target column is hidden; pin just this column if caps allow.
    return pinColumn(norm, totalColumns, descriptorIndex, widths, viewportWidth, rowHeader)
  }
  let current = norm
  let changed = false
  let blockedReason: string | undefined
  for (let d = 0; d <= displayTarget; d++) {
    const col = view.descriptorOf(d)
    if (current.pinned.includes(col)) continue
    const next = pinColumn(current, totalColumns, col, widths, viewportWidth, rowHeader)
    if (next.changed) { current = next.state; changed = true }
    else { blockedReason = next.blockedReason; break }
  }
  return { state: current, changed, ...(blockedReason ? { blockedReason } : {}) }
}

/** Unpins all pinned columns while preserving hidden columns and display order. */
export function unpinAllColumns(state: ColumnLayoutState | undefined, totalColumns: number): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (norm.pinned.length === 0) return { state: norm, changed: false }
  return { state: normalizeColumnLayout(totalColumns, { ...norm, pinned: [] }), changed: true }
}

/** Hides a base descriptor column; blocks hiding the last remaining visible column. */
export function hideColumn(state: ColumnLayoutState | undefined, totalColumns: number, descriptorIndex: number): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (!validColumn(descriptorIndex, totalColumns)) return { state: norm, changed: false, blockedReason: 'Column is out of range.' }
  if (norm.hidden.includes(descriptorIndex)) return { state: norm, changed: false }
  const visibleRemaining = totalColumns - norm.hidden.length
  if (visibleRemaining <= 1) {
    return { state: norm, changed: false, blockedReason: 'At least one column must remain visible.' }
  }
  const pinned = norm.pinned.filter(col => col !== descriptorIndex)
  const hidden = [...norm.hidden, descriptorIndex]
  return { state: normalizeColumnLayout(totalColumns, { ...norm, pinned, hidden }), changed: true }
}

/** Shows a previously hidden base descriptor column. */
export function showColumn(state: ColumnLayoutState | undefined, totalColumns: number, descriptorIndex: number): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (!norm.hidden.includes(descriptorIndex)) return { state: norm, changed: false }
  const hidden = norm.hidden.filter(col => col !== descriptorIndex)
  return { state: normalizeColumnLayout(totalColumns, { ...norm, hidden }), changed: true }
}

/** Toggles visibility for a base descriptor column; never hides the last visible column. */
export function toggleColumnVisibility(state: ColumnLayoutState | undefined, totalColumns: number, descriptorIndex: number): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (norm.hidden.includes(descriptorIndex)) return showColumn(norm, totalColumns, descriptorIndex)
  return hideColumn(norm, totalColumns, descriptorIndex)
}

/** Makes all user-hidden columns visible while keeping pinned columns and display order. */
export function showAllColumns(state: ColumnLayoutState | undefined, totalColumns: number): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (norm.hidden.length === 0) return { state: norm, changed: false }
  return { state: normalizeColumnLayout(totalColumns, { ...norm, hidden: [] }), changed: true }
}

/**
 * Reorders a column one step earlier (`direction = -1`) or later (`direction = 1`) within its group:
 * pinned columns reorder among pinned columns at the leading edge, and unpinned columns reorder among unpinned columns.
 */
export function moveColumn(state: ColumnLayoutState | undefined, totalColumns: number, descriptorIndex: number, direction: -1 | 1): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (!validColumn(descriptorIndex, totalColumns)) return { state: norm, changed: false }
  const pinPos = norm.pinned.indexOf(descriptorIndex)
  if (pinPos >= 0) {
    const target = pinPos + direction
    if (target < 0 || target >= norm.pinned.length) return { state: norm, changed: false }
    const pinned = [...norm.pinned]
    const [moved] = pinned.splice(pinPos, 1)
    pinned.splice(target, 0, moved)
    return { state: normalizeColumnLayout(totalColumns, { ...norm, pinned }), changed: true }
  }
  const pinnedSet = new Set(norm.pinned)
  const fullOrder = norm.order ? [...norm.order] : Array.from({ length: totalColumns }, (_, i) => i)
  const unpinned = fullOrder.filter(col => !pinnedSet.has(col))
  const pos = unpinned.indexOf(descriptorIndex)
  const target = pos + direction
  if (pos < 0 || target < 0 || target >= unpinned.length) return { state: norm, changed: false }
  const [moved] = unpinned.splice(pos, 1)
  unpinned.splice(target, 0, moved)
  // Write the reordered unpinned items back into the non-pinned slots of fullOrder so pinned columns retain
  // their original/custom underlying positions when later unpinned.
  let u = 0
  const order = fullOrder.map(col => (pinnedSet.has(col) ? col : unpinned[u++]))
  return { state: normalizeColumnLayout(totalColumns, { ...norm, order }), changed: true }
}

/** Resets custom column order back to natural descriptor order (keeps pinned and hidden state). */
export function resetColumnOrder(state: ColumnLayoutState | undefined, totalColumns: number): ColumnLayoutChange {
  const norm = normalizeColumnLayout(totalColumns, state)
  if (!norm.order) return { state: norm, changed: false }
  return { state: normalizeColumnLayout(totalColumns, { pinned: norm.pinned, hidden: norm.hidden }), changed: true }
}

/** Resets pinned columns, hidden columns, and display order back to default. */
export function resetColumnLayout(): ColumnLayoutState {
  return emptyColumnLayoutState
}

/**
 * ColumnAxis implementation over base descriptor `widths` mapped through `ColumnViewLayout`.
 * Maintains O(1) prefix-sum lookups in display space while persisting every width resize back to
 * the underlying descriptor-indexed `Float64Array` in `GridViewState`.
 */
export class MappedColumnAxis implements ColumnAxis {
  readonly count: number
  private readonly starts: Float64Array
  private maxTotal: number

  constructor(private readonly widths: Float64Array, readonly view: ColumnViewLayout, maxTotal: number) {
    this.count = view.visibleCount
    this.starts = new Float64Array(this.count + 1)
    this.maxTotal = Math.max(0, maxTotal)
    this.recompute(true)
  }

  get total(): number { return this.starts[this.count] }

  width(displayColumn: number): number {
    const desc = this.view.descriptorOf(displayColumn)
    return desc >= 0 ? this.widths[desc] : g.columnMinWidth
  }

  xOf(displayColumn: number): number {
    return this.starts[clamp(displayColumn, 0, this.count)]
  }

  columnAt(x: number): number {
    if (x < 0 || this.count === 0) return -1
    if (x >= this.total) return this.count
    let low = 0, high = this.count - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (this.starts[middle] <= x) low = middle
      else high = middle - 1
    }
    return low
  }

  setWidth(displayColumn: number, width: number): number {
    const desc = this.view.descriptorOf(displayColumn)
    if (desc < 0) return g.columnMinWidth
    const old = this.widths[desc]
    let next = clamp(Math.round(width), g.columnMinWidth, g.columnMaxWidth)
    if (next > old) next = Math.max(old, Math.min(next, old + this.maxTotal - this.total))
    if (next === old) return old
    this.widths[desc] = next
    for (let index = displayColumn + 1; index <= this.count; index++) {
      this.starts[index] = this.starts[index - 1] + this.width(index - 1)
    }
    return next
  }

  /** Sets width by base descriptor column index (e.g. after initial column measurement). */
  setDescriptorWidth(descriptorColumn: number, width: number): number {
    const display = this.view.displayOf(descriptorColumn)
    if (display >= 0) return this.setWidth(display, width)
    if (descriptorColumn < 0 || descriptorColumn >= this.widths.length) return g.columnMinWidth
    const next = clamp(Math.round(Number.isFinite(width) ? width : g.columnMinWidth), g.columnMinWidth, g.columnMaxWidth)
    this.widths[descriptorColumn] = next
    return next
  }

  setMaxTotal(maxTotal: number): void {
    this.maxTotal = Math.max(0, maxTotal)
  }

  /** Width of the leading `pinnedCount` display columns. */
  pinnedWidth(pinnedCount: number): number {
    return this.starts[clamp(pinnedCount, 0, this.count)]
  }

  private recompute(clampWidths: boolean): void {
    let total = 0
    for (let d = 0; d < this.count; d++) {
      const desc = this.view.displayToDescriptor[d]
      const raw = this.widths[desc]
      let w = Number.isFinite(raw) ? Math.round(raw) : g.columnMinWidth
      if (clampWidths) {
        const remaining = this.count - d - 1
        const room = this.maxTotal - total - remaining * g.columnMinWidth
        w = clamp(w, g.columnMinWidth, Math.max(g.columnMinWidth, Math.min(g.columnMaxWidth, room)))
        this.widths[desc] = w
      }
      total += w
      this.starts[d + 1] = total
    }
  }
}

export interface JumpColumnTarget {
  readonly state: ColumnLayoutState
  readonly unhid: boolean
  readonly displayIndex: number
  readonly scrollLeft: number
}

/**
 * Computes the jump target for `descriptorIndex`: automatically unhides the column if it is currently hidden,
 * and returns its resulting display index and horizontal `scrollLeft` offset (accounting for any pinned pane width).
 */
export function jumpToColumn(
  state: ColumnLayoutState | undefined,
  totalColumns: number,
  descriptorIndex: number,
  widths: ArrayLike<number>,
  viewportWidth: number,
  rowHeader = 0
): JumpColumnTarget | undefined {
  if (!validColumn(descriptorIndex, totalColumns)) return undefined
  const norm = normalizeColumnLayout(totalColumns, state)
  const unhid = norm.hidden.includes(descriptorIndex)
  const nextState = unhid ? showColumn(norm, totalColumns, descriptorIndex).state : norm
  const view = buildColumnViewLayout(totalColumns, nextState)
  const displayIndex = view.displayOf(descriptorIndex)
  if (displayIndex < 0) return undefined
  const widthArray = widths instanceof Float64Array ? widths : Float64Array.from({ length: totalColumns }, (_, i) => Number.isFinite(widths[i]) ? widths[i] : g.columnMinWidth)
  const axis = new MappedColumnAxis(Float64Array.from(widthArray), view, g.scrollCap)
  const pinned = effectivePinnedCount(view, axis, viewportWidth, rowHeader)
  if (displayIndex < pinned) {
    return { state: nextState, unhid, displayIndex, scrollLeft: 0 }
  }
  const pinW = axis.pinnedWidth(pinned)
  const maxLeft = Math.max(0, rowHeader + axis.total - viewportWidth)
  const targetLeft = clamp(axis.xOf(displayIndex) - pinW, 0, maxLeft)
  return { state: nextState, unhid, displayIndex, scrollLeft: targetLeft }
}

/** Converts a sorted/unsorted list of descriptor column indices into minimal ascending disjoint `[first, last]` ranges. */
export function descriptorColumnsToRanges(columns: readonly number[]): ColumnRange[] {
  const len = columns.length
  if (len === 0) return []
  let ascending = true
  for (let i = 1; i < len; i++) {
    if (columns[i] <= columns[i - 1]) { ascending = false; break }
  }
  const sorted = ascending ? columns : [...new Set(columns)].sort((a, b) => a - b)
  const ranges: ColumnRange[] = []
  let first = sorted[0], last = sorted[0]
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === last + 1) last = sorted[i]
    else { ranges.push([first, last]); first = last = sorted[i] }
  }
  ranges.push([first, last])
  return ranges
}

/**
 * Caches expanded descriptor blocks per immutable `(ColumnViewLayout, SelectionBlock)` for `'cells'` / `'columns'`
 * blocks so dragging the last block of a multi-block selection reuses already-expanded prefix blocks in O(1).
 */
const expandedBlockCache = new WeakMap<ColumnViewLayout, WeakMap<SelectionBlock, readonly SelectionBlock[]>>()

function expandDrawnBlock(block: SelectionBlock, view: ColumnViewLayout): readonly SelectionBlock[] {
  let byBlock = expandedBlockCache.get(view)
  if (!byBlock) {
    byBlock = new WeakMap()
    expandedBlockCache.set(view, byBlock)
  }
  const cached = byBlock.get(block)
  if (cached) return cached
  const maxCol = view.visibleCount - 1
  const left = Math.min(clamp(block.anchor.column, 0, maxCol), clamp(block.focus.column, 0, maxCol))
  const right = Math.max(clamp(block.anchor.column, 0, maxCol), clamp(block.focus.column, 0, maxCol))
  const descCols: number[] = []
  for (let d = left; d <= right; d++) {
    const desc = view.descriptorOf(d)
    if (desc >= 0) descCols.push(desc)
  }
  const ranges = descriptorColumnsToRanges(descCols)
  const out: SelectionBlock[] = new Array(ranges.length)
  for (let i = 0; i < ranges.length; i++) {
    const [first, last] = ranges[i]
    out[i] = {
      kind: block.kind,
      anchor: { row: block.anchor.row, column: first },
      focus: { row: block.focus.row, column: last }
    }
  }
  byBlock.set(block, out)
  return out
}

/**
 * Translates a display-space selection into descriptor-space `GridSelection` so external consumers
 * (CellPreviewPanel, ColumnProfilePanel, Selection Filters, Highlights, Sort/Fit commands) read accurate descriptor
 * columns and never include user-hidden columns. Fast-paths unmodified layouts with zero allocations.
 *
 * Does not cap expanded blocks at `g.selectionBlocks`: `g.selectionBlocks` bounds user-drawn blocks, while a single
 * drawn rectangle spanning non-adjacent visible columns expands into multiple contiguous descriptor column runs.
 * Wire-bounded consumers (Copy, Selection Stats) enforce their part/range limits explicitly on `CopyPart[]`.
 */
export function mapSelectionToDescriptor(drawn: GridSelection, view: ColumnViewLayout): GridSelection {
  if (view.isDefault || view.visibleCount <= 0) return drawn
  const activeCol = view.descriptorOf(clamp(drawn.active.column, 0, view.visibleCount - 1))
  const active = { row: drawn.active.row, column: activeCol >= 0 ? activeCol : 0 }
  const blocks: SelectionBlock[] = []
  for (const block of drawn.blocks) {
    // Keep whole-row/whole-grid selections intact in descriptor space so wide grids with >64 non-adjacent visible runs
    // (and cut diff rows) are never degraded; descriptor-space consumers filter user-hidden columns directly.
    if (block.kind === 'rows' || block.kind === 'all') {
      blocks.push({ kind: block.kind, anchor: { row: block.anchor.row, column: active.column }, focus: { row: block.focus.row, column: active.column } })
      continue
    }
    const expanded = expandDrawnBlock(block, view)
    for (let i = 0; i < expanded.length; i++) blocks.push(expanded[i])
  }
  if (blocks.length === 0) blocks.push({ kind: 'cells', anchor: active, focus: active })
  return { entry: drawn.entry, blocks, active }
}

/**
 * Merges touching/overlapping `[first, last]` display intervals within one consecutive same-row-span run while
 * keeping non-adjacent distinct blocks separate and preserving their original relative order.
 */
function coalesceDisplayIntervals(intervals: readonly { readonly first: number; readonly last: number; readonly order: number }[]): { readonly first: number; readonly last: number }[] {
  if (intervals.length <= 1) return intervals.length === 1 ? [{ first: intervals[0].first, last: intervals[0].last }] : []
  let monotonic = true
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i].first < intervals[i - 1].first) { monotonic = false; break }
  }
  const byStart = monotonic ? intervals : [...intervals].sort((a, b) => a.first - b.first || a.order - b.order)
  const merged: { first: number; last: number; order: number }[] = []
  for (const item of byStart) {
    const tail = merged.at(-1)
    if (tail && item.first <= tail.last + 1) {
      if (item.last > tail.last) tail.last = item.last
      if (item.order > tail.order) tail.order = item.order
    } else {
      merged.push({ first: item.first, last: item.last, order: item.order })
    }
  }
  if (!monotonic && merged.length > 1) merged.sort((a, b) => a.order - b.order)
  return merged
}

/**
 * Translates a descriptor-space `GridSelection` (e.g. from `selectAll()`, `setSelection()`, or returning from Transpose)
 * into display space without collapsing multi-cell, row, column, or all-grid selections into a single cell.
 * Coalesces consecutive descriptor fragments sharing the same kind and row span only where their mapped display columns
 * are contiguous, preserving distinct non-adjacent blocks and selection order.
 */
export function mapSelectionToDisplay(
  source: GridSelection,
  view: ColumnViewLayout,
  options?: { readonly allowEmpty?: boolean }
): GridSelection {
  if (view.isDefault || view.visibleCount <= 0) return source
  const maxCol = view.visibleCount - 1
  const mapCol = (descCol: number): number => {
    const mapped = view.displayOf(descCol)
    return mapped >= 0 ? mapped : clamp(descCol, 0, maxCol)
  }
  const active = { row: source.active.row, column: mapCol(source.active.column) }
  const blocks: SelectionBlock[] = []
  let i = 0
  while (i < source.blocks.length) {
    const block = source.blocks[i]
    if (block.kind === 'all' || block.kind === 'rows') {
      blocks.push({ kind: block.kind, anchor: { row: block.anchor.row, column: active.column }, focus: { row: block.focus.row, column: active.column } })
      i++
      continue
    }
    const intervals: { readonly first: number; readonly last: number; readonly order: number }[] = []
    let order = 0
    let j = i
    while (
      j < source.blocks.length
      && source.blocks[j].kind === block.kind
      && source.blocks[j].anchor.row === block.anchor.row
      && source.blocks[j].focus.row === block.focus.row
    ) {
      const fragment = source.blocks[j]
      const left = Math.min(fragment.anchor.column, fragment.focus.column)
      const right = Math.max(fragment.anchor.column, fragment.focus.column)
      const displayCols: number[] = []
      for (let c = left; c <= right; c++) {
        const d = view.displayOf(c)
        if (d >= 0) displayCols.push(d)
      }
      for (const [first, last] of descriptorColumnsToRanges(displayCols)) {
        intervals.push({ first, last, order: order++ })
      }
      j++
    }
    i = j
    if (intervals.length === 0) continue
    for (const { first, last } of coalesceDisplayIntervals(intervals)) {
      blocks.push({
        kind: block.kind,
        anchor: { row: block.anchor.row, column: first },
        focus: { row: block.focus.row, column: last }
      })
    }
  }
  if (blocks.length === 0 && !options?.allowEmpty) blocks.push({ kind: 'cells', anchor: active, focus: active })
  return { entry: source.entry, blocks, active }
}

/**
 * Remaps a grid's display-space selection when its `ColumnViewLayout` changes (pin/unpin/hide/show/reorder),
 * keeping the active cell on the same descriptor column whenever it remains visible.
 */
export function remapDrawnSelectionForLayout(
  prevDrawn: GridSelection | undefined,
  prevView: ColumnViewLayout,
  nextView: ColumnViewLayout
): GridSelection | undefined {
  if (!prevDrawn || nextView.visibleCount <= 0) return undefined
  const prevDisplayCol = clamp(prevDrawn.active.column, 0, Math.max(0, prevView.visibleCount - 1))
  const prevDesc = prevView.descriptorOf(prevDisplayCol)
  const nextDisplayFromDesc = prevDesc >= 0 ? nextView.displayOf(prevDesc) : -1
  const nextCol = nextDisplayFromDesc >= 0 ? nextDisplayFromDesc : clamp(prevDisplayCol, 0, nextView.visibleCount - 1)
  const active = { row: prevDrawn.active.row, column: nextCol }
  if (prevDrawn.blocks.length === 1) {
    const only = prevDrawn.blocks[0]
    if (only.kind === 'all') return { entry: prevDrawn.entry, blocks: [{ kind: 'all', anchor: active, focus: active }], active }
    if (only.kind === 'rows') {
      return {
        entry: prevDrawn.entry,
        blocks: [{ kind: 'rows', anchor: { row: only.anchor.row, column: nextCol }, focus: { row: only.focus.row, column: nextCol } }],
        active
      }
    }
    if (only.kind === 'columns' && only.anchor.column === only.focus.column) {
      return { entry: prevDrawn.entry, blocks: [{ kind: 'columns', anchor: active, focus: active }], active }
    }
  }
  return { entry: prevDrawn.entry, blocks: [{ kind: 'cells', anchor: active, focus: active }], active }
}

/**
 * Builds backend-compatible `CopyPart[]` from a display-space selection and `ColumnViewLayout`.
 * Fast-paths default/unmodified layouts directly to `copyPlan` with zero overhead; for modified layouts,
 * excludes all user-hidden columns and reports `tooManyRanges` if a selection spans > 64 disjoint descriptor runs.
 */
export function copyPlanForLayout(drawn: GridSelection, view: ColumnViewLayout): { readonly parts: CopyPart[]; readonly tooManyRanges: boolean } {
  if (view.isDefault) {
    const parts = copyPlan(drawn, view.totalColumns)
    if (parts.length > g.selectionBlocks || parts.some(p => p.rows.length > g.selectionBlocks || p.columns.length > g.selectionBlocks)) {
      return { parts: [], tooManyRanges: true }
    }
    return { parts, tooManyRanges: false }
  }
  if (view.visibleCount <= 0) return { parts: [], tooManyRanges: false }
  const displayParts = copyPlan(drawn, view.visibleCount)
  if (displayParts.length > g.selectionBlocks) return { parts: [], tooManyRanges: true }
  const parts: CopyPart[] = []
  for (const part of displayParts) {
    if (part.rows.length > g.selectionBlocks) return { parts: [], tooManyRanges: true }
    const descCols: number[] = []
    for (const [first, last] of part.columns) {
      for (let d = first; d <= last; d++) {
        const desc = view.descriptorOf(d)
        if (desc >= 0) descCols.push(desc)
      }
    }
    const ranges = descriptorColumnsToRanges(descCols)
    if (ranges.length === 0) continue
    if (ranges.length > g.selectionBlocks) return { parts: [], tooManyRanges: true }
    parts.push({ rows: part.rows, columns: ranges })
  }
  return { parts, tooManyRanges: false }
}

/**
 * Returns the deduplicated base descriptor column indices selected by `drawn` in their exact display order.
 * Useful for display-ordered copy/export formatting and testing.
 */
export function selectedDescriptorColumns(drawn: GridSelection, view: ColumnViewLayout): readonly number[] {
  if (view.visibleCount <= 0) return []
  const displayParts = copyPlan(drawn, view.visibleCount)
  const seen = new Set<number>()
  const ordered: number[] = []
  for (const part of displayParts) {
    for (const [first, last] of part.columns) {
      for (let d = first; d <= last; d++) {
        const desc = view.descriptorOf(d)
        if (desc >= 0 && !seen.has(desc)) { seen.add(desc); ordered.push(desc) }
      }
    }
  }
  return ordered
}

/** Excludes user-hidden descriptor columns from a descriptor-space selected column set. Fast-paths when nothing is hidden. */
export function filterHiddenColumns(selected: ReadonlySet<number>, hidden: readonly number[]): ReadonlySet<number> {
  if (selected.size === 0 || hidden.length === 0) return selected
  const hiddenSet = new Set(hidden)
  let removed = false
  for (const col of hiddenSet) if (selected.has(col)) { removed = true; break }
  if (!removed) return selected
  const next = new Set<number>()
  for (const col of selected) if (!hiddenSet.has(col)) next.add(col)
  return next
}
