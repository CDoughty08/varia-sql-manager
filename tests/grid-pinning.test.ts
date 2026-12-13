// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { ResultColumn, ResultDescriptor } from '../src/shared/contracts'
import {
  buildColumnViewLayout, canPinColumn, copyPlanForLayout, effectivePinnedCount, emptyColumnLayoutState,
  hideColumn, isDefaultColumnLayout, jumpToColumn, MappedColumnAxis, mapSelectionToDisplay, MAX_PINNED_COLUMNS, MAX_PINNED_WIDTH_RATIO,
  moveColumn, pinColumn, pinColumnsUpTo, resetColumnLayout, resetColumnOrder, selectedDescriptorColumns,
  showAllColumns, toggleColumnVisibility, unpinAllColumns, unpinColumn, type ColumnLayoutState
} from '../src/renderer/src/grid/column-layout'
import { isHiddenColumn, visibleColumnCount } from '../src/renderer/src/grid/hidden-columns'
import ColumnPickerPopover, { columnPickerSummary, filterPickerColumns } from '../src/renderer/src/grid/ColumnPickerPopover'
import { GridView } from '../src/renderer/src/grid/GridView'
import { ColumnLayout } from '../src/renderer/src/grid/layout'
import { ensureVisible } from '../src/renderer/src/grid/scroll'
import type { GridSelection } from '../src/renderer/src/grid/selection'
import type { ResultHandle, RowWindow, WindowOptions, WindowShape } from '../src/renderer/src/results/ResultClient'
import type { GridViewState } from '../src/renderer/src/results/ResultsService'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import ResultsToolbar from '../src/renderer/src/results/ResultsToolbar'
import { descriptor as resultDescriptor, summaryOf } from './fixtures/results'
import { workbenchFixture } from './fixtures/workbench'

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

function mountGrid(o: { rows: number; columns: readonly ResultColumn[]; widths?: readonly number[]; state?: GridViewState; clientWidth?: number; clientHeight?: number }) {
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
    root, scroller, handle, client: { windowsInFlight: 0 }, descriptor: desc, state, entry: 'e1',
    resultNumber: 1, resultCount: 1, platform: 'win32',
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
  return { root, scroller, state, view, frame, key, shown, onSelection, onCopy }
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

    // Starting a new query resets the per-entry column layout cleanly.
    f.results.begin(tab.id, 'q2')
    const set3 = resultDescriptor(3, { index: 0, columns: cols, rowsRead: 2, rowsStored: 2, rowsAvailable: 2 })
    f.resultClient.emit('q2', { type: 'resultSet.opened', descriptor: set3 })
    await f.results.finish(tab.id, 'q2', { summary: summaryOf([set3]) })
    const e3 = f.results.getSnapshot()[tab.id].sets[0].key
    expect(f.results.columnLayout(tab.id, e3)).toEqual(emptyColumnLayoutState)
  })
})

describe('ColumnPickerPopover and toolbar command routing', () => {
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
    const search = () => popover().querySelector<HTMLInputElement>('input[type="text"]')!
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
    expect(colsBtn().getAttribute('aria-label')).toBe('Columns')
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
      root, scroller, handle, client: { windowsInFlight: 0 }, descriptor: desc, state, entry: 'd1',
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
