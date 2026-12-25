// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { ResultColumn, ResultDescriptor } from '../src/shared/contracts'
import {
  buildColumnViewLayout, canPinColumn, copyPlanForLayout, effectivePinnedCount, emptyColumnLayoutState,
  filterHiddenColumns, hideColumn, isDefaultColumnLayout, jumpToColumn, MappedColumnAxis, mapSelectionToDescriptor, mapSelectionToDisplay, MAX_PINNED_COLUMNS, MAX_PINNED_WIDTH_RATIO,
  moveColumn, pinColumn, pinColumnsUpTo, resetColumnLayout, resetColumnOrder, selectedDescriptorColumns,
  showAllColumns, toggleColumnVisibility, unpinAllColumns, unpinColumn, type ColumnLayoutState
} from '../src/renderer/src/grid/column-layout'
import { landingFor, rowUnits, stepWithin } from '../src/renderer/src/grid/diff-navigation'
import { isHiddenColumn, visibleColumnCount } from '../src/renderer/src/grid/hidden-columns'
import ColumnPickerPopover, { columnPickerSummary, filterPickerColumns } from '../src/renderer/src/grid/ColumnPickerPopover'
import { GridView } from '../src/renderer/src/grid/GridView'
import { ColumnLayout } from '../src/renderer/src/grid/layout'
import { ensureVisible } from '../src/renderer/src/grid/scroll'
import { describeSelection, hasOverlappingCopyBlocks, hasTransposedOverlappingCopyBlocks, resolveBlocks, selectedColumns, transposedCopyPlan, type GridSelection } from '../src/renderer/src/grid/selection'
import { remapSelection } from '../src/renderer/src/grid/swap'
import { buildSelectionPlan } from '../src/renderer/src/results/selection-stats-math'
import type { ResultHandle, RowWindow, WindowOptions, WindowShape } from '../src/renderer/src/results/ResultClient'
import { carriedState, hiddenMatchText, setKey, type GridViewState } from '../src/renderer/src/results/ResultsService'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { dismissOutput } from '../src/renderer/src/contributions/output-focus'
import { commandDescriptor } from '../src/shared/commands/catalog'
import { windows } from '../src/renderer/src/core/windows'
import ResultsToolbar from '../src/renderer/src/results/ResultsToolbar'
import { descriptor as resultDescriptor, summaryOf } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'
import { cpuNow } from './fixtures/cpu-clock'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanup = new Set<() => void>()
afterEach(() => {
  for (const fn of [...cleanup].reverse()) fn()
  cleanup.clear()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const makeColumn = (name: string, dataType = 'nvarchar', role?: ResultColumn['role']): ResultColumn =>
  ({ name, dataType, wire: 'text', nullable: true, ...(role ? { role } : {}) })

function makeSource(rows: number, columns: readonly ResultColumn[]) {
  const cache = new Map<string, RowWindow>()
  const keyOf = (first: number, count: number, s: WindowShape) => `${first}:${count}:${s.colStart}:${s.colEnd}`
  const snapshot = { rowsRead: rows, rowsStored: rows, rowsAvailable: rows, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }
  const handle = {
    key: { generation: 1, resultId: 1 },
    columns: [...columns],
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    getWindow: async (first: number, count: number, s: WindowOptions = {}) => {
      await Promise.resolve()
      const colStart = s.colStart ?? 0, colEnd = Math.min(columns.length, s.colEnd ?? columns.length), width = colEnd - colStart
      const held = Math.max(0, Math.min(count, rows - first))
      const win: RowWindow = {
        first, count: held, colStart, colEnd,
        text: Array.from({ length: held * width }, (_, idx) => `${first + Math.floor(idx / width)}:${colStart + idx % width}`),
        flags: new Uint8Array(held * width)
      }
      cache.set(keyOf(first, count, { colStart, colEnd }), win)
      return win
    },
    peekWindow: (first: number, count: number, s: WindowShape = {}) =>
      cache.get(keyOf(first, count, { colStart: s.colStart ?? 0, colEnd: Math.min(columns.length, s.colEnd ?? columns.length) })),
    prefetch: vi.fn(),
    measure: vi.fn(async (_first: number, _count: number, colStart: number, colEnd: number) =>
      ({ rows: 1, widths: Uint16Array.from({ length: colEnd - colStart }, () => 8) })),
    rowBytes: vi.fn(async (first: number) => ({ first, bytes: [], rowsAvailable: rows, estimated: [] }))
  }
  return handle as unknown as ResultHandle
}

function mountGrid(o: {
  rows: number; columns: readonly ResultColumn[]; widths?: readonly number[]; state?: GridViewState;
  clientWidth?: number; clientHeight?: number; transposed?: boolean; onHiddenMatch?: (column: number) => void
}) {
  const handle = makeSource(o.rows, o.columns)
  const root = document.createElement('div'), scroller = document.createElement('div')
  for (const [k, v] of Object.entries({ 'data-output-view': 'grid', 'data-tab-id': 'q1', 'data-result-entry': 'e1', 'data-result-generation': '1', 'data-result-id': '1' })) root.setAttribute(k, v)
  root.append(scroller)
  document.body.append(root)
  const cw = o.clientWidth ?? 800, ch = o.clientHeight ?? 260
  Object.defineProperties(scroller, {
    clientWidth: { value: cw, configurable: true },
    offsetWidth: { value: cw, configurable: true },
    clientHeight: { value: ch, configurable: true }
  })
  const state: GridViewState = o.state ?? {
    topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true,
    ...(o.widths ? { widths: Float64Array.from(o.widths) } : {})
  }
  const desc = {
    generation: 1, resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'rows',
    columns: [...o.columns], rowsRead: o.rows, rowsStored: o.rows, rowsAvailable: o.rows,
    bytesStored: 0, truncatedCells: 0, state: 'complete', incomplete: false
  } as unknown as ResultDescriptor
  const onSelection = vi.fn(), onCopy = vi.fn()
  const view = new GridView({
    root, scroller, handle, descriptor: desc, state, entry: 'e1',
    resultNumber: 1, resultCount: 1, platform: 'win32',
    ...(o.transposed ? { transposed: true } : {}),
    ...(o.onHiddenMatch ? { onHiddenMatch: o.onHiddenMatch } : {}),
    onSelection, onFirstCell: () => {}, onCopy, onEscape: () => false,
    onStatus: () => {}, onError: error => { throw error }, onOpenValue: () => {}, onSort: () => {}, onFilter: () => {}
  })
  cleanup.add(() => view.dispose())
  const frame = async () => {
    await new Promise(done => setImmediate(done))
    view.invalidate()
    await new Promise(done => requestAnimationFrame(() => done(undefined)))
    await new Promise(done => setImmediate(done))
  }
  const key = (name: string, init: KeyboardEventInit = {}) => view.key(new KeyboardEvent('keydown', { key: name, ...init }))
  const shown = <T extends Element = HTMLElement>(selector: string) =>
    [...root.querySelectorAll<T>(selector)].filter(el => (el as unknown as HTMLElement).style.display !== 'none')
  return { root, scroller, state, view, handle, desc, frame, key, shown, onSelection, onCopy }
}

describe('column-layout pure state and mapping', () => {
  it('enforces the 8-column pin cap and reports a clear block reason on the 9th pin', () => {
    let state: ColumnLayoutState = emptyColumnLayoutState
    const widths = Array.from({ length: 12 }, () => 80)
    for (let i = 0; i < MAX_PINNED_COLUMNS; i++) {
      const res = pinColumn(state, 12, i, widths, 2000, 40)
      expect(res.changed).toBe(true)
      expect(res.blockedReason).toBeUndefined()
      state = res.state
    }
    expect(state.pinned).toHaveLength(MAX_PINNED_COLUMNS)

    const ninthCheck = canPinColumn(state, 12, 8, widths, 2000, 40)
    expect(ninthCheck.ok).toBe(false)
    if (!ninthCheck.ok) expect(ninthCheck.reason).toBe('max-count')

    const ninth = pinColumn(state, 12, 8, widths, 2000, 40)
    expect(ninth.changed).toBe(false)
    expect(ninth.blockedReason).toMatch(/8/)
    expect(ninth.state.pinned).toHaveLength(MAX_PINNED_COLUMNS)

    // Unpinning one column frees a slot cleanly.
    const unpinned = unpinColumn(state, 12, 0)
    expect(unpinned.changed).toBe(true)
    expect(unpinned.state.pinned).toHaveLength(MAX_PINNED_COLUMNS - 1)
  })

  it('enforces the 60% viewport width pin cap and clamps effectivePinnedCount on narrow viewports', () => {
    // Viewport 640px, rowHeader 40px => data viewport 600px, 60% cap = 360px.
    const widths = [150, 150, 150, 150]
    let state: ColumnLayoutState = emptyColumnLayoutState
    const p0 = pinColumn(state, 4, 0, widths, 640, 40)
    expect(p0.changed).toBe(true)
    state = p0.state
    const p1 = pinColumn(state, 4, 1, widths, 640, 40)
    expect(p1.changed).toBe(true) // 300px <= 360px
    state = p1.state

    // 3rd column brings total pinned width to 450px > 360px => blocked by width cap!
    const p2Check = canPinColumn(state, 4, 2, widths, 640, 40)
    expect(p2Check.ok).toBe(false)
    if (!p2Check.ok) expect(p2Check.reason).toBe('max-width')

    const p2 = pinColumn(state, 4, 2, widths, 640, 40)
    expect(p2.changed).toBe(false)
    expect(p2.blockedReason).toMatch(/60%/)

    // If the viewport later shrinks to 340px (60% = 204px), effectivePinnedCount clamps from 2 (300px) down to 1 (150px).
    const view = buildColumnViewLayout(4, state)
    const axis = new MappedColumnAxis(Float64Array.from(widths), view, 100_000)
    expect(MAX_PINNED_WIDTH_RATIO).toBe(0.6)
    expect(effectivePinnedCount(view, axis, 340, 40)).toBe(1)
    expect(effectivePinnedCount(view, axis, 640, 40)).toBe(2)
  })

  it('never hides the last remaining visible column, auto-unpins hidden columns, and auto-unhides pinned columns', () => {
    let state = pinColumn(emptyColumnLayoutState, 3, 1).state
    expect(state.pinned).toEqual([1])

    // Hiding a pinned column auto-unpins it.
    const hid1 = hideColumn(state, 3, 1)
    expect(hid1.changed).toBe(true)
    expect(hid1.state.pinned).toEqual([])
    expect(hid1.state.hidden).toEqual([1])
    state = hid1.state

    // Hide column 0 => only column 2 remains visible.
    state = hideColumn(state, 3, 0).state
    const view = buildColumnViewLayout(3, state)
    expect(view.visibleCount).toBe(1)
    expect(view.visibleDescriptorColumns()).toEqual([2])

    // Hiding the last visible column (2) is refused.
    const refused = hideColumn(state, 3, 2)
    expect(refused.changed).toBe(false)
    expect(refused.blockedReason).toMatch(/At least one column/)

    // Pinning hidden column 1 auto-unhides it and moves it to the leading edge.
    const pinned1 = pinColumn(state, 3, 1)
    expect(pinned1.changed).toBe(true)
    expect(pinned1.state.pinned).toEqual([1])
    expect(pinned1.state.hidden).toEqual([0])
    expect(buildColumnViewLayout(3, pinned1.state).visibleDescriptorColumns()).toEqual([1, 2])
  })

  it('supports pinColumnsUpTo, unpinAll, showAll, reorder within groups, resetOrder, and jumpToColumn', () => {
    // Reorder column 3 to the front of unpinned columns, hide column 2, then pin up to column 1.
    let state: ColumnLayoutState = emptyColumnLayoutState
    state = moveColumn(state, 5, 3, -1).state // [0,1,3,2,4]
    state = moveColumn(state, 5, 3, -1).state // [0,3,1,2,4]
    state = hideColumn(state, 5, 2).state
    expect(buildColumnViewLayout(5, state).visibleDescriptorColumns()).toEqual([0, 3, 1, 4])

    // Pin up to column 1 pins visible display columns [0, 3, 1].
    const upTo = pinColumnsUpTo(state, 5, 1, [80, 80, 80, 80, 80], 1000, 40)
    expect(upTo.changed).toBe(true)
    expect(upTo.state.pinned).toEqual([0, 3, 1])
    state = upTo.state

    // Reorder within pinned group swaps pinned order without crossing into unpinned group.
    const movedPinned = moveColumn(state, 5, 1, -1)
    expect(movedPinned.changed).toBe(true)
    expect(movedPinned.state.pinned).toEqual([0, 1, 3])
    expect(moveColumn(movedPinned.state, 5, 3, 1).changed).toBe(false) // already last pinned

    // Jump to hidden column 2 auto-unhides it and computes pinned-width-adjusted scrollLeft.
    const widths = [100, 100, 100, 100, 100]
    const jumped = jumpToColumn(movedPinned.state, 5, 2, widths, 500, 40)
    expect(jumped).toBeDefined()
    expect(jumped!.unhid).toBe(true)
    expect(jumped!.state.hidden).toEqual([])
    expect(jumped!.displayIndex).toBe(3) // pinned [0, 1, 3] then unpinned [2, 4]
    // Column 2 starts right after the 3 pinned columns (width 300), so scrollLeft = 0 brings it flush with the pinned divider.
    expect(jumped!.scrollLeft).toBe(0)

    // Jump to column 4 (displayIndex 4, x = 400): total 500 + rowHeader 40 - viewport 500 = maxScroll 40;
    // in a 400px viewport (60% cap = 240px -> 2 effective pinned cols = 200px, maxScroll = 140px), scrolls cleanly to 140px.
    const jumped4 = jumpToColumn(jumped!.state, 5, 4, widths, 500, 40)
    expect(jumped4!.scrollLeft).toBe(40)
    const jumped4Narrow = jumpToColumn(jumped!.state, 5, 4, widths, 400, 40)
    expect(jumped4Narrow!.scrollLeft).toBe(140)

    // Reset order, unpin all, show all -> back to default layout.
    state = resetColumnOrder(unpinAllColumns(showAllColumns(jumped!.state, 5).state, 5).state, 5).state
    expect(isDefaultColumnLayout(state, 5)).toBe(true)
    expect(resetColumnLayout()).toEqual(emptyColumnLayoutState)
  })

  it('produces zero-overhead default copy plan and exact visible descriptor ranges when columns are hidden or reordered', () => {
    const selAll: GridSelection = { entry: 'e1', active: { row: 0, column: 0 }, blocks: [{ kind: 'all', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }] }
    const defaultView = buildColumnViewLayout(4, emptyColumnLayoutState)
    expect(defaultView.isDefault).toBe(true)
    expect(defaultView.visibleDescriptorColumns()).toEqual([0, 1, 2, 3])
    const defaultPlan = copyPlanForLayout(selAll, defaultView)
    expect(defaultPlan.tooManyRanges).toBe(false)
    expect(defaultPlan.parts).toEqual([{ rows: [[0, Number.MAX_SAFE_INTEGER]], columns: [[0, 3]] }])

    // Hide column 1: visible columns are [0, 2, 3] => descriptor column ranges [[0,0], [2,3]].
    const hid = hideColumn(emptyColumnLayoutState, 4, 1).state
    const hidView = buildColumnViewLayout(4, hid)
    const hiddenPlan = copyPlanForLayout(selAll, hidView)
    expect(hidView.isDefault).toBe(false)
    expect(hidView.visibleDescriptorColumns()).toEqual([0, 2, 3])
    expect(hiddenPlan.parts).toEqual([{ rows: [[0, Number.MAX_SAFE_INTEGER]], columns: [[0, 0], [2, 3]] }])
    expect(selectedDescriptorColumns(selAll, hidView)).toEqual([0, 2, 3])

    // Pin column 3 (visible order [3, 0, 2] with column 1 hidden), select display columns 0..1 => descriptors [3, 0].
    const pinned3 = pinColumn(hid, 4, 3).state
    const pinned3View = buildColumnViewLayout(4, pinned3)
    const selFirstTwo: GridSelection = {
      entry: 'e1', active: { row: 0, column: 0 },
      blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 2, column: 1 } }]
    }
    const plan = copyPlanForLayout(selFirstTwo, pinned3View)
    expect(plan.parts).toEqual([{ rows: [[0, 2]], columns: [[0, 0], [3, 3]] }])
    expect(selectedDescriptorColumns(selFirstTwo, pinned3View)).toEqual([3, 0])
  })

  it('keeps hidden-columns.ts protocol suffix roles strictly separate from user hidden columns', () => {
    const cols: ResultColumn[] = [
      makeColumn('Id', 'int'),
      makeColumn('Name', 'nvarchar'),
      makeColumn('Amount', 'decimal'),
      makeColumn('Amount__old', 'decimal', 'old'),
      makeColumn('__mark', 'int', 'mark')
    ]
    const desc = { columns: cols }
    expect(isHiddenColumn(cols[3])).toBe(true)
    expect(isHiddenColumn(cols[4])).toBe(true)
    expect(visibleColumnCount(desc)).toBe(3)

    // User hides Name (index 1) and pins Amount (index 2): protocol indices 3 and 4 are never touched.
    const state = pinColumn(hideColumn(emptyColumnLayoutState, visibleColumnCount(desc), 1).state, visibleColumnCount(desc), 2).state
    const view = buildColumnViewLayout(visibleColumnCount(desc), state)
    expect(view.visibleDescriptorColumns()).toEqual([2, 0])
    expect(view.pinnedDescriptors).toEqual([2])
  })
})

describe('ensureVisible with pinned columns', () => {
  it('never hides a scrollable column underneath the pinned pane and keeps scrollLeft untouched for pinned columns', () => {
    const layout = new ColumnLayout(Float64Array.from([100, 100, 100, 100, 100, 100, 100, 100, 100, 100]), 100_000)
    // 2 pinned columns => pinnedWidth = 200. Viewport = 540, rowHeader = 40 => scrollable window = 300px, maxScroll = 500.
    // Navigating to a pinned column (0 or 1) leaves scrollLeft = 250 unchanged.
    expect(ensureVisible({ virtualTop: 0, scrollLeft: 250, viewportWidth: 540, viewportHeight: 200, rowHeader: 40, layout, rows: 20, pinnedCount: 2, pinnedWidth: 200 }, 0, 0).scrollLeft).toBe(250)
    expect(ensureVisible({ virtualTop: 0, scrollLeft: 250, viewportWidth: 540, viewportHeight: 200, rowHeader: 40, layout, rows: 20, pinnedCount: 2, pinnedWidth: 200 }, 0, 1).scrollLeft).toBe(250)

    // Navigating left from scrollLeft=250 into column 2 (x=200..300) would be hidden under the pinned pane
    // (visible scrollable range starts at pinnedWidth + scrollLeft = 450). Must pull scrollLeft back to 0!
    expect(ensureVisible({ virtualTop: 0, scrollLeft: 250, viewportWidth: 540, viewportHeight: 200, rowHeader: 40, layout, rows: 20, pinnedCount: 2, pinnedWidth: 200 }, 0, 2).scrollLeft).toBe(0)

    // Navigating right from scrollLeft=0 into column 5 (x=500..600): right edge 600 > 500 => scrollLeft = 100.
    expect(ensureVisible({ virtualTop: 0, scrollLeft: 0, viewportWidth: 540, viewportHeight: 200, rowHeader: 40, layout, rows: 20, pinnedCount: 2, pinnedWidth: 200 }, 0, 5).scrollLeft).toBe(100)
  })
})

describe('GridView DOM-pooled column pinning and navigation', () => {
  it('mounts zero pinned DOM nodes when 0 columns are pinned and tears them down cleanly on unpin', async () => {
    const cols = Array.from({ length: 8 }, (_, i) => makeColumn(`col_${i}`))
    const g = mountGrid({ rows: 20, columns: cols, widths: cols.map(() => 100) })
    await g.frame()

    // Zero overhead at default: no pinned header container, no in-row pinned containers, no has-pin class.
    expect(g.root.querySelector('.rg-head-pin')).toBeNull()
    expect(g.root.querySelector('.rg-pin-row')).toBeNull()
    expect(g.root.classList.contains('has-pin')).toBe(false)

    // Pin 2 columns (col_3, col_0): pinned pools mount with .rg-head-pin beside .rg-corner and .rg-pin-row inside each role="row".
    g.view.setColumnLayout({ pinned: [3, 0], hidden: [] })
    await g.frame()

    const headPin = g.root.querySelector('.rg-head-pin')
    expect(headPin).not.toBeNull()
    expect(headPin?.previousElementSibling?.classList.contains('rg-corner')).toBe(true)
    expect(g.root.classList.contains('has-pin')).toBe(true)

    const pinnedHeaders = g.shown('.rg-head-pin .rg-ch')
    expect(pinnedHeaders).toHaveLength(2)
    expect(pinnedHeaders[0].querySelector('.rg-cn')?.textContent).toBe('col_3')
    expect(pinnedHeaders[1].querySelector('.rg-cn')?.textContent).toBe('col_0')
    expect(pinnedHeaders[1].classList.contains('is-pin-edge')).toBe(true)

    // C3 ARIA tree: every role="gridcell" (including pinned cells) lives inside a role="row" with aria-rowindex.
    const allCells = g.shown<HTMLElement>('[role="gridcell"]')
    expect(allCells.length).toBeGreaterThan(0)
    for (const cell of allCells) {
      const rowEl = cell.closest('[role="row"]')
      expect(rowEl).not.toBeNull()
      expect(rowEl?.getAttribute('aria-rowindex')).toMatch(/^\d+$/)
    }
    const row0 = g.root.querySelector<HTMLElement>('[role="row"][aria-rowindex="2"]')!
    expect(row0).not.toBeNull()
    const pinnedRow0Cells = [...row0.querySelectorAll<HTMLElement>('.rg-pin-row [role="gridcell"]')].filter(c => c.style.display !== 'none')
    expect(pinnedRow0Cells.map(c => c.textContent)).toEqual(['0:3', '0:0'])

    // Unpin all => pinned DOM pools torn down completely.
    g.view.setColumnLayout(emptyColumnLayoutState)
    await g.frame()
    expect(g.root.querySelector('.rg-head-pin')).toBeNull()
    expect(g.root.querySelector('.rg-pin-row')).toBeNull()
    expect(g.root.classList.contains('has-pin')).toBe(false)
  })

  it('preserves protocol hidden-columns.ts suffix roles in GridView while pinning and hiding user data columns', async () => {
    const cols: ResultColumn[] = [
      makeColumn('Id', 'int'),
      makeColumn('Name', 'nvarchar'),
      makeColumn('Value', 'decimal'),
      makeColumn('Value__old', 'decimal', 'old'),
      makeColumn('__mark', 'int', 'mark')
    ]
    const g = mountGrid({ rows: 5, columns: cols, widths: [90, 120, 100] })
    // Pin Value (col 2) and hide Name (col 1): only Value and Id are drawn; protocol suffix columns 3 & 4 remain hidden.
    g.view.setColumnLayout({ pinned: [2], hidden: [1] })
    await g.frame()

    const pinnedHeaders = g.shown('.rg-head-pin .rg-ch')
    expect(pinnedHeaders.map(h => h.querySelector('.rg-cn')?.textContent)).toEqual(['Value'])
    const scrollHeaders = g.shown('.rg-head > .rg-ch')
    expect(scrollHeaders.map(h => h.querySelector('.rg-cn')?.textContent)).toEqual(['Id'])
  })

  it('navigates seamlessly across the pinned/scrollable boundary and keeps scrollLeft adjusted for pinned width', async () => {
    const cols = Array.from({ length: 10 }, (_, i) => makeColumn(`c${i}`))
    // 10 columns × 120px = 1200px total in a 600px viewport.
    const g = mountGrid({ rows: 15, columns: cols, widths: cols.map(() => 120), clientWidth: 600 })
    g.view.setColumnLayout({ pinned: [0, 1], hidden: [] })
    await g.frame()

    // Start at cell (0, 0) (pinned), ArrowRight -> (0, 1) (pinned), ArrowRight -> (0, 2) (first scrollable).
    g.view.jumpToColumn(0)
    expect(g.state.selection?.active).toEqual({ row: 0, column: 0 })
    expect(g.key('ArrowRight')).toBe(true)
    expect(g.state.selection?.active).toEqual({ row: 0, column: 1 })
    expect(g.key('ArrowRight')).toBe(true)
    expect(g.state.selection?.active).toEqual({ row: 0, column: 2 })

    // Jump to last column (End), then verify next frame scrolls horizontally to reveal it.
    expect(g.key('End')).toBe(true)
    await g.frame()
    expect(g.state.selection?.active).toEqual({ row: 0, column: 9 })
    expect(g.scroller.scrollLeft).toBeGreaterThan(0)

    // Shift+ArrowLeft extends range across columns seamlessly.
    expect(g.key('ArrowLeft', { shiftKey: true })).toBe(true)
    expect(g.state.selection?.active).toEqual({ row: 0, column: 8 })

    // Jump directly to column 2 (first scrollable) while scrolled far right: scrollLeft pulls back to 0 so col 2 is never under the pinned pane.
    g.view.jumpToColumn(2)
    await g.frame()
    expect(g.scroller.scrollLeft).toBe(0)
    expect(g.state.selection?.active.column).toBe(2)

    // ArrowLeft crosses cleanly from first scrollable (2) back to last pinned (1).
    expect(g.key('ArrowLeft')).toBe(true)
    expect(g.state.selection?.active).toEqual({ row: 0, column: 1 })
  })

  it('respects hidden columns when copying via ResultsService and persists per-result layout until rerun', async () => {
    const f = workbenchFixture()
    cleanup.add(f.dispose)
    const tab = f.documents.create('pin.sql', 'SELECT 1; SELECT 2', 'master')
    const cols = [makeColumn('Id', 'int'), makeColumn('Secret', 'nvarchar'), makeColumn('Total', 'money')]
    const set1 = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 4, rowsStored: 4, rowsAvailable: 4 })
    const set2 = resultDescriptor(2, { index: 1, columns: cols, rowsRead: 4, rowsStored: 4, rowsAvailable: 4 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set1 })
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set2 })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set1, set2]) })

    const e1 = f.results.getSnapshot()[tab.id].sets[0].key
    const e2 = f.results.getSnapshot()[tab.id].sets[1].key

    // Hide column 1 ("Secret") and pin column 2 ("Total") on result 1 only.
    expect(f.results.hideColumn(tab.id, e1, 1).changed).toBe(true)
    expect(f.results.pinColumn(tab.id, e1, 2).changed).toBe(true)
    expect(f.results.columnLayout(tab.id, e1)).toEqual({ pinned: [2], hidden: [1] })
    // Result 2 remains completely unmodified.
    expect(f.results.columnLayout(tab.id, e2)).toEqual(emptyColumnLayoutState)

    // Copying from result 1 passes only visible descriptor columns [0, 2] (excluding hidden column 1).
    const copySpy = vi.spyOn(f.api, 'copyResults')
    f.results.setSelection(tab.id, e1, { entry: e1, active: { row: 0, column: 0 }, blocks: [{ kind: 'all', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }] })
    await f.results.copy(tab.id, e1, true)
    expect(copySpy).toHaveBeenCalledTimes(1)
    expect(copySpy.mock.calls[0][0].parts).toEqual([{ rows: [[0, Number.MAX_SAFE_INTEGER]], columns: [[0, 0], [2, 2]] }])

    // Starting a new query resets the tab's saved grid states (both the previous entry key and the new slot-0 entry).
    const beforeState = f.results.gridState(tab.id, e1)
    expect(beforeState.columnLayout).toEqual({ pinned: [2], hidden: [1] })
    f.results.begin(tab.id, 'q2')
    const set3 = resultDescriptor(3, { index: 0, columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2 })
    f.resultClient.emit('q2', { type: 'resultSet.opened', descriptor: set3 })
    await f.results.finish(tab.id, 'q2', { summary: summaryOf([set3]) })
    const e3 = f.results.getSnapshot()[tab.id].sets[0].key
    // Slot 0 keeps the same entry key or gets a fresh state; either way, saved grid state for both keys is completely cleared.
    expect(f.results.gridState(tab.id, e1).columnLayout).toBeUndefined()
    expect(f.results.gridState(tab.id, e3).columnLayout).toBeUndefined()
    expect(f.results.columnLayout(tab.id, e3)).toEqual(emptyColumnLayoutState)
  })
})

describe('ColumnPickerPopover and toolbar command routing', () => {
  async function pickerFixture() {
    const f = workbenchFixture()
    cleanup.add(f.dispose)
    const columns = [makeColumn('Alpha'), makeColumn('Beta')]
    const run = async (id: number) => {
      const query = f.documents.create('Query.sql', 'SELECT 1', 'master').id
      f.results.begin(query, 'run-' + id)
      await f.results.finish(query, 'run-' + id, { summary: summaryOf([resultDescriptor(id, { index: 0, columns })]) })
      return query
    }
    const mount = async (tabId: string, doc = document) => {
      const owner = doc.body.appendChild(doc.createElement('section'))
      owner.dataset.outputOwner = tabId
      const root = createRoot(owner)
      cleanup.add(() => act(() => root.unmount()))
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultsToolbar, { tabId }) }))
      })
      return owner
    }
    const a = await run(1), b = await run(2)
    const set = f.results.getSnapshot()[a].sets[0]
    const pivot = (id: number) => f.results.addSet(a, resultDescriptor(id, { index: 0, kind: 'pivot', columns }), 'Pivot', [setKey(set.descriptor)])!
    return { ...f, a, b, mount, pivot }
  }

  it('opens, edits and dismisses Columns only in the addressed query window, even with the Columns button folded', async () => {
    const { a, b, mount, commands, results } = await pickerFixture()
    const popout = new HappyWindow() as unknown as Window
    const registration = windows.add(popout, { popoutKind: 'editor' })
    cleanup.add(() => { registration.dispose(); popout.close() })
    const main = await mount(b), child = await mount(a, popout.document)
    child.querySelector('.results-toolbar')!.setAttribute('data-fold', 'view')
    const picker = () => popout.document.querySelector('.column-picker-popover')
    await act(async () => { await commands.execute('output.columnPicker', { tabId: a }, 'menu') })
    expect(picker()?.getAttribute('data-output-owner')).toBe(a)
    expect([picker()?.getAttribute('aria-label'), picker()?.querySelector('.column-picker-title')?.textContent]).toEqual(['Choose Columns', 'Choose Columns'])
    expect(popout.document.activeElement).toBe(picker()!.querySelector('input'))
    expect(document.querySelector('.column-picker-popover')).toBeNull()
    const pin = picker()!.querySelector<HTMLButtonElement>('[aria-label="Pin Beta"]')!
    act(() => { pin.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); pin.click() })
    expect(results.columnLayout(a, results.getSnapshot()[a].sets[0].key).pinned).toEqual([1])
    expect(results.columnLayout(b, results.getSnapshot()[b].sets[0].key).pinned).toEqual([])
    act(() => dismissOutput(main))
    expect(picker()).not.toBeNull()
    act(() => picker()!.querySelector<HTMLButtonElement>('.column-picker-close')!.click())
    expect(popout.document.activeElement).toBe(child.querySelector('.results-more'))
    await act(async () => { await commands.execute('output.columnPicker', { tabId: a }, 'menu') })
    expect(picker()).not.toBeNull()
    act(() => dismissOutput(child))
    expect(picker()).toBeNull()
  })

  it('drops a delayed picker after new user input, and a replaced Pivot before or after the toolbar mounts', async () => {
    const { a, commands, mount, pivot, results } = await pickerFixture()
    const key = pivot(3)
    const open = () => {
      const outputEntry = { key, result: results.currentEntry(a, key)!.handle.key }
      return commands.execute('output.columnPicker', { tabId: a, outputEntry }, 'palette')
    }
    expect(await open()).toBe(true)
    expect(pivot(4)).toBe(key)
    await mount(a)
    expect(document.querySelector('.column-picker-popover')).toBeNull()
    await act(async () => {
      expect(await open()).toBe(true)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }))
    })
    expect(document.querySelector('.column-picker-popover')).toBeNull()
    await act(async () => { expect(await open()).toBe(true) })
    const pin = document.querySelector<HTMLButtonElement>('.column-picker-popover [aria-label="Pin Beta"]')!
    act(() => {
      expect(pivot(5)).toBe(key)
      pin.click()
    })
    expect(results.columnLayout(a, key).pinned).toEqual([])
    expect(document.querySelector('.column-picker-popover')).toBeNull()
  })

  it('filters by name and SQL type, toggles visibility with last-column guard, pins, reorders, jumps, and restores focus on Escape', async () => {
    const columns: ResultColumn[] = [
      makeColumn('OrderId', 'int'),
      makeColumn('CustomerName', 'nvarchar(120)'),
      makeColumn('CreatedAt', 'datetime2'),
      makeColumn('TotalAmount', 'decimal(18,2)')
    ]
    expect(columnPickerSummary(3, 4, 1)).toBe('3 / 4 visible · 1 pinned')
    expect(filterPickerColumns([0, 1, 2, 3], columns, ['int', 'nvarchar(120)', 'datetime2', 'decimal(18,2)'], 'datetime')).toEqual([2])

    let layout: ColumnLayoutState = emptyColumnLayoutState
    const onJump = vi.fn()
    const onClose = vi.fn()
    const anchor = document.body.appendChild(document.createElement('button'))
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanup.add(() => act(() => root.unmount()))

    const renderPopover = async () => {
      await act(async () => {
        root.render(createElement(ColumnPickerPopover, {
          columns, layout, widths: [100, 160, 140, 120], viewportWidth: 900, rowHeader: 40, anchor,
          onToggleVisible: col => { layout = toggleColumnVisibility(layout, columns.length, col).state },
          onTogglePin: col => { const r = pinColumn(layout, columns.length, col, [100, 160, 140, 120], 900, 40); layout = r.state; return r },
          onMove: (col, dir) => { layout = moveColumn(layout, columns.length, col, dir).state },
          onJump,
          onShowAll: () => { layout = showAllColumns(layout, columns.length).state },
          onUnpinAll: () => { layout = unpinAllColumns(layout, columns.length).state },
          onResetOrder: () => { layout = resetColumnOrder(layout, columns.length).state },
          onClose
        }))
      })
    }

    await renderPopover()
    const popover = () => document.querySelector<HTMLElement>('.column-picker-popover')!
    const search = () => popover().querySelector<HTMLInputElement>('input[type="search"]')!
    expect(popover()).not.toBeNull()
    expect(document.activeElement).toBe(search())
    expect(popover().querySelector('.column-picker-count')?.textContent).toBe('4 / 4 visible')

    // Search by SQL type ("decimal") filters down to TotalAmount; pressing Enter jumps to it and closes.
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(search(), 'decimal')
      search().dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(popover().querySelectorAll('.column-picker-row')).toHaveLength(1)
    expect(popover().querySelector('.column-picker-name')?.textContent).toBe('TotalAmount')

    // Escape while search has text clears search first without closing!
    await act(async () => {
      search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(search().value).toBe('')
    expect(onClose).not.toHaveBeenCalled()
    expect(popover().querySelectorAll('.column-picker-row')).toHaveLength(4)

    // Hide 3 columns -> the 4th checkbox becomes disabled so the last visible column cannot be hidden.
    for (const idx of [0, 1, 2]) {
      const box = popover().querySelector<HTMLInputElement>(`.column-picker-row[data-column="${idx}"] .column-picker-check`)!
      await act(async () => { box.click() })
      await renderPopover()
    }
    expect(popover().querySelector('.column-picker-count')?.textContent).toBe('1 / 4 visible')
    const lastBox = popover().querySelector<HTMLInputElement>('.column-picker-row[data-column="3"] .column-picker-check')!
    expect(lastBox.disabled).toBe(true)

    // Show All restores all 4 columns.
    const showAllBtn = [...popover().querySelectorAll<HTMLButtonElement>('.column-picker-action')].find(b => b.textContent === 'Show All')!
    await act(async () => { showAllBtn.click() })
    await renderPopover()
    expect(layout.hidden).toEqual([])

    // Pin column 2 -> summary reflects "4 / 4 visible · 1 pinned".
    const pinBtn = popover().querySelector<HTMLButtonElement>('.column-picker-row[data-column="2"] .column-picker-pin')!
    await act(async () => { pinBtn.click() })
    await renderPopover()
    expect(layout.pinned).toEqual([2])
    expect(popover().querySelector('.column-picker-count')?.textContent).toBe('4 / 4 visible · 1 pinned')

    // Click column name -> calls onJump(1) and onClose(false).
    const jumpBtn = popover().querySelector<HTMLButtonElement>('.column-picker-row[data-column="1"] .column-picker-jump')!
    await act(async () => { jumpBtn.click() })
    expect(onJump).toHaveBeenCalledWith(1)
    expect(onClose).toHaveBeenCalledWith(false)

    // Escape on empty search closes and requests focus restoration.
    onClose.mockClear()
    await act(async () => {
      search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('routes output.columnPicker, pin, hide, unpinAll, and showAll commands via ResultsToolbar and output-target', async () => {
    const f = workbenchFixture()
    const tab = f.documents.create('cmd.sql', 'SELECT 1', 'master')
    const cols = [makeColumn('A', 'int'), makeColumn('B', 'nvarchar'), makeColumn('C', 'datetime2')]
    const set = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 3, rowsStored: 3, rowsAvailable: 3 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    // Register unmount BEFORE f.dispose (cleanup runs in reverse order).
    cleanup.add(f.dispose)
    cleanup.add(() => act(() => root.unmount()))
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultsToolbar, { tabId: tab.id }) }))
    })

    const entry = f.results.getSnapshot()[tab.id].sets[0]
    const entryKey = entry.key
    const outputEntry = { key: entryKey, result: entry.handle.key }
    const colsBtn = () => container.querySelector<HTMLButtonElement>('button.results-columns')!
    expect(colsBtn().getAttribute('aria-label')).toBe('Choose Columns')
    expect(colsBtn().hasAttribute('data-active')).toBe(false)

    // Open Column Picker via command.
    await act(async () => { await f.commands.execute('output.columnPicker', { tabId: tab.id, outputEntry }, 'palette') })
    expect(document.querySelector('.column-picker-popover')).not.toBeNull()

    // Pin active column 1 via command -> chip activates showing "1 pinned".
    await act(async () => {
      f.results.setSelection(tab.id, entryKey, { entry: entryKey, active: { row: 0, column: 1 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 1 }, focus: { row: 0, column: 1 } }] })
      await f.commands.execute('output.pinColumn', { tabId: tab.id, outputEntry }, 'palette')
    })
    expect(f.results.columnLayout(tab.id, entryKey).pinned).toEqual([1])
    expect(colsBtn().hasAttribute('data-active')).toBe(true)
    expect(colsBtn().textContent).toBe('1 pinned')

    // Hide active column 2 via command -> chip shows "2/3".
    await act(async () => {
      f.results.setSelection(tab.id, entryKey, { entry: entryKey, active: { row: 0, column: 2 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 2 }, focus: { row: 0, column: 2 } }] })
      await f.commands.execute('output.hideColumn', { tabId: tab.id, outputEntry }, 'palette')
    })
    expect(f.results.columnLayout(tab.id, entryKey).hidden).toEqual([2])
    expect(colsBtn().textContent).toBe('2/3')

    // Show All + Unpin All via commands -> chip returns to compact default.
    await act(async () => {
      await f.commands.execute('output.showAllColumns', { tabId: tab.id, outputEntry }, 'palette')
      await f.commands.execute('output.unpinAllColumns', { tabId: tab.id, outputEntry }, 'palette')
    })
    expect(f.results.columnLayout(tab.id, entryKey)).toEqual(emptyColumnLayoutState)
    expect(colsBtn().hasAttribute('data-active')).toBe(false)
    expect(colsBtn().textContent).toBe('')
  })

  it('M13: preserves pinned columns underlying slots when reordering unpinned columns', () => {
    // Columns [0, 1, 2, 3, 4]: pin col 2, then move unpinned col 3 before col 1 -> unpinned order [0, 3, 1, 4].
    // Full order preserves col 2 at index 2 ([0, 3, 2, 1, 4]), so unpinning col 2 restores it to slot 2!
    let state = pinColumn(emptyColumnLayoutState, 5, 2).state
    state = moveColumn(state, 5, 3, -1).state
    expect(state.order).toEqual([0, 3, 2, 1, 4])
    const unpinned = unpinAllColumns(state, 5).state
    expect(buildColumnViewLayout(5, unpinned).visibleDescriptorColumns()).toEqual([0, 3, 2, 1, 4])
  })

  it('H6: mapSelectionToDisplay preserves multi-cell, row, column, and all selections and unmounted setColumnLayout remaps cleanly', async () => {
    const view = buildColumnViewLayout(5, { pinned: [3], hidden: [1] })
    // Display order: [3, 0, 2, 4] (col 1 hidden).
    const allSel: GridSelection = { entry: 'e1', active: { row: 2, column: 3 }, blocks: [{ kind: 'all', anchor: { row: 2, column: 3 }, focus: { row: 2, column: 3 } }] }
    const mappedAll = mapSelectionToDisplay(allSel, view)
    expect(mappedAll.blocks).toHaveLength(1)
    expect(mappedAll.blocks[0].kind).toBe('all')
    expect(mappedAll.active).toEqual({ row: 2, column: 0 })

    // Multi-cell descriptor block covering cols 0..2 -> display cols [1 (desc 0), 2 (desc 2)] (col 1 hidden) stays a contiguous 2-column block!
    const multiSel: GridSelection = { entry: 'e1', active: { row: 1, column: 2 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 3, column: 2 } }] }
    const mappedMulti = mapSelectionToDisplay(multiSel, view)
    expect(mappedMulti.blocks).toEqual([{ kind: 'cells', anchor: { row: 0, column: 1 }, focus: { row: 3, column: 2 } }])

    // Unmounted ResultsService.setColumnLayout remaps selection/drawnSelection cleanly without a mounted controller.
    const f = workbenchFixture()
    cleanup.add(f.dispose)
    const tab = f.documents.create('unmounted.sql', 'SELECT 1', 'master')
    const cols = [makeColumn('C0'), makeColumn('C1'), makeColumn('C2'), makeColumn('C3')]
    const set = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 5, rowsStored: 5, rowsAvailable: 5 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })
    const key = f.results.getSnapshot()[tab.id].sets[0].key

    f.results.setSelection(tab.id, key, { entry: key, active: { row: 1, column: 2 }, blocks: [{ kind: 'cells', anchor: { row: 1, column: 2 }, focus: { row: 1, column: 2 } }] })
    f.results.setColumnLayout(tab.id, key, { pinned: [2], hidden: [] })
    // Descriptor col 2 moved to display col 0; drawnSelection and descriptor selection both stay in sync.
    expect(f.results.gridState(tab.id, key).drawnSelection?.active).toEqual({ row: 1, column: 0 })
    expect(f.results.selection(tab.id, key)?.active).toEqual({ row: 1, column: 2 })
  })

  it('C4: disables column pinning, hiding, and picker commands on bare preview grids', async () => {
    const f = workbenchFixture()
    cleanup.add(f.dispose)
    const cols = [makeColumn('Id', 'int'), makeColumn('Name', 'nvarchar')]
    const set = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2 })
    f.results.begin('peek-bare', 'q-bare', undefined, { bare: true })
    f.resultClient.emit('q-bare', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish('peek-bare', 'q-bare', { summary: summaryOf([set]) })
    const entry = f.results.getSnapshot()['peek-bare'].sets[0]
    const args = { tabId: 'peek-bare', outputEntry: { key: entry.key, result: entry.handle.key } }

    for (const id of ['output.columnPicker', 'output.pinColumn', 'output.pinColumnsUpToHere', 'output.unpinAllColumns', 'output.hideColumn', 'output.showAllColumns'] as const) {
      expect(f.commands.isEnabled(id, args), id).toBe(false)
    }
  })

  it('H5: refuses copying >64 disjoint visible column runs cleanly even in the !drawn fallback branch', async () => {
    const f = workbenchFixture()
    cleanup.add(f.dispose)
    const tab = f.documents.create('wide.sql', 'SELECT 1', 'master')
    const cols = Array.from({ length: 135 }, (_, i) => makeColumn(`C${i}`))
    const set = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })
    const key = f.results.getSnapshot()[tab.id].sets[0].key
    // Hide every odd column -> 68 disjoint visible runs [0,0], [2,2], ..., [134,134] (> 64 CopyPart limit).
    const hidden = Array.from({ length: 67 }, (_, i) => i * 2 + 1)
    f.results.setColumnLayout(tab.id, key, { pinned: [], hidden })
    // Clear drawnSelection to exercise the !drawn fallback branch directly.
    const state = f.results.gridState(tab.id, key)
    state.drawnSelection = undefined
    state.selection = { entry: key, active: { row: 0, column: 0 }, blocks: [{ kind: 'all', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }] }

    const copySpy = vi.spyOn(f.api, 'copyResults')
    const failure = await f.results.copy(tab.id, key, false)
    expect(failure).toMatch(/Too many disjoint visible columns/)
    expect(copySpy).not.toHaveBeenCalled()
  })

  it('H8: clamps resizing and auto-fitting a pinned column to the 60% viewport cap without unpinning it', async () => {
    const cols = Array.from({ length: 6 }, (_, i) => makeColumn(`col_${i}`))
    // Viewport 600px, rowHeader ~36px -> 60% cap = 360px. Two pinned columns at 120px each = 240px.
    const g = mountGrid({ rows: 5, columns: cols, widths: [120, 120, 120, 120, 120, 120], clientWidth: 600 })
    g.view.setColumnLayout({ pinned: [0, 1], hidden: [] })
    await g.frame()
    expect(g.shown('.rg-head-pin .rg-ch')).toHaveLength(2)

    // Auto-fitting pinned col 0 with a very wide measurement (200 chars) must clamp within cap so both columns remain pinned!
    const fitHandle = (g.view as unknown as { handle: { measure: ReturnType<typeof vi.fn> } }).handle
    fitHandle.measure.mockResolvedValueOnce({ rows: 1, widths: Uint16Array.of(200) })
    g.view.fitColumn(0)
    await g.frame()
    await g.frame()
    expect(g.shown('.rg-head-pin .rg-ch')).toHaveLength(2)
    expect(g.state.widths![0] + g.state.widths![1]).toBeLessThanOrEqual(360)
  })

  it('H7: settles comparison diff navigation accurately when columns are pinned and reordered', async () => {
    const cols: ResultColumn[] = [
      makeColumn('Id', 'int'),
      makeColumn('Name', 'nvarchar'),
      makeColumn('Amount', 'decimal'),
      makeColumn('__mark', 'int', 'mark'),
      makeColumn('__leftRow', 'int', 'leftRow'),
      makeColumn('__rightRow', 'int', 'rightRow'),
      makeColumn('__tone', 'nvarchar', 'tone')
    ]
    const cache = new Map<string, RowWindow>()
    let toneReady = false
    const keyOf = (first: number, count: number, s: WindowShape) => `${first}:${count}:${s.colStart}:${s.colEnd}`
    const snapshot = { rowsRead: 5, rowsStored: 5, rowsAvailable: 5, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }
    const handle = {
      key: { generation: 1, resultId: 1 },
      columns: [...cols],
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      getWindow: async (first: number, count: number, s: WindowOptions = {}) => {
        await Promise.resolve()
        const colStart = s.colStart ?? 0, colEnd = Math.min(cols.length, s.colEnd ?? cols.length), w = colEnd - colStart
        const held = Math.max(0, Math.min(count, 5 - first))
        const text = Array.from({ length: held * w }, (_, idx) => {
          const c = colStart + idx % w
          return c === 6 ? 'changed 2' : `${first + Math.floor(idx / w)}:${c}`
        })
        const win: RowWindow = { first, count: held, colStart, colEnd, text, flags: new Uint8Array(held * w) }
        if (toneReady) cache.set(keyOf(first, count, { colStart, colEnd }), win)
        return win
      },
      peekWindow: (first: number, count: number, s: WindowShape = {}) =>
        cache.get(keyOf(first, count, { colStart: s.colStart ?? 0, colEnd: Math.min(cols.length, s.colEnd ?? cols.length) })),
      prefetch: vi.fn(),
      measure: vi.fn(async (_f: number, _c: number, a: number, b: number) => ({ rows: 1, widths: Uint16Array.from({ length: b - a }, () => 8) })),
      rowBytes: vi.fn(async (first: number) => ({ first, bytes: [], rowsAvailable: 5, estimated: [] }))
    } as unknown as ResultHandle

    const root = document.createElement('div'), scroller = document.createElement('div')
    root.append(scroller)
    document.body.append(root)
    Object.defineProperties(scroller, { clientWidth: { value: 600 }, offsetWidth: { value: 600 }, clientHeight: { value: 240 } })
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, widths: Float64Array.from([100, 100, 100]) }
    const desc = { generation: 1, resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'diff', columns: [...cols], rowsRead: 5, rowsStored: 5, rowsAvailable: 5, bytesStored: 0, truncatedCells: 0, state: 'complete', incomplete: false } as unknown as ResultDescriptor
    const view = new GridView({
      root, scroller, handle, descriptor: desc, state, entry: 'd1',
      resultNumber: 1, resultCount: 1, platform: 'win32',
      onSelection: () => {}, onFirstCell: () => {}, onCopy: () => {}, onEscape: () => false,
      onStatus: () => {}, onError: e => { throw e }, onOpenValue: () => {}, onSort: () => {}, onFilter: () => {}
    })
    cleanup.add(() => view.dispose())
    // Pin column 2 (Amount) to display position 0!
    view.setColumnLayout({ pinned: [2], hidden: [] })
    // Land on row 2 before tone tile arrives (provisional unit: col 0); settle callback resolves to changed descriptor col 2.
    view.landDiff(2, { whole: false, column: 0 }, () => ({ whole: false, column: 2 }), false)
    // Provisional landing sits on descriptor column 0 (display column 1).
    expect(state.selection?.active).toEqual({ row: 2, column: 0 })
    // Now allow tone tile to populate and paint a frame -> settleLanding must move cleanly to descriptor col 2 (display col 0)!
    toneReady = true
    await new Promise(done => setImmediate(done))
    view.invalidate()
    await new Promise(done => requestAnimationFrame(() => done(undefined)))
    await new Promise(done => setImmediate(done))
    expect(state.selection?.active).toEqual({ row: 2, column: 2 })
    expect(state.drawnSelection?.active).toEqual({ row: 2, column: 0 })
  })

  it('H10: closes ColumnPickerPopover on rerun and keeps it open on a non-transposed stacked sibling when another result is transposed', async () => {
    const f = workbenchFixture()
    const tab = f.documents.create('stack.sql', 'SELECT 1; SELECT 2', 'master')
    const cols = [makeColumn('A', 'int'), makeColumn('B', 'nvarchar')]
    const set1 = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2 })
    const set2 = resultDescriptor(2, { index: 1, columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set1 })
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set2 })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set1, set2]) })

    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    cleanup.add(f.dispose)
    cleanup.add(() => act(() => root.unmount()))
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench: f as unknown as Workbench, children: createElement(ResultsToolbar, { tabId: tab.id }) }))
    })

    const [e1, e2] = f.results.getSnapshot()[tab.id].sets
    // Transpose result 1 while keeping result 2 normal, then open Columns on result 2.
    await act(async () => {
      f.results.setOrientation(tab.id, e1.key, { transposed: true })
      f.results.focusEntry(tab.id, e1.key)
      await f.commands.execute('output.columnPicker', { tabId: tab.id, outputEntry: { key: e2.key, result: e2.handle.key } }, 'menu')
    })
    // Popover MUST stay open for non-transposed sibling e2 even though focused e1 is transposed!
    expect(document.querySelector('.column-picker-popover')).not.toBeNull()

    // Running a new query (q2) MUST close the stale popover immediately.
    await act(async () => {
      f.results.begin(tab.id, 'q2')
      const set3 = resultDescriptor(3, { index: 0, columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2 })
      f.resultClient.emit('q2', { type: 'resultSet.opened', descriptor: set3 })
      await f.results.finish(tab.id, 'q2', { summary: summaryOf([set3]) })
    })
    expect(document.querySelector('.column-picker-popover')).toBeNull()
  })
})

describe('PR #962 review regression coverage', () => {
  it('advances Next Difference on every press when a changed column is hidden and on cut rows', async () => {
    const cols: ResultColumn[] = [
      makeColumn('C0', 'int'),
      makeColumn('C1', 'nvarchar'),
      makeColumn('C2', 'nvarchar'),
      makeColumn('C3', 'decimal'),
      makeColumn('C4', 'int'),
      makeColumn('__mark', 'int', 'mark'),
      makeColumn('__leftRow', 'int', 'leftRow'),
      makeColumn('__rightRow', 'int', 'rightRow'),
      makeColumn('__tone', 'nvarchar', 'tone')
    ]
    // Row 0: changed on hidden col 3 only; Row 1: cut row with hidden col 3; Row 2: changed on visible col 1 and hidden col 3; Row 3: added row.
    const tones = ['changed 3', 'changed 3 …', 'changed 1 3', 'added']
    const cache = new Map<string, RowWindow>()
    const keyOf = (first: number, count: number, s: WindowShape) => `${first}:${count}:${s.colStart}:${s.colEnd}`
    const snapshot = { rowsRead: 4, rowsStored: 4, rowsAvailable: 4, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }
    const handle = {
      key: { generation: 1, resultId: 1 },
      columns: [...cols],
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      getWindow: async (first: number, count: number, s: WindowOptions = {}) => {
        const colStart = s.colStart ?? 0, colEnd = Math.min(cols.length, s.colEnd ?? cols.length), w = colEnd - colStart
        const held = Math.max(0, Math.min(count, 4 - first))
        const text = Array.from({ length: held * w }, (_, idx) => {
          const r = first + Math.floor(idx / w), c = colStart + idx % w
          return c === 8 ? tones[r] : `${r}:${c}`
        })
        const win: RowWindow = { first, count: held, colStart, colEnd, text, flags: new Uint8Array(held * w) }
        cache.set(keyOf(first, count, { colStart, colEnd }), win)
        return win
      },
      peekWindow: (first: number, count: number, s: WindowShape = {}) =>
        cache.get(keyOf(first, count, { colStart: s.colStart ?? 0, colEnd: Math.min(cols.length, s.colEnd ?? cols.length) })),
      prefetch: vi.fn(),
      measure: vi.fn(async (_f: number, _c: number, a: number, b: number) => ({ rows: 1, widths: Uint16Array.from({ length: b - a }, () => 8) })),
      rowBytes: vi.fn(async (first: number) => ({ first, bytes: [], rowsAvailable: 4, estimated: [] }))
    } as unknown as ResultHandle

    const root = document.createElement('div'), scroller = document.createElement('div')
    root.append(scroller)
    document.body.append(root)
    Object.defineProperties(scroller, { clientWidth: { value: 600 }, offsetWidth: { value: 600 }, clientHeight: { value: 240 } })
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, widths: Float64Array.from([100, 100, 100, 100, 100]), columnLayout: { pinned: [], hidden: [3] } }
    const desc = { generation: 1, resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'diff', columns: [...cols], rowsRead: 4, rowsStored: 4, rowsAvailable: 4, bytesStored: 0, truncatedCells: 0, state: 'complete', incomplete: false } as unknown as ResultDescriptor
    const view = new GridView({
      root, scroller, handle, descriptor: desc, state, entry: 'd-hidden',
      resultNumber: 1, resultCount: 1, platform: 'win32',
      onSelection: () => {}, onFirstCell: () => {}, onCopy: () => {}, onEscape: () => false,
      onStatus: () => {}, onError: e => { throw e }, onOpenValue: () => {}, onSort: () => {}, onFilter: () => {}
    })
    cleanup.add(() => view.dispose())
    // Populate tiles so diffTone(row) is read synchronously.
    await new Promise(done => setImmediate(done))
    view.invalidate()
    await new Promise(done => requestAnimationFrame(() => done(undefined)))
    await new Promise(done => setImmediate(done))

    const hiddenSet = new Set([3])
    // Simulated backend diffSeek for the 4 diff rows:
    const seekNext = (from: number) => {
      const nextRow = from + 1
      if (nextRow >= tones.length) return undefined
      const firstUnit = rowUnits(tones[nextRow], 5).units[0]
      return { row: nextRow, column: firstUnit.column }
    }
    const pressNext = () => {
      const active = view.diffActive()
      if (active && active.tone !== undefined) {
        const units = rowUnits(active.tone, 5)
        const step = stepWithin(units, active, 'next', hiddenSet)
        if (step !== undefined) {
          view.landDiff(active.row, units.units[step], undefined, false)
          return view.diffActive()
        }
      }
      const next = seekNext(active ? active.row : -1)
      expect(next).toBeDefined()
      view.landDiff(next!.row, { column: next!.column, whole: false }, tone => landingFor(tone, next!.column, 'next', 5, hiddenSet), false)
      return view.diffActive()
    }

    // Clear initial selection to start before row 0, then press Next 4 times: must advance row 0 -> 1 -> 2 -> 3!
    state.selection = undefined
    state.drawnSelection = undefined
    const p1 = pressNext()
    expect(p1?.row).toBe(0)
    expect(p1?.whole).toBe(true) // hidden col 3 only -> whole row selected

    const p2 = pressNext()
    expect(p2?.row).toBe(1)
    expect(p2?.whole).toBe(true) // cut row -> whole stays true even with hidden column

    const p3 = pressNext()
    expect(p3?.row).toBe(2)
    expect(p3?.column).toBe(1) // visible col 1
    expect(p3?.whole).toBe(false)

    const p4 = pressNext()
    expect(p4?.row).toBe(3) // skips hidden col 3 on row 2 and advances to row 3!
    expect(p4?.whole).toBe(true)
  })

  it('mounts and re-renders ColumnPickerPopover at 4,096 columns in O(n) with virtualized viewport DOM', async () => {
    const total = 4096
    const columns = Array.from({ length: total }, (_, i) => makeColumn(`Col_${String(i).padStart(4, '0')}`, i % 2 === 0 ? 'int' : 'nvarchar(64)'))
    const widths = Float64Array.from({ length: total }, () => 100)
    // Pin [0, 1] and apply a single move (sets layout.order across all 4,096 columns — previously triggered O(n²) normalize).
    let layout = pinColumn(emptyColumnLayoutState, total, 0, widths, 1200, 40).state
    layout = pinColumn(layout, total, 1, widths, 1200, 40).state
    layout = moveColumn(layout, total, 3, -1).state
    expect(layout.order).toHaveLength(total)

    const anchor = document.body.appendChild(document.createElement('button'))
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanup.add(() => act(() => root.unmount()))

    const noop = () => {}
    const props = (currentLayout: ColumnLayoutState) => ({
      columns, layout: currentLayout, widths, viewportWidth: 1200, rowHeader: 40, anchor,
      onToggleVisible: noop, onTogglePin: noop, onMove: noop, onJump: noop,
      onShowAll: noop, onUnpinAll: noop, onResetOrder: noop, onClose: noop
    })

    const mountStart = cpuNow()
    await act(async () => { root.render(createElement(ColumnPickerPopover, props(layout))) })
    const mountMs = cpuNow() - mountStart

    const popover = document.querySelector<HTMLElement>('.column-picker-popover')!
    expect(popover).not.toBeNull()
    const rows = popover.querySelectorAll('.column-picker-row')
    // Virtualized 280px list: renders ~24 rows (NOT 4,096 rows / 49k DOM nodes).
    expect(rows.length).toBeGreaterThan(10)
    expect(rows.length).toBeLessThanOrEqual(40)
    expect(popover.querySelectorAll('*').length).toBeLessThan(600)
    expect(rows[0].getAttribute('aria-setsize')).toBe('4096')
    expect(rows[0].getAttribute('aria-posinset')).toBe('1')
    expect(mountMs).toBeLessThan(500)

    // Keyboard End jumps the virtual window to the last column (4096) with accurate aria-posinset.
    const list = popover.querySelector<HTMLElement>('.column-picker-list')!
    await act(async () => {
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    })
    const endRows = popover.querySelectorAll('.column-picker-row')
    expect(endRows.length).toBeLessThanOrEqual(40)
    expect(endRows[endRows.length - 1].getAttribute('aria-posinset')).toBe('4096')

    // Re-render after a layout mutation stays fast (O(n), no per-row normalize).
    const nextLayout = moveColumn(layout, total, 4, -1).state
    const rerenderStart = cpuNow()
    await act(async () => { root.render(createElement(ColumnPickerPopover, props(nextLayout))) })
    const rerenderMs = cpuNow() - rerenderStart
    expect(rerenderMs).toBeLessThan(500)
  })

  it('keeps focus inside the virtualized 4,096-column picker and closes on Escape after pinning a scrolled row', async () => {
    const total = 4096
    const columns = Array.from({ length: total }, (_, i) => makeColumn(`Col_${String(i).padStart(4, '0')}`, 'int'))
    const widths = Float64Array.from({ length: total }, () => 80)
    let layout: ColumnLayoutState = emptyColumnLayoutState
    const onClose = vi.fn()
    const anchor = document.body.appendChild(document.createElement('button'))
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanup.add(() => act(() => root.unmount()))

    const renderPicker = async () => {
      await act(async () => {
        root.render(createElement(ColumnPickerPopover, {
          columns, layout, widths, viewportWidth: 1600, rowHeader: 40, anchor,
          onToggleVisible: () => {},
          onTogglePin: col => {
            const res = pinColumn(layout, total, col, widths, 1600, 40)
            layout = res.state
            return res
          },
          onMove: (col, dir) => { layout = moveColumn(layout, total, col, dir).state },
          onJump: () => {}, onShowAll: () => {}, onUnpinAll: () => {}, onResetOrder: () => {},
          onClose
        }))
      })
    }

    await renderPicker()
    const popover = () => document.querySelector<HTMLElement>('.column-picker-popover')!
    const list = () => popover().querySelector<HTMLElement>('.column-picker-list')!

    // Jump to the bottom (column 4095) so it sits far past the top pinned group.
    await act(async () => { list().dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    const lastPinBtn = popover().querySelector<HTMLButtonElement>('.column-picker-row[data-column="4095"] .column-picker-pin')!
    expect(lastPinBtn).not.toBeNull()

    // Focus and click Pin on column 4095 -> it jumps to pinned index 0, unmounting from the bottom window.
    await act(async () => {
      lastPinBtn.focus()
      lastPinBtn.click()
    })
    await renderPicker()
    expect(layout.pinned).toEqual([4095])
    // Focus MUST remain inside the popover (restored to replacement row or search input, never lost to body).
    expect(popover().contains(document.activeElement)).toBe(true)

    // Escape on the focused element inside the popover closes it cleanly.
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('clears stale drawnSelection when a transposed grid remaps selection on sort/filter', async () => {
    const cols = Array.from({ length: 5 }, (_, i) => makeColumn(`c${i}`))
    const sharedState: GridViewState = {
      topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true,
      widths: Float64Array.from([100, 100, 100, 100, 100]),
      columnLayout: { pinned: [2], hidden: [] }
    }

    // 1. Mount normal grid with column 2 pinned, select row 10.
    const g1 = mountGrid({ rows: 20, columns: cols, state: sharedState })
    await g1.frame()
    g1.view.selectColumn(2)
    // Move active cell to row 10, display col 0 (descriptor col 2).
    for (let i = 0; i < 10; i++) g1.key('ArrowDown')
    expect(sharedState.selection?.active).toEqual({ row: 10, column: 2 })
    expect(sharedState.drawnSelection?.active).toEqual({ row: 10, column: 0 })
    g1.view.dispose()

    // 2. Mount transposed grid over the same state, then swap() remapping row 10 -> row 3 (sort).
    const g2 = mountGrid({ rows: 20, columns: cols, state: sharedState, transposed: true })
    await g2.frame()
    const sortedHandle = makeSource(20, cols)
    g2.view.swap(sortedHandle, g2.desc, row => (row === 10 ? 3 : row === 3 ? 10 : row))
    expect(sharedState.selection?.active).toEqual({ row: 3, column: 2 })
    expect(sharedState.drawnSelection).toBeUndefined()
    g2.view.dispose()

    // 3. Un-transpose: mount normal grid with sharedState -> must paint and copy row 3 (NOT stale row 10)!
    const g3 = mountGrid({ rows: 20, columns: cols, state: sharedState })
    await g3.frame()
    expect(sharedState.drawnSelection?.active).toEqual({ row: 3, column: 0 })
    const viewLayout = buildColumnViewLayout(5, sharedState.columnLayout)
    expect(copyPlanForLayout(sharedState.drawnSelection!, viewLayout).parts).toEqual([{ rows: [[3, 3]], columns: [[2, 2]] }])
  })

  it('notifies via onHiddenMatch and ResultsService.hiddenMatch when Find Next lands in a user-hidden column and clears on visible match', async () => {
    const cols = [makeColumn('Id', 'int'), makeColumn('Secret', 'nvarchar'), makeColumn('Total', 'money')]
    const onHiddenMatch = vi.fn()
    const g = mountGrid({ rows: 5, columns: cols, widths: [100, 100, 100], state: { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, widths: Float64Array.from([100, 100, 100]), columnLayout: { pinned: [], hidden: [1] } }, onHiddenMatch })
    await g.frame()

    // Cell match in hidden column 1.
    g.view.setMarks({ handle: g.handle, cells: new Set(), current: { row: 2, column: 1 }, columns: new Uint8Array(3) })
    expect(g.view.revealMark(true)).toBe(true)
    expect(onHiddenMatch).toHaveBeenLastCalledWith(1)

    // Column-header match on hidden column 1.
    g.view.setMarks({ handle: g.handle, cells: new Set(), columns: Uint8Array.from([0, 1, 0]), currentColumn: 1 })
    expect(g.view.revealMark(true)).toBe(true)
    expect(onHiddenMatch).toHaveBeenCalledTimes(2)
    expect(onHiddenMatch).toHaveBeenLastCalledWith(1)

    // ResultsService.hiddenMatch publishes the notice naming the hidden column, and clearHiddenMatchNotice clears only hidden-match notices.
    const f = workbenchFixture()
    cleanup.add(f.dispose)
    const tab = f.documents.create('find.sql', 'SELECT 1', 'master')
    const set = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 5, rowsStored: 5, rowsAvailable: 5 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })
    const key = f.results.getSnapshot()[tab.id].sets[0].key
    f.results.hiddenMatch(tab.id, key, 1)
    await new Promise(done => setTimeout(done, 40))
    expect(f.results.getSnapshot()[tab.id].jobNotice).toBe(hiddenMatchText('Secret'))
    // It sends the reader to the tool by the name its button, menu items and popover show.
    const tool = commandDescriptor('output.columnPicker').title.replace('…', '')
    for (const name of ['Secret', undefined]) expect(hiddenMatchText(name)).toContain(`Use ${tool} to show it.`)
    f.results.clearHiddenMatchNotice(tab.id)
    await new Promise(done => setTimeout(done, 40))
    expect(f.results.getSnapshot()[tab.id].jobNotice).toBe('')
    // Unrelated job notice is NOT cleared by clearHiddenMatchNotice.
    f.results.notify(tab.id, 'Saved 5 rows.')
    await new Promise(done => setTimeout(done, 40))
    f.results.clearHiddenMatchNotice(tab.id)
    await new Promise(done => setTimeout(done, 40))
    expect(f.results.getSnapshot()[tab.id].jobNotice).toBe('Saved 5 rows.')
  })

  it('carries columnLayout (pins, hidden columns, and order) across Pivot and combined rebuilds via carriedState', () => {
    // Old columns: [0: Region, 1: Q1, 2: Q2, 3: Total], user pinned Total (3), hid Q1 (1), reordered [0, 2, 1, 3].
    const prev: GridViewState = {
      topRow: 10, virtualTop: 220, scrollLeft: 40, sized: true,
      columnLayout: { pinned: [3], hidden: [1], order: [0, 2, 1, 3] }
    }
    // Rebuilt columns: [0: Region, 1: Q1, 2: Q2, 3: Q3 (new), 4: Total] => moved { 0->0, 1->1, 2->2, 3->4 }.
    const moved = new Map<number, number>([[0, 0], [1, 1], [2, 2], [3, 4]])
    const carried = carriedState(prev, moved, 5, 5)
    expect(carried.columnLayout).toEqual({ pinned: [4], hidden: [1], order: [0, 2, 1, 4, 3] })

    // Protocol hidden suffix columns (visibleColumns = 3, total columns = 5) are excluded from carried columnLayout.
    const carriedWithSuffix = carriedState({ topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, columnLayout: { pinned: [1], hidden: [2] } }, new Map([[0, 0], [1, 1], [2, 2]]), 5, 3)
    expect(carriedWithSuffix.columnLayout).toEqual({ pinned: [1], hidden: [2] })
  })

  it('preserves Select All across >64 alternating hidden runs without truncation and copies only visible columns cleanly', async () => {
    const total = 300
    const cols = Array.from({ length: total }, (_, i) => makeColumn(`c${i}`, 'int'))
    // Hide every odd column => 150 visible columns in 150 disjoint runs (> 64 selectionBlocks cap!).
    const oddHidden = Array.from({ length: 150 }, (_, i) => i * 2 + 1)
    const view = buildColumnViewLayout(total, { pinned: [], hidden: oddHidden })
    const allDrawn: GridSelection = { entry: 'e1', active: { row: 0, column: 0 }, blocks: [{ kind: 'all', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }] }
    const mapped = mapSelectionToDescriptor(allDrawn, view)
    // Descriptor selection keeps whole-grid kind 'all' (never truncated to 64 columns blocks!).
    expect(mapped.blocks).toHaveLength(1)
    expect(mapped.blocks[0].kind).toBe('all')
    const visibleSelected = filterHiddenColumns(selectedColumns(mapped, total), oddHidden)
    expect(visibleSelected.size).toBe(150)
    for (let i = 0; i < total; i++) expect(visibleSelected.has(i)).toBe(i % 2 === 0)

    // With <= 64 disjoint runs (e.g. 300 columns with 10 hidden columns), Ctrl+A then Ctrl+C copies ALL 290 visible columns cleanly.
    const f = workbenchFixture()
    cleanup.add(f.dispose)
    const tab = f.documents.create('selall.sql', 'SELECT 1', 'master')
    const set = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })
    const key = f.results.getSnapshot()[tab.id].sets[0].key
    const hiddenTen = [5, 15, 25, 35, 45, 55, 65, 75, 85, 95]
    f.results.setColumnLayout(tab.id, key, { pinned: [0], hidden: hiddenTen })
    f.results.selectAll(tab.id, key)
    const copySpy = vi.spyOn(f.api, 'copyResults')
    const err = await f.results.copy(tab.id, key, false)
    expect(err).toBeUndefined()
    expect(copySpy).toHaveBeenCalledTimes(1)
    const copiedCols = copySpy.mock.calls[0][0].parts[0].columns.reduce((sum, [a, b]) => sum + (b - a + 1), 0)
    expect(copiedCols).toBe(290)
    for (const h of hiddenTen) {
      expect(copySpy.mock.calls[0][0].parts[0].columns.some(([a, b]) => h >= a && h <= b)).toBe(false)
    }
  })

  it('restores a preset state.columnLayout directly from GridView constructor (tab-switch restore path)', async () => {
    const cols = Array.from({ length: 6 }, (_, i) => makeColumn(`col_${i}`))
    const presetState: GridViewState = {
      topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true,
      widths: Float64Array.from(cols.map(() => 100)),
      columnLayout: { pinned: [2, 0], hidden: [1] }
    }
    const g = mountGrid({ rows: 10, columns: cols, state: presetState })
    await g.frame()

    expect(g.root.classList.contains('has-pin')).toBe(true)
    const pinnedHeaders = g.shown('.rg-head-pin .rg-ch')
    expect(pinnedHeaders.map(h => h.querySelector('.rg-cn')?.textContent)).toEqual(['col_2', 'col_0'])
    const scrollHeaders = g.shown('.rg-head > .rg-ch')
      .sort((a, b) => Number(a.getAttribute('aria-colindex')) - Number(b.getAttribute('aria-colindex')))
    expect(scrollHeaders.map(h => h.querySelector('.rg-cn')?.textContent)).toEqual(['col_3', 'col_4', 'col_5'])
    // aria-colcount reflects 5 visible data columns + 1 row-header column = 6.
    expect(g.root.getAttribute('aria-colcount')).toBe('6')
    const row0 = g.root.querySelector<HTMLElement>('[role="row"][aria-rowindex="2"]')!
    const pinnedRow0Cells = [...row0.querySelectorAll<HTMLElement>('.rg-pin-row [role="gridcell"]')].filter(c => c.style.display !== 'none')
    expect(pinnedRow0Cells.map(c => c.textContent)).toEqual(['0:2', '0:0'])
  })

  it('preserves a second Ctrl-clicked row when block 1 spans 64 non-adjacent visible columns (Keep Selected Rows, descriptor mapping, round-trip, and Copy)', async () => {
    // 127-column grid with every 1-based even-numbered column (0-based indices 1, 3, ..., 125) hidden => 64 non-adjacent visible columns.
    const total = 127
    const cols = Array.from({ length: total }, (_, i) => makeColumn(`c${i + 1}`, 'int'))
    const hiddenEven = Array.from({ length: 63 }, (_, i) => i * 2 + 1)
    const view = buildColumnViewLayout(total, { pinned: [], hidden: hiddenEven })
    expect(view.visibleCount).toBe(64)

    // Block 1: drag across all 64 visible cells in row 0 (1-based row 1).
    // Block 2: Ctrl-click a visible cell in row 2 (1-based row 3).
    const drawn: GridSelection = {
      entry: 'e1',
      active: { row: 2, column: 0 },
      blocks: [
        { kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 63 } },
        { kind: 'cells', anchor: { row: 2, column: 0 }, focus: { row: 2, column: 0 } }
      ]
    }

    // mapSelectionToDescriptor must not cap expanded cell runs at 64 and drop block 2.
    const mapped = mapSelectionToDescriptor(drawn, view)
    expect(mapped.blocks).toHaveLength(65)
    expect(mapped.active).toEqual({ row: 2, column: 0 })
    const resolvedRows = new Set(resolveBlocks(mapped, 5, total).map(b => b.top))
    expect([...resolvedRows].sort((a, b) => a - b)).toEqual([0, 2])
    const selectedCols = selectedColumns(mapped, total)
    expect(selectedCols.size).toBe(64)
    for (let i = 0; i < total; i++) expect(selectedCols.has(i)).toBe(i % 2 === 0)

    // mapSelectionToDisplay coalesces the 64 expanded descriptor fragments on row 0 back into a single contiguous block and keeps block 2.
    const roundTripped = mapSelectionToDisplay(mapped, view)
    expect(roundTripped).toEqual(drawn)

    // Also verify a second block selecting a 65th distinct visible column in a 129-column grid survives in descriptor space.
    const view129 = buildColumnViewLayout(129, { pinned: [], hidden: Array.from({ length: 64 }, (_, i) => i * 2 + 1) })
    const drawn129: GridSelection = {
      entry: 'e1',
      active: { row: 2, column: 64 },
      blocks: [
        { kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 63 } },
        { kind: 'cells', anchor: { row: 2, column: 64 }, focus: { row: 2, column: 64 } }
      ]
    }
    const mapped129 = mapSelectionToDescriptor(drawn129, view129)
    expect(mapped129.blocks).toHaveLength(65)
    expect(selectedColumns(mapped129, 129).has(128)).toBe(true)

    // Verify ResultsService.keepSelectedRows() keeps BOTH row 0 and row 2 (via drawnSelection and via fallback descriptor selection),
    // and Copy copies both parts cleanly.
    const f = workbenchFixture()
    cleanup.add(f.dispose)
    const tab = f.documents.create('keep-two-blocks.sql', 'SELECT 1', 'master')
    const set = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 5, rowsStored: 5, rowsAvailable: 5 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })
    const entry = f.results.getSnapshot()[tab.id].sets[0]
    const key = entry.key
    f.results.setColumnLayout(tab.id, key, { pinned: [], hidden: hiddenEven })

    const drawnForEntry: GridSelection = { ...drawn, entry: key }
    const state = f.results.gridState(tab.id, key)
    state.drawnSelection = drawnForEntry
    state.selection = mapSelectionToDescriptor(drawnForEntry, view)

    const sortSpy = vi.spyOn(entry.handle, 'sort').mockImplementation(async () => ({
      ...entry.handle,
      viewId: 1,
      base: entry.handle,
      keys: [],
      filters: [{ op: 'keepRows', rows: [0, 2] }],
      rows: 2,
      baseRows: 5,
      complete: true,
      approximate: false,
      close: async () => {}
    }))
    expect(f.results.canKeepSelectedRows(tab.id, key)).toBe(true)
    expect(f.results.keepSelectedRows(tab.id, key)).toBe(true)
    expect(sortSpy).toHaveBeenCalledTimes(1)
    expect(sortSpy).toHaveBeenLastCalledWith([], {
      filters: [{ op: 'keepRows', cells: { ranges: [[0, 1], [2, 1]] } }],
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function)
    })
    await Promise.resolve()
    await Promise.resolve()

    // Copy with drawnSelection copies both row 0 (64 visible columns) and row 2 (1 visible column).
    const copySpy = vi.spyOn(f.api, 'copyResults')
    const copyErr = await f.results.copy(tab.id, key, false)
    expect(copyErr).toBeUndefined()
    expect(copySpy).toHaveBeenCalledTimes(1)
    expect(copySpy.mock.calls[0][0].parts).toHaveLength(2)
    expect(copySpy.mock.calls[0][0].parts[0].rows).toEqual([[0, 0]])
    expect(copySpy.mock.calls[0][0].parts[0].columns).toHaveLength(64)
    expect(copySpy.mock.calls[0][0].parts[1]).toEqual({ rows: [[2, 2]], columns: [[0, 0]] })

    // Even if drawnSelection is cleared, keepSelectedRows AND copy still preserve both rows cleanly.
    sortSpy.mockClear()
    state.drawnSelection = undefined
    expect(f.results.keepSelectedRows(tab.id, key)).toBe(true)
    expect(sortSpy).toHaveBeenCalledTimes(1)
    expect(sortSpy).toHaveBeenLastCalledWith([], {
      filters: [{ op: 'keepRows', cells: { ranges: [[0, 1], [2, 1]] } }],
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function)
    })
    await Promise.resolve()
    await Promise.resolve()

    // H2: copy() without drawnSelection routes through mapSelectionToDisplay + copyPlanForLayout and copies identically.
    copySpy.mockClear()
    const fallbackCopyErr = await f.results.copy(tab.id, key, false)
    expect(fallbackCopyErr).toBeUndefined()
    expect(copySpy).toHaveBeenCalledTimes(1)
    expect(copySpy.mock.calls[0][0].parts).toHaveLength(2)
    expect(copySpy.mock.calls[0][0].parts[0].rows).toEqual([[0, 0]])
    expect(copySpy.mock.calls[0][0].parts[0].columns).toHaveLength(64)
    expect(copySpy.mock.calls[0][0].parts[1]).toEqual({ rows: [[2, 2]], columns: [[0, 0]] })

    // M1: describeSelection without drawnSelection announces the 2 logical display ranges (65 cells), not 65 fragments.
    const announced = mapSelectionToDisplay(state.selection!, view)
    expect(describeSelection(announced, 5, view.visibleCount)).toBe('2 ranges selected, 65 cells')

    // H3: Transposed mode Copy and SelectionSummary both coalesce row-0 fragments into 2 CopyParts cleanly.
    expect(f.results.setOrientation(tab.id, key, { transposed: true })).toBe(true)
    expect(hasTransposedOverlappingCopyBlocks(state.selection!, total, 5)).toBe(false)
    const transposedParts = transposedCopyPlan(state.selection!, total)
    expect(transposedParts).toHaveLength(2)
    expect(transposedParts[0].rows).toEqual([[0, 0]])
    expect(transposedParts[0].columns).toHaveLength(64)
    expect(transposedParts[1]).toEqual({ rows: [[2, 2]], columns: [[0, 0]] })
    const summaryPlan = buildSelectionPlan(transposedParts, 5, cols, true)
    expect(summaryPlan.totalCells).toBe(65)

    copySpy.mockClear()
    const transposedCopyErr = await f.results.copy(tab.id, key, false)
    expect(transposedCopyErr).toBeUndefined()
    expect(copySpy).toHaveBeenCalledTimes(1)
    expect(copySpy.mock.calls[0][0].transposed).toBe(true)
    expect(copySpy.mock.calls[0][0].parts).toHaveLength(2)

    // H1: resetColumnLayout and setColumnLayout are no-ops while transposed so the layout and selection stay intact.
    expect(f.results.resetColumnLayout(tab.id, key)).toBe(false)
    expect(f.results.setColumnLayout(tab.id, key, { pinned: [0], hidden: [] })).toBe(false)
    expect(f.results.columnLayout(tab.id, key).hidden).toEqual(hiddenEven)

    // Switch back to table mode (drawnSelection is cleared on orientation flip); unmounted setColumnLayout to default
    // must still fall back to mapSelectionToDisplay and collapse the 65-block expanded selection to 1 active-cell block.
    expect(f.results.setOrientation(tab.id, key, { transposed: false })).toBe(true)
    expect(state.drawnSelection).toBeUndefined()
    expect(f.results.resetColumnLayout(tab.id, key)).toBe(true)
    expect(state.drawnSelection).toBeUndefined()
    expect(state.selection?.blocks).toEqual([{ kind: 'cells', anchor: { row: 2, column: 0 }, focus: { row: 2, column: 0 } }])
  })

  it('preserves non-adjacent same-row blocks and selection order in mapSelectionToDisplay while coalescing reordered contiguous fragments', () => {
    const view = buildColumnViewLayout(8, { pinned: [2, 6], hidden: [1, 3, 5, 7] })
    // Display order: [2, 6, 0, 4] (4 visible columns).
    // Two distinct non-adjacent blocks on row 0 in reverse display order: display col 3 (desc 4), then display col 0 (desc 2).
    const nonAdjacent: GridSelection = {
      entry: 'e1',
      active: { row: 0, column: 0 },
      blocks: [
        { kind: 'cells', anchor: { row: 0, column: 3 }, focus: { row: 0, column: 3 } },
        { kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }
      ]
    }
    const mappedNonAdjacent = mapSelectionToDescriptor(nonAdjacent, view)
    expect(mapSelectionToDisplay(mappedNonAdjacent, view)).toEqual(nonAdjacent)

    // Contiguous drag across all 4 display columns [0..3] expands to 4 descriptor fragments [0, 2, 4, 6]
    // whose display positions are [2, 0, 3, 1], and coalesces back into a single [0..3] display block.
    const fullDrag: GridSelection = {
      entry: 'e1',
      active: { row: 0, column: 3 },
      blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 3 } }]
    }
    const mappedFull = mapSelectionToDescriptor(fullDrag, view)
    expect(mappedFull.blocks).toHaveLength(4)
    expect(mapSelectionToDisplay(mappedFull, view)).toEqual(fullDrag)
  })

  it('handles worst-case 4,096-column × 64-block expanded selections without O(K²) hangs (remapSelection, unionCells, overlap detection, filterTarget, GridView.swap)', async () => {
    const total = 4096
    const cols = Array.from({ length: total }, (_, i) => makeColumn(`c${i}`, 'int'))
    // Hide every odd column => 2,048 non-adjacent visible columns.
    const hiddenOdd = Array.from({ length: 2048 }, (_, i) => i * 2 + 1)
    const view = buildColumnViewLayout(total, { pinned: [], hidden: hiddenOdd })
    expect(view.visibleCount).toBe(2048)

    // 64 drawn blocks on 64 distinct rows, each spanning all 2,048 visible columns => 131,072 expanded descriptor blocks.
    const drawn: GridSelection = {
      entry: 'wide',
      active: { row: 63, column: 2047 },
      blocks: Array.from({ length: 64 }, (_, r) => ({
        kind: 'cells' as const,
        anchor: { row: r * 2, column: 0 },
        focus: { row: r * 2, column: 2047 }
      }))
    }
    const expanded = mapSelectionToDescriptor(drawn, view)
    expect(expanded.blocks).toHaveLength(64 * 2048)

    // C1: remapSelection deduplicates in O(K) instead of O(K²).
    const tRemap = cpuNow()
    const remapped = remapSelection(expanded, row => row, 200, total)
    const remapMs = cpuNow() - tRemap
    expect(remapped?.blocks).toHaveLength(64 * 2048)
    expect(remapMs).toBeLessThan(2000)

    // C3: describeSelection / unionCells runs O(K log K) segment-tree sweep and returns exact cell count (64 × 2,048 = 131,072).
    const tUnion = cpuNow()
    const sentence = describeSelection(expanded, 200, total)
    const unionMs = cpuNow() - tUnion
    expect(sentence).toBe('131072 ranges selected, 131,072 cells')
    expect(unionMs).toBeLessThan(2000)

    // C2: hasOverlappingCopyBlocks handles 131,072 blocks (both disjoint and row-overlapping components) in O(K log K).
    const tOverlap = cpuNow()
    expect(hasOverlappingCopyBlocks(expanded, total, 200)).toBe(false)
    // Two row-overlapping groups that are strictly disjoint in columns (even cols on rows 0..4 vs odd cols on rows 2..6) => no overlap.
    const rowOverlapColDisjoint: GridSelection = {
      entry: 'wide',
      active: { row: 2, column: 1 },
      blocks: [
        ...Array.from({ length: 2048 }, (_, i) => ({ kind: 'cells' as const, anchor: { row: 0, column: i * 2 }, focus: { row: 4, column: i * 2 } })),
        ...Array.from({ length: 2048 }, (_, i) => ({ kind: 'cells' as const, anchor: { row: 2, column: i * 2 + 1 }, focus: { row: 6, column: i * 2 + 1 } }))
      ]
    }
    expect(hasOverlappingCopyBlocks(rowOverlapColDisjoint, total, 200)).toBe(false)
    // Add an overlapping block on rows 0..2, col 0..2 so the row-overlapping component sweep detects overlap too.
    const withOverlap: GridSelection = {
      ...expanded,
      blocks: [...expanded.blocks, { kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 2, column: 2 } }]
    }
    expect(hasOverlappingCopyBlocks(withOverlap, total, 200)).toBe(true)
    const overlapMs = cpuNow() - tOverlap
    expect(overlapMs).toBeLessThan(2000)

    // C1: GridView.swap() remaps drawnSelection (<= 64 blocks) and re-derives state.selection cleanly.
    const cols127 = Array.from({ length: 127 }, (_, i) => makeColumn(`c${i + 1}`, 'int'))
    const hiddenEven127 = Array.from({ length: 63 }, (_, i) => i * 2 + 1)
    const view127 = buildColumnViewLayout(127, { pinned: [], hidden: hiddenEven127 })
    const swapDrawn: GridSelection = {
      entry: 'e1',
      active: { row: 2, column: 0 },
      blocks: [
        { kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 63 } },
        { kind: 'cells', anchor: { row: 2, column: 0 }, focus: { row: 2, column: 0 } }
      ]
    }
    const swapState: GridViewState = {
      topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true,
      widths: Float64Array.from(cols127.map(() => 80)),
      columnLayout: { pinned: [], hidden: hiddenEven127 },
      drawnSelection: swapDrawn,
      selection: mapSelectionToDescriptor(swapDrawn, view127)
    }
    const mountedSwap = mountGrid({ rows: 5, columns: cols127, state: swapState })
    await mountedSwap.frame()
    mountedSwap.view.swap(makeSource(5, cols127), mountedSwap.desc, r => 4 - r)
    expect(swapState.drawnSelection?.blocks).toEqual([
      { kind: 'cells', anchor: { row: 4, column: 0 }, focus: { row: 4, column: 63 } },
      { kind: 'cells', anchor: { row: 2, column: 0 }, focus: { row: 2, column: 0 } }
    ])
    expect(swapState.selection?.blocks).toHaveLength(65)
    expect([...new Set(resolveBlocks(swapState.selection!, 5, 127).map(b => b.top))].sort((a, b) => a - b)).toEqual([2, 4])

    // M2: filterTarget short-circuits immediately once > maxFilters (16) columns are seen.
    const f = workbenchFixture()
    cleanup.add(f.dispose)
    const tab = f.documents.create('wide-perf.sql', 'SELECT 1', 'master')
    const set = resultDescriptor(1, { index: 0, columns: cols, rowsRead: 200, rowsStored: 200, rowsAvailable: 200 })
    f.results.begin(tab.id, 'q1')
    f.resultClient.emit('q1', { type: 'resultSet.opened', descriptor: set })
    await f.results.finish(tab.id, 'q1', { summary: summaryOf([set]) })
    const key = f.results.getSnapshot()[tab.id].sets[0].key
    f.results.setColumnLayout(tab.id, key, { pinned: [], hidden: hiddenOdd })
    const state = f.results.gridState(tab.id, key)
    state.drawnSelection = { ...drawn, entry: key }
    state.selection = { ...expanded, entry: key }

    const tFilter = cpuNow()
    expect(f.results.canFilterSelection(tab.id, key, 'in')).toBe(false)
    expect(cpuNow() - tFilter).toBeLessThan(500)

    // H1: uniform IPC guard refuses copying > 64 disjoint ranges even on default-layout copyPlanForLayout.
    expect(copyPlanForLayout(expanded, buildColumnViewLayout(total)).tooManyRanges).toBe(true)
    const copySpy = vi.spyOn(f.api, 'copyResults')
    expect(await f.results.copy(tab.id, key, false)).toMatch(/Too many disjoint visible columns/)
    expect(copySpy).not.toHaveBeenCalled()
  })
})

describe('ColumnPickerPopover while its query waits at its BigQuery cost prompt', () => {
  it('stays, set aside, through presses anywhere and the window losing focus, and closes on a press once answered', async () => {
    const columns: ResultColumn[] = [makeColumn('OrderId', 'int'), makeColumn('CustomerName', 'nvarchar(120)')]
    // .query-split-host > .query-split (inert while the query waits) > the Columns button, + the prompt's layer.
    const queryHost = document.body.appendChild(document.createElement('div'))
    queryHost.className = 'query-split-host'
    const split = queryHost.appendChild(document.createElement('div'))
    split.className = 'query-split'
    const anchor = split.appendChild(document.createElement('button'))
    const layer = queryHost.appendChild(document.createElement('div'))
    layer.className = 'document-prompt-layer'
    const run = layer.appendChild(document.createElement('button'))
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanup.add(() => { act(() => root.unmount()); host.remove(); queryHost.remove() })
    const onClose = vi.fn()
    await act(async () => {
      root.render(createElement(ColumnPickerPopover, {
        columns, layout: emptyColumnLayoutState, widths: [100, 160], viewportWidth: 900, rowHeader: 40, anchor,
        onToggleVisible: () => {}, onTogglePin: () => ({ ok: true }) as never, onMove: () => {}, onJump: () => {},
        onShowAll: () => {}, onUnpinAll: () => {}, onResetOrder: () => {}, onClose
      }))
    })
    split.inert = true
    act(() => { run.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    act(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    act(() => { window.dispatchEvent(new Event('blur')) })
    expect(onClose).not.toHaveBeenCalled()
    split.inert = false
    act(() => { document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })) })
    expect(onClose).toHaveBeenCalledWith(false)
  })

  it('follows its button when the layout moves under it (a sash, a group closing), as while its query waits', async () => {
    const observers: { callback: () => void; targets: Element[] }[] = []
    vi.stubGlobal('ResizeObserver', class { targets: Element[] = []; constructor(callback: () => void) { observers.push({ callback, targets: this.targets }) } observe(target: Element) { this.targets.push(target) } unobserve() {} disconnect() {} })
    cleanup.add(() => vi.unstubAllGlobals())
    const columns: ResultColumn[] = [makeColumn('OrderId', 'int')]
    const output = document.body.appendChild(document.createElement('section'))
    output.dataset.outputOwner = 't1'
    const anchor = output.appendChild(document.createElement('button'))
    let rect = new DOMRect(600, 40, 80, 20)
    anchor.getBoundingClientRect = () => rect
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    cleanup.add(() => { act(() => root.unmount()); host.remove(); output.remove() })
    await act(async () => {
      root.render(createElement(ColumnPickerPopover, {
        columns, layout: emptyColumnLayoutState, widths: [100], viewportWidth: 900, rowHeader: 40, anchor,
        onToggleVisible: () => {}, onTogglePin: () => ({ ok: true }) as never, onMove: () => {}, onJump: () => {},
        onShowAll: () => {}, onUnpinAll: () => {}, onResetOrder: () => {}, onClose: () => {}
      }))
    })
    const popover = host.ownerDocument.querySelector<HTMLElement>('[role="dialog"]')!
    expect(popover.style.top).toBe('64px')
    // Its output moves down 200 px without the window resizing: it is placed again below its button.
    rect = new DOMRect(600, 240, 80, 20)
    const watching = observers.find(observer => observer.targets.includes(output))!
    expect(watching).toBeDefined()
    act(() => watching.callback())
    expect(popover.style.top).toBe('264px')
  })
})
