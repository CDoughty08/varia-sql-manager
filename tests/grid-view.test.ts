// @vitest-environment happy-dom
import { heldReason } from '../src/renderer/src/results/operations'
import { describe, expect, it, vi } from 'vitest'
import type { ResultDescriptor } from '../src/shared/contracts'
import { gridAnchor, gridTarget } from '../src/renderer/src/grid/anchor'
import { GridView } from '../src/renderer/src/grid/GridView'
import { gridLimits } from '../src/renderer/src/grid/constants'
import { GridStats } from '../src/renderer/src/grid/stats'
import type { GridSelection } from '../src/renderer/src/grid/selection'
import { MenuTargetService, outputTarget } from '../src/renderer/src/menus/targets'
import { ResultError, type ResultHandle, type RowWindow, type WindowOptions, type WindowShape } from '../src/renderer/src/results/ResultClient'
import type { GridViewState } from '../src/renderer/src/results/ResultsService'
import type { CellCapLimits } from '../src/renderer/src/results/status'
import { FLAG_CAPPED, FLAG_NULL, FLAG_TRUNCATED } from '../src/renderer/src/results/worker-protocol'

// GridView itself over a stand-in result, in a scroller that reports a size (happy-dom lays nothing out): the seams
// between what it draws and the result's rows and columns. Each is the identity in a table; these checks hold them in
// place there, and tests/grid-orientation.test.ts where the transposed orientation turns them (docs/architecture.md, the
// grid bullet).

const column = (name: string, role?: 'xml') => ({ name, dataType: 'nvarchar', wire: 'text' as const, nullable: true, ...role ? { role } : {} })
/** A result of `rows` × `columns` whose cell (r, c) reads "r:c", answered from a cache keyed as ResultClient keys its windows. */
function source(rows: number, columns: number) {
  const cache = new Map<string, RowWindow>(), reads: { first: number; count: number; o: WindowOptions }[] = []
  const keyOf = (first: number, count: number, s: WindowShape) => `${first}:${count}:${s.colStart}:${s.colEnd}`
  const snapshot = { rowsRead: rows, rowsStored: rows, rowsAvailable: rows, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }
  const handle = {
    key: { generation: 1, resultId: 1 },
    columns: Array.from({ length: columns }, (_, index) => column('c' + index, index === 2 ? 'xml' : undefined)),
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    getWindow: async (first: number, count: number, s: WindowOptions = {}) => {
      reads.push({ first, count, o: s })
      // As the worker answers: never within the frame that asked.
      await Promise.resolve()
      const colStart = s.colStart ?? 0, colEnd = Math.min(columns, s.colEnd ?? columns), width = colEnd - colStart
      const held = Math.max(0, Math.min(count, rows - first))
      const window: RowWindow = { first, count: held, colStart, colEnd, text: Array.from({ length: held * width }, (_, index) => `${first + Math.floor(index / width)}:${colStart + index % width}`), flags: new Uint8Array(held * width) }
      cache.set(keyOf(first, count, { colStart, colEnd }), window)
      return window
    },
    peekWindow: (first: number, count: number, s: WindowShape = {}) => cache.get(keyOf(first, count, { colStart: s.colStart ?? 0, colEnd: Math.min(columns, s.colEnd ?? columns) })),
    prefetch: vi.fn(),
    measure: vi.fn(async (_first: number, _count: number, colStart: number, colEnd: number) => ({ rows: 1, widths: Uint16Array.from({ length: colEnd - colStart }, () => 6) })),
    rowBytes: vi.fn(async (first: number, count: number) => ({ first, bytes: Array.from({ length: Math.min(rows - first, count) }, () => 10), rowsAvailable: rows, estimated: [] })),
    profile: vi.fn(async () => ({ rows, complete: true, columns: [] }))
  }
  return { handle: handle as unknown as ResultHandle, reads }
}
const descriptor = (handle: ResultHandle): ResultDescriptor => ({ generation: 1, resultId: 1, index: 0, batchNumber: 1, iteration: 1, kind: 'rows', columns: [...handle.columns], rowsRead: 0, rowsStored: 0, rowsAvailable: 0, bytesStored: 0, truncatedCells: 0, state: 'complete', incomplete: false } as unknown as ResultDescriptor)
const cells = (a: [number, number], b: [number, number] = a): GridSelection => ({ entry: 'e1', active: { row: b[0], column: b[1] }, blocks: [{ kind: 'cells', anchor: { row: a[0], column: a[1] }, focus: { row: b[0], column: b[1] } }] })

function mount(o: { rows: number; columns: number; state?: GridViewState; widths?: readonly number[]; resultName?: string; resultNumber?: number; resultCount?: number; stats?: GridStats; on?: { root: HTMLElement; scroller: HTMLElement }; unsized?: boolean; visible?: boolean; rowSize?: boolean; transposed?: boolean; fillColumn?: number; pickedRows?: boolean; columnSelection?: boolean; growColumns?: boolean; headerTools?: 'sort' | 'filter' | 'both' | 'none'; unplaced?: readonly number[]; onWide?: ConstructorParameters<typeof GridView>[0]['onWide']; cellDecorator?: ConstructorParameters<typeof GridView>[0]['cellDecorator']; before?: (handle: ResultHandle) => void }) {
  const made = source(o.rows, o.columns)
  o.before?.(made.handle)
  // `on` builds this view on an earlier view's root and scroller, as a shell rebuilds its view (GridShell's mountKey).
  const root = o.on?.root ?? document.createElement('div'), scroller = o.on?.scroller ?? document.createElement('div')
  for (const [name, value] of Object.entries({ 'data-output-view': 'grid', 'data-tab-id': 'query', 'data-result-entry': 'e1', 'data-result-generation': '1', 'data-result-id': '1' })) root.setAttribute(name, value)
  root.append(scroller)
  document.body.append(root)
  if (!o.on) for (const [name, value] of [['clientWidth', 900], ['offsetWidth', 900], ['clientHeight', 300]] as const) Object.defineProperty(scroller, name, { value })
  const state: GridViewState = o.state ?? { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: !o.unsized, ...o.widths ? { widths: Float64Array.from(o.widths) } : {} }
  const onSelection = vi.fn(), onOpenValue = vi.fn(), onSort = vi.fn(), onFirstCell = vi.fn(), onFilter = vi.fn()
  const view = new GridView({
    root, scroller, handle: made.handle, descriptor: descriptor(made.handle), state, entry: 'e1', visible: o.visible, rowSize: o.rowSize, transposed: o.transposed, pickedRows: o.pickedRows, columnSelection: o.columnSelection, growColumns: o.growColumns, unplaced: o.unplaced, onWide: o.onWide, cellDecorator: o.cellDecorator, ...o.fillColumn === undefined ? {} : { fillColumn: o.fillColumn }, ...o.stats ? { stats: o.stats } : {}, resultNumber: o.resultNumber ?? 1, resultCount: o.resultCount ?? 1, ...o.resultName ? { resultName: o.resultName } : {}, platform: 'win32',
    onSelection, onFirstCell, onCopy: () => {}, onEscape: () => false, onStatus: () => {}, onError: error => { throw error }, onOpenValue,
    ...o.headerTools === 'none' || o.headerTools === 'filter' ? {} : { onSort },
    ...o.headerTools === 'none' || o.headerTools === 'sort' ? {} : { onFilter }
  })
  /** The reads answered and the frame after them painted. */
  const frame = async () => { await new Promise(done => setImmediate(done)); view.invalidate(); await new Promise(done => requestAnimationFrame(() => done(undefined))); await new Promise(done => setImmediate(done)) }
  const key = (name: string, init: KeyboardEventInit = {}) => view.key(new KeyboardEvent('keydown', { key: name, ...init }))
  const shown = <T extends Element = HTMLElement>(selector: string) => [...root.querySelectorAll<T>(selector)].filter(element => (element as unknown as HTMLElement).style.display !== 'none')
  const cellAt = (row: number, col: number) => root.querySelector<HTMLElement>(`[role="row"][aria-rowindex="${row + 2}"] > [role="gridcell"][aria-colindex="${col + 2}"]`)
  return { ...made, root, scroller, state, view, frame, key, shown, cellAt, onSelection, onFirstCell, onOpenValue, onSort, onFilter }
}

describe('a row read from memory', () => {
  it("gives the cells of the rows it has read at once, and nothing for a row it has not", async () => {
    const grid = mount({ rows: 1000, columns: 5 })
    expect(grid.view.peekRow(1, [0])).toBeUndefined()
    await grid.frame()
    const reads = grid.reads.length
    expect(grid.view.peekRow(1, [4, 0])).toEqual(['1:4', '1:0'])
    const shape = grid.reads[0]!, window = grid.handle.peekWindow(shape.first, shape.count, shape.o)!
    window.flags[1 * 5 + 2] = FLAG_NULL
    window.flags[1 * 5 + 3] = FLAG_CAPPED
    expect(grid.view.peekRow(1, [2])).toEqual([null])
    // A cell that came cut, and a row far below that no tile holds.
    expect([grid.view.peekRow(1, [0, 3]), grid.view.peekRow(900, [0])]).toEqual([undefined, undefined])
    expect(grid.reads).toHaveLength(reads)
    grid.view.dispose()
  })
})

describe('a grid whose rows are what commands act on', () => {
  it('selects nothing until a row is picked, and the first arrow picks the first row in view', async () => {
    const grid = mount({ rows: 5, columns: 3, pickedRows: true }), plain = mount({ rows: 5, columns: 3 })
    await grid.frame(); await plain.frame()
    expect(plain.view.currentSelection()?.active).toEqual({ row: 0, column: 0 })
    expect(grid.view.currentSelection()).toBeUndefined()
    // A menu from the keyboard opens below the header while no row is picked, then below the picked row's cell.
    expect(gridAnchor(grid.root)!.contains(grid.shown('[role="columnheader"]')[0]!)).toBe(true)
    grid.key('ArrowDown')
    expect(grid.view.currentSelection()?.active).toEqual({ row: 0, column: 0 })
    grid.key('ArrowDown')
    expect(grid.view.currentSelection()?.active).toEqual({ row: 1, column: 0 })
    expect(gridAnchor(grid.root)).toBe(grid.cellAt(1, 0))
    // A filter that leaves the picked row out leaves nothing picked, and reports it.
    grid.onSelection.mockClear()
    const next = source(2, 3)
    grid.view.swap(next.handle, descriptor(next.handle), () => -1)
    await grid.frame()
    expect(grid.view.currentSelection()).toBeUndefined()
    expect(grid.onSelection).toHaveBeenLastCalledWith(undefined)
    grid.view.dispose(); plain.view.dispose()
  })

  it('shows no current cell after its owner cleared the selection, until a key or a press selects', async () => {
    const grid = mount({ rows: 5, columns: 3 })
    await grid.frame()
    grid.key('ArrowDown')
    grid.view.clearSelection()
    expect(grid.onSelection).toHaveBeenLastCalledWith(undefined)
    await grid.frame()
    expect([grid.view.currentSelection(), grid.root.querySelector('[role="gridcell"][aria-selected="true"]')]).toEqual([undefined, null])
    // Also with other rows, and none in between: the first cell stays for the user to choose.
    for (const rows of [0, 4]) { const next = source(rows, 3); grid.view.swap(next.handle, descriptor(next.handle), row => row); await grid.frame() }
    expect(grid.view.currentSelection()).toBeUndefined()
    grid.key('ArrowDown')
    expect(grid.view.currentSelection()?.active).toEqual({ row: 0, column: 0 })
    grid.view.dispose()
  })

  it("picks no row from a column's header, Ctrl+Space or a menu on the corner when columnSelection is false, where another grid selects the column or everything", async () => {
    const grid = mount({ rows: 5, columns: 3, pickedRows: true, columnSelection: false }), plain = mount({ rows: 5, columns: 3 })
    await grid.frame(); await plain.frame()
    const press = (on: typeof grid, x: number, y: number, button = 0, shiftKey = false) => {
      const target = on.scroller, at = { bubbles: true, cancelable: true, button, clientX: x, clientY: y, shiftKey, pointerId: 1 }
      target.dispatchEvent(new PointerEvent('pointerdown', at)); target.dispatchEvent(new PointerEvent('pointerup', at))
      return on.view.currentSelection()
    }
    const header: [number, number] = [120, 6], cell: [number, number] = [120, 60], corner: [number, number] = [6, 6]
    expect(press(plain, ...header, 2)?.blocks).toMatchObject([{ kind: 'columns' }])
    expect(press(grid, ...header, 2)).toBeUndefined()
    expect(press(grid, ...header)).toBeUndefined()
    expect(press(grid, ...corner, 2)).toBeUndefined()
    // The key for a whole column is still the grid's, so nothing else acts on it.
    const column = (on: typeof grid) => { expect(on.key(' ', { code: 'Space', ctrlKey: true })).toBe(true); return on.view.currentSelection() }
    expect(column(plain)?.blocks).toMatchObject([{ kind: 'columns' }])
    expect(column(grid)).toBeUndefined()
    grid.view.selectColumn(1)
    expect(grid.view.currentSelection()).toBeUndefined()
    // The rows picked before stay picked, with or without Shift.
    const picked = press(grid, ...cell)
    expect(picked?.active).toBeDefined()
    expect(press(grid, ...header, 2)).toEqual(picked)
    expect(press(grid, ...header, 0, true)).toEqual(picked)
    expect(column(grid)).toEqual(picked)
    // The corner still picks every row on a press, as Select All does.
    expect(press(grid, ...corner)).not.toEqual(picked)
    grid.view.dispose(); plain.view.dispose()
  })

  it.each([[false, [['rows', 1, 5]]], [true, [['all', 1, 1]]]] as const)('swaps Select All with columnSelection %s: narrowed to its rows for bulk commands, else whole', async (columnSelection, blocks) => {
    const grid = mount({ rows: 5, columns: 3, pickedRows: true, columnSelection })
    await grid.frame()
    grid.view.selectAll()
    // A new row comes in first; it was not picked.
    const next = source(6, 3)
    grid.view.swap(next.handle, descriptor(next.handle), row => row + 1)
    expect(grid.view.currentSelection()?.blocks.map(block => [block.kind, block.anchor.row, block.focus.row])).toEqual(blocks)
    grid.view.dispose()
  })

  it('allows column selection from headers and Ctrl+Space when pickedRows is on and columnSelection is not disabled', async () => {
    const grid = mount({ rows: 5, columns: 3, pickedRows: true })
    await grid.frame()
    const press = (x: number, y: number, button = 0, shiftKey = false) => {
      const target = grid.scroller, at = { bubbles: true, cancelable: true, button, clientX: x, clientY: y, shiftKey, pointerId: 1 }
      target.dispatchEvent(new PointerEvent('pointerdown', at)); target.dispatchEvent(new PointerEvent('pointerup', at))
      return grid.view.currentSelection()
    }
    const header0: [number, number] = [120, 6], header1: [number, number] = [220, 6], header2: [number, number] = [320, 6], cell: [number, number] = [120, 60], corner: [number, number] = [6, 6]
    // Nothing is selected on arrival, and a right-click on the corner still picks nothing.
    expect(grid.view.currentSelection()).toBeUndefined()
    expect(press(...corner, 2)).toBeUndefined()
    // Right-clicking an unselected header selects that column for its context menu.
    expect(press(...header2, 2)?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 2 }, focus: { column: 2 } }])
    // A header press selects that whole column, Shift+header extends across columns, and right-clicking inside keeps it.
    expect(press(...header0)?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 0 }, focus: { column: 0 } }])
    expect(press(...header1, 0, true)?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 0 }, focus: { column: 1 } }])
    expect(press(...header1, 2)?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 0 }, focus: { column: 1 } }])
    // Picking a cell and pressing Ctrl+Space selects that cell's whole column while keeping the active row.
    const picked = press(...cell)
    expect(picked?.blocks).toMatchObject([{ kind: 'cells' }])
    expect(grid.key(' ', { code: 'Space', ctrlKey: true })).toBe(true)
    expect(grid.view.currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: picked!.active.column }, focus: { column: picked!.active.column } }])
    expect(grid.view.currentSelection()?.active).toEqual(picked!.active)
    // A swap that removes a picked single cell still clears the selection instead of jumping to a neighbour.
    press(...cell)
    const next = source(3, 3)
    grid.view.swap(next.handle, descriptor(next.handle), () => -1)
    await grid.frame()
    expect(grid.view.currentSelection()).toBeUndefined()
    // On an empty (0-row) pickedRows grid, header/corner presses, selectAll and selectColumn never store a phantom selection,
    // while header sort buttons, funnel buttons and column resizing still work.
    const empty = source(0, 3)
    grid.view.swap(empty.handle, descriptor(empty.handle), () => -1)
    await grid.frame()
    expect(press(...header0)).toBeUndefined()
    expect(press(...corner)).toBeUndefined()
    grid.view.selectAll()
    grid.view.selectColumn(1)
    expect(grid.view.currentSelection()).toBeUndefined()
    const sortButton = grid.root.querySelector<HTMLElement>('.rg-cs')!
    sortButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: 6, pointerId: 1 }))
    expect(grid.onSort).toHaveBeenCalledWith(0, false)
    const funnelButton = grid.root.querySelector<HTMLElement>('.rg-cf')!
    funnelButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 120, clientY: 6, pointerId: 1 }))
    expect(grid.onFilter).toHaveBeenCalledWith(0, expect.anything())
    const widthBefore = grid.state.widths![0]!
    const borderX = parseFloat(grid.root.style.getPropertyValue('--rg-rhw')) + widthBefore
    grid.scroller.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: borderX, clientY: 6, pointerId: 2 }))
    grid.scroller.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, button: 0, clientX: borderX + 40, clientY: 6, pointerId: 2 }))
    await grid.frame()
    grid.scroller.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: borderX + 40, clientY: 6, pointerId: 2 }))
    expect(grid.state.widths![0]).toBeGreaterThan(widthBefore)
    expect(grid.view.currentSelection()).toBeUndefined()
    grid.view.dispose()
  })

  it('widens a column when rows come with longer values, never narrows one, and leaves a width the user set', async () => {
    const grid = mount({ rows: 0, columns: 3, unsized: true, growColumns: true })
    const show = async (rows: number, chars: number) => {
      const next = source(rows, 3)
      vi.mocked(next.handle.measure).mockImplementation(async (_first, count, colStart, colEnd) => ({ rows: count, widths: Uint16Array.from({ length: colEnd - colStart }, () => chars) }))
      grid.view.swap(next.handle, descriptor(next.handle), row => row)
      await grid.frame(); await grid.frame()
      return [...grid.state.widths!]
    }
    const narrow = await show(1, 6)
    grid.state.userSized = new Set([1])
    const wide = await show(2, 20)
    expect(wide[0]).toBeGreaterThan(narrow[0]!)
    expect(wide[1]).toBe(narrow[1])
    expect(await show(3, 6)).toEqual(wide)
    // A new revision is measured whatever its number of rows: as many with a longer status, then fewer with a longer name.
    const longer = await show(3, 30)
    expect(longer[0]).toBeGreaterThan(wide[0]!)
    expect(longer[1]).toBe(narrow[1])
    expect((await show(2, 40))[0]).toBeGreaterThan(longer[0]!)
    expect(grid.root.hasAttribute('data-grow-columns')).toBe(true)
    grid.view.dispose()
  })

  it('widens a column also after a full results port, for a badge before the value, and as the width a filled column keeps', async () => {
    const root = document.createElement('div'), scroller = document.createElement('div')
    let width = 900
    Object.defineProperties(scroller, { clientWidth: { get: () => width }, offsetWidth: { get: () => width }, clientHeight: { value: 300 } })
    const grid = mount({ rows: 0, columns: 3, unsized: true, growColumns: true, fillColumn: 2, on: { root, scroller }, cellDecorator: (row, column) => row === 1 && column === 1 ? { dotColor: 'red', badgeText: 'PRODUCTION' } : undefined })
    const show = (rows: number, chars: number, refusals = 0) => {
      const next = source(rows, 3)
      vi.mocked(next.handle.measure).mockImplementation(async (_first, count, colStart, colEnd) => {
        if (refusals-- > 0) throw new ResultError('TOO_MANY_REQUESTS', 'busy')
        return { rows: count, widths: Uint16Array.from({ length: colEnd - colStart }, () => chars) }
      })
      grid.view.swap(next.handle, descriptor(next.handle), row => row)
      return next
    }
    const drawn = async () => { await grid.frame(); await grid.frame(); return [...grid.state.widths!] }
    show(1, 20)
    const first = await drawn()
    // The new row's values are as long, but one has a badge before it.
    show(2, 20)
    const badged = await drawn()
    expect(badged[0]).toBe(first[0])
    expect(badged[1]).toBeGreaterThan(first[1]!)
    // Refused once, the longer values are measured again rather than taken as measured.
    const busy = show(3, 40, 1)
    expect((await drawn())[0]).toBe(badged[0])
    await vi.waitFor(async () => expect((await drawn())[0]).toBeGreaterThan(badged[0]!))
    expect(busy.handle.measure).toHaveBeenCalledTimes(2)
    // A narrower pane takes the filled column's spare room back, down to what the longer values ask for.
    width = 200
    const narrow = await drawn()
    expect(narrow[2]).toBe(narrow[0])
    grid.view.dispose(); root.remove()
  })

  it('goes back to the last rows when a view that had to move up for being taller is shorter again, unless it was used meanwhile', async () => {
    // A scroller that keeps its offset within its content, and says it moved, as Chromium does.
    const scrolling = (size: { height: number }) => {
      const root = document.createElement('div'), scroller = document.createElement('div')
      let held = 0
      const most = () => Math.max(0, (parseFloat(scroller.querySelector<HTMLElement>('.rg-spacer')?.style.height ?? '') || 0) - size.height)
      const settle = (to: number) => { const next = Math.min(Math.max(0, to), most()); if (next !== held) { held = next; scroller.dispatchEvent(new Event('scroll')) } }
      Object.defineProperties(scroller, { clientWidth: { value: 900 }, offsetWidth: { value: 900 }, clientHeight: { get: () => size.height }, scrollTop: { get: () => held, set: settle } })
      return { root, scroller, resize: (to: number) => { size.height = to; settle(held) } }
    }
    const whole = (row: number, grid: { state: GridViewState }, height: number) => { const top = row * gridLimits.rowHeight - grid.state.virtualTop; return top >= 0 && top + gridLimits.rowHeight <= height - gridLimits.headerHeight }
    const rows = 5_000, last = rows - 1
    const first = scrolling({ height: 208 }), grid = mount({ rows, columns: 3, on: first })
    await grid.frame()
    grid.key('End', { ctrlKey: true })
    await grid.frame()
    const end = grid.state.virtualTop
    expect(whole(last, grid, 208)).toBe(true)
    // Taller, then the size it had: while it stays mounted (the output moved to the right and back).
    first.resize(675)
    await grid.frame()
    expect(grid.state.virtualTop).toBeLessThan(end)
    // A little shorter as the Messages section opens there, with the browser bringing the focused last row back into view.
    first.resize(647)
    first.scroller.scrollTop = Number.MAX_SAFE_INTEGER
    await grid.frame()
    first.resize(208)
    await grid.frame()
    expect(grid.state.virtualTop).toBe(end)
    grid.view.dispose(); first.root.remove()
    // Mounted again, taller for its first frame, before the Messages section under it opens.
    const second = scrolling({ height: 280 }), again = mount({ rows, columns: 3, on: second, state: grid.state })
    await again.frame()
    expect(again.state.virtualTop).toBe(end - 72)
    second.resize(208)
    await again.frame()
    expect(again.state.virtualTop).toBe(end)
    expect(whole(last, again, 208)).toBe(true)
    // Scrolled while it was taller, it stays where it was scrolled to.
    second.resize(280)
    await again.frame()
    second.scroller.scrollTop = 5_000
    await again.frame()
    second.resize(208)
    await again.frame()
    expect(again.state.virtualTop).toBe(5_000)
    // Another row chosen while it was taller stays in view.
    again.key('End', { ctrlKey: true })
    await again.frame()
    second.resize(675)
    await again.frame()
    const top = again.state.virtualTop, row = Math.ceil(top / gridLimits.rowHeight)
    again.state.selection = cells([row, 0])
    await again.frame()
    second.resize(208)
    await again.frame()
    expect(again.state.virtualTop).toBe(top)
    again.view.dispose(); second.root.remove()
  })

  it('scrolls the stack around it to the row a key moves to, and to the header with the first row', async () => {
    // The stack shows 100 px of a grid that is 300 px tall, so none of its own rows need it to scroll.
    const stack = document.createElement('div'), root = document.createElement('div'), scroller = document.createElement('div')
    stack.style.overflowY = 'auto'
    document.body.append(stack)
    for (const [name, value] of [['clientHeight', 100], ['scrollHeight', 300]] as const) Object.defineProperty(stack, name, { value })
    for (const [name, value] of [['clientWidth', 900], ['offsetWidth', 900], ['clientHeight', 300]] as const) Object.defineProperty(scroller, name, { value })
    const box = (top: number, height: number) => new DOMRect(0, top, 900, height)
    const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this === stack) return box(0, 100)
      const row = this.closest('[aria-rowindex]')
      return row && root.contains(row) ? box(gridLimits.headerHeight + (Number(row.getAttribute('aria-rowindex')) - 2) * gridLimits.rowHeight - stack.scrollTop, gridLimits.rowHeight) : box(-stack.scrollTop, 300)
    })
    const grid = mount({ rows: 12, columns: 3, on: { root, scroller } })
    stack.append(root)
    const settle = async () => { await grid.frame(); await grid.frame() }
    try {
      await settle()
      const down = async (times: number) => { for (let at = 0; at < times; at++) { grid.key('ArrowDown'); await settle() } }
      await down(2)
      expect(stack.scrollTop).toBe(0)
      // The fourth row ends at 102 px, the sixth at 142.
      await down(1)
      expect(stack.scrollTop).toBe(2)
      await down(2)
      expect(stack.scrollTop).toBe(42)
      grid.key('Home', { ctrlKey: true })
      await settle()
      expect(stack.scrollTop).toBe(0)
      // An ancestor that only clips is not scrolled.
      stack.style.overflowY = 'hidden'
      await down(6)
      expect(stack.scrollTop).toBe(0)
    } finally { rects.mockRestore(); grid.view.dispose(); stack.remove() }
  })

  it('keeps the picked row in view while a form takes the lower rows, and goes back to where the list was once it closes', async () => {
    const root = document.createElement('div'), scroller = document.createElement('div')
    let height = 300
    Object.defineProperties(scroller, { clientWidth: { value: 900 }, offsetWidth: { value: 900 }, clientHeight: { get: () => height } })
    const grid = mount({ rows: 100, columns: 3, pickedRows: true, on: { root, scroller } })
    const whole = (row: number) => { const top = row * gridLimits.rowHeight - grid.state.virtualTop; return top >= 0 && top + gridLimits.rowHeight <= height - gridLimits.headerHeight }
    const sized = async (to: number) => { height = to; await grid.frame() }
    await grid.frame()
    grid.key('ArrowDown')
    for (let row = 0; row < 11; row++) grid.key('ArrowDown')
    await grid.frame()
    expect(grid.view.currentSelection()?.active.row).toBe(11)
    const before = grid.state.virtualTop
    expect(whole(11)).toBe(true)
    // The form opens, then takes more room as its own list arrives.
    for (const open of [180, 120]) { await sized(open); expect(whole(11), `${open} px`).toBe(true) }
    expect(grid.state.virtualTop).toBeGreaterThan(before)
    await sized(300)
    expect(grid.state.virtualTop).toBe(before)
    // A row that stays in view moves nothing, and a list scrolled meanwhile stays where it was scrolled to.
    grid.key('Home', { ctrlKey: true })
    await grid.frame()
    await sized(120)
    expect(grid.state.virtualTop).toBe(0)
    await sized(300)
    for (let row = 0; row < 11; row++) grid.key('ArrowDown')
    await grid.frame()
    await sized(120)
    grid.key('PageDown')
    await grid.frame()
    const scrolled = grid.state.virtualTop, picked = grid.view.currentSelection()!.active.row
    expect(scrolled).toBeGreaterThan(before)
    await sized(300)
    expect(grid.state.virtualTop).toBe(scrolled)
    expect(whole(picked)).toBe(true)
    grid.view.dispose(); root.remove()
  })

  it("gives one column the room the others leave, never less than its values ask for, until the user sizes it", async () => {
    const root = document.createElement('div'), scroller = document.createElement('div')
    let width = 900
    Object.defineProperties(scroller, { clientWidth: { get: () => width }, offsetWidth: { get: () => width }, clientHeight: { value: 300 } })
    const grid = mount({ rows: 3, columns: 3, widths: [100, 120, 80], fillColumn: 1, on: { root, scroller } })
    const spacer = () => parseFloat(scroller.querySelector<HTMLElement>('.rg-spacer')!.style.width)
    await grid.frame()
    const wide = [...grid.state.widths!]
    expect([wide[0], wide[2]]).toEqual([100, 80])
    expect(wide[1]).toBeGreaterThan(600)
    expect(spacer()).toBe(900)
    // A narrower pane takes the room back, down to what its values ask for.
    width = 700
    await grid.frame()
    expect(spacer()).toBe(700)
    width = 200
    await grid.frame()
    expect([...grid.state.widths!]).toEqual([100, 120, 80])
    grid.state.userSized = new Set([1])
    width = 900
    await grid.frame()
    expect([...grid.state.widths!]).toEqual([100, 120, 80])
    grid.view.dispose(); root.remove()
  })
})

describe('the grid\'s seams', () => {
  it.each(['sort', 'filter', 'both', 'none'] as const)('reserves header room only for automatic widths with tools (%s)', async headerTools => {
    const grid = mount({ rows: 5, columns: 1, headerTools, before: handle => { Object.assign(handle.columns[0], { name: 'id', dataType: 'bit' }) } })
    try {
      // The type hint and then the first rows are both too short to make room for the buttons on their own.
      const tools = headerTools !== 'none'
      expect(grid.state.widths![0]).toBe(tools ? 64 : 51)
      await grid.frame(); await grid.frame()
      expect(grid.state.measured![0]).toBe(tools ? 64 : 57)
      const narrow = () => grid.shown('.rg-ch')[0]!.classList.contains('narrow')
      expect(narrow()).toBe(false)
      grid.view.fitColumn(0)
      await grid.frame()
      expect(grid.state.widths![0]).toBe(57)
      expect(narrow()).toBe(tools)
    } finally { grid.view.dispose(); grid.root.remove() }
  })

  it('sizes as new only the widths a rebuilt Pivot could not carry (NaN), keeping the rest', () => {
    const fresh = mount({ rows: 5, columns: 3 })
    const initial = [...fresh.state.widths!]
    fresh.view.dispose()
    const rebuilt = mount({ rows: 5, columns: 3, widths: [Number.NaN, 250, Number.NaN] })
    expect([...rebuilt.state.widths!]).toEqual([initial[0], 250, initial[2]])
    expect(rebuilt.state.sized).toBe(true)
    rebuilt.view.dispose()
  })

  it('limits row slots to the result during a transiently oversized popout layout', async () => {
    const root = document.createElement('div'), scroller = document.createElement('div')
    let height = 4463
    Object.defineProperties(scroller, { clientHeight: { get: () => height }, clientWidth: { value: 419 }, offsetWidth: { value: 419 } })
    const grid = mount({ rows: 50, columns: 8, on: { root, scroller } })
    try {
      // One extra slot keeps an offscreen active row accessible.
      expect(scroller.querySelectorAll('.rg-row').length).toBeLessThanOrEqual(51)
      await grid.frame()
      expect(grid.cellAt(49, 0)?.textContent).toBe('49:0')
      height = 267
      await grid.frame()
      expect(grid.cellAt(0, 0)?.textContent).toBe('0:0')
      expect(scroller.querySelectorAll('.rg-row').length).toBeLessThan(51)
    } finally { grid.view.dispose(); root.remove() }
  })

  it('restores the bottom right pixel after both scrollbars reclaim space on remount', async () => {
    const root = document.createElement('div'), scroller = document.createElement('div')
    // The browser reserves each scrollbar only once the spacer overflows on that axis.
    const extent = (axis: 'width' | 'height') => parseFloat(scroller.querySelector<HTMLElement>('.rg-spacer')?.style[axis] ?? '') || 0
    let height = 274
    Object.defineProperties(scroller, {
      offsetWidth: { value: 900 },
      clientWidth: { get: () => extent('height') > height ? 892 : 900 },
      clientHeight: { get: () => extent('width') > 900 ? height - 8 : height }
    })
    // Only the row header pushes these columns past the 900 px viewport.
    const options = { rows: 20, columns: 4, widths: [220, 220, 220, 220], on: { root, scroller } }
    const first = mount(options)
    await first.frame()
    const top = extent('height') - scroller.clientHeight, left = extent('width') - scroller.clientWidth
    expect(Math.min(top, left)).toBeGreaterThan(8)
    first.view.dispose()
    const state = { ...first.state, topRow: Math.floor(top / gridLimits.rowHeight), virtualTop: top, scrollLeft: left }
    const restored = mount({ ...options, state })
    await restored.frame()
    expect([scroller.scrollTop, scroller.scrollLeft]).toEqual([top, left])
    expect([state.virtualTop, state.scrollLeft]).toEqual([top, left])
    restored.view.dispose()

    height += 50
    const taller = mount({ ...options, state })
    await taller.frame()
    expect(state.virtualTop).toBe(top - 50)
    expect(scroller.scrollTop).toBe(top - 50)
    taller.view.dispose()
  })

  it('reads tiles of 128 rows by 32 columns and shows each cell from its own row and column', async () => {
    const grid = mount({ rows: 500, columns: 40 })
    expect(grid.reads.every(read => read.count === 128 && read.o.colStart! % 32 === 0)).toBe(true)
    expect(grid.reads[0]).toMatchObject({ first: 0, o: { colStart: 0, colEnd: 32 } })
    expect(grid.cellAt(3, 1)!.className).toContain('is-load')
    await grid.frame()
    expect([grid.cellAt(3, 1)!.textContent, grid.cellAt(0, 0)!.textContent, grid.cellAt(7, 4)!.textContent]).toEqual(['3:1', '0:0', '7:4'])
    // A link column's cells are links; its neighbours' are not.
    expect([grid.cellAt(3, 2)!.className.includes('is-link'), grid.cellAt(3, 3)!.className.includes('is-link')]).toEqual([true, false])
    expect(grid.shown('.rg-ch').slice(0, 2).map(header => header.querySelector('.rg-cn')!.textContent)).toEqual(['c0', 'c1'])
    expect(grid.shown('.rg-rn').slice(0, 2).map(mark => mark.textContent)).toEqual(['1', '2'])
    grid.view.dispose()
  })
  it('keeps the selection in the state as the keys and Select All write it, and reports each change once', async () => {
    const grid = mount({ rows: 500, columns: 40 })
    await grid.frame()
    // The first cell is current without being announced, though what follows the selection (the column profile) hears of it.
    expect(grid.state.selection).toEqual(cells([0, 0]))
    expect(grid.onSelection).not.toHaveBeenCalled()
    expect(grid.onFirstCell).toHaveBeenCalledTimes(1)
    grid.key('ArrowRight')
    grid.key('ArrowDown')
    grid.key('ArrowDown')
    expect(grid.state.selection).toEqual(cells([2, 1]))
    expect(grid.onSelection).toHaveBeenLastCalledWith(cells([2, 1]))
    expect(grid.onSelection).toHaveBeenCalledTimes(3)
    expect(grid.view.currentSelection()).toBe(grid.state.selection)
    grid.key('ArrowRight', { shiftKey: true })
    expect(grid.state.selection).toEqual(cells([2, 1], [2, 2]))
    await grid.frame()
    expect([grid.cellAt(2, 1)!.className.includes('is-sel'), grid.cellAt(2, 2)!.className.includes('is-act'), grid.cellAt(2, 3)!.className.includes('is-sel')]).toEqual([true, true, false])
    // Enter on a link opens the value of the active cell.
    grid.key('Enter')
    expect(grid.onOpenValue).toHaveBeenCalledWith(2, 2)
    grid.view.selectAll()
    expect(grid.state.selection).toMatchObject({ active: { row: 2, column: 2 }, blocks: [{ kind: 'all' }] })
    // A selection that names another result is none of this grid's.
    grid.state.selection = { ...cells([4, 4]), entry: 'e2' }
    expect(grid.view.currentSelection()).toBeUndefined()
    grid.view.dispose()
  })
  it('answers what an element is for in the result\'s rows and columns', async () => {
    const grid = mount({ rows: 500, columns: 40 })
    await grid.frame()
    expect(gridTarget(grid.root, grid.cellAt(4, 1)!)).toEqual({ registered: true, target: { row: 4, column: 1 } })
    const header = grid.shown('.rg-ch')[3]
    expect(gridTarget(grid.root, header).target).toEqual({ column: 3 })
    // A header's name and its buttons are the header's.
    expect(gridTarget(grid.root, header.querySelector('.rg-cn')!).target).toEqual({ column: 3 })
    expect(gridTarget(grid.root, header.querySelector('.rg-cs')!).target).toEqual({ column: 3 })
    // A row's number, in the sticky column and in the row itself, is its row.
    expect(gridTarget(grid.root, grid.shown('.rg-rn')[5]).target).toEqual({ row: 5 })
    expect(gridTarget(grid.root, grid.root.querySelector('[role="row"][aria-rowindex="7"] > [role="rowheader"]')!).target).toEqual({ row: 5 })
    // The corner, the scroller and the root are no cell's.
    for (const element of [grid.root.querySelector('.rg-corner')!, grid.scroller, grid.root]) expect(gridTarget(grid.root, element)).toEqual({ registered: true, target: undefined })
    // The active cell keeps a slot when its row is out of view (Ctrl+End, then back to the top): it still names its row.
    grid.key('End', { ctrlKey: true })
    await grid.frame()
    expect(grid.state.selection!.active).toEqual({ row: 499, column: 39 })
    grid.key('Home', { ctrlKey: true })
    grid.state.selection = cells([499, 39])
    await grid.frame()
    const active = grid.root.querySelector<HTMLElement>('.is-act')!
    expect(grid.cellAt(0, 0)).not.toBeNull()
    expect(gridTarget(grid.root, active).target).toEqual({ row: 499, column: 39 })
    grid.view.dispose()
    expect(gridTarget(grid.root, grid.root)).toEqual({ registered: false })
  })
  it('gives menu targets the row and column from the grid, and a keyboard menu the active cell\'s', async () => {
    const grid = mount({ rows: 500, columns: 40 })
    await grid.frame()
    expect(outputTarget(grid.cellAt(4, 1)!)).toMatchObject({ view: 'grid', tabId: 'query', row: 4, column: 1, result: { generation: 1, resultId: 1 } })
    const header = outputTarget(grid.shown('.rg-ch')[3])!
    expect(header.column).toBe(3)
    expect(header).not.toHaveProperty('row')
    const number = outputTarget(grid.shown('.rg-rn')[5])!
    expect(number.row).toBe(5)
    expect(number).not.toHaveProperty('column')
    // The ARIA index no longer decides: the grid's own answer does.
    grid.cellAt(4, 1)!.setAttribute('aria-colindex', '9')
    expect(outputTarget(grid.root.querySelector('[role="row"][aria-rowindex="6"] > [aria-colindex="9"]')!)).toMatchObject({ row: 4, column: 1 })
    const service = new MenuTargetService()
    grid.key('ArrowDown')
    grid.key('ArrowRight')
    // Shift+F10 on the grid: the active cell, painted first.
    expect(service.targetFor(grid.root)).toMatchObject({ target: { row: 1, column: 1 }, anchor: grid.cellAt(1, 1) })
    // A menu on a header is for its column alone; one on a row number takes the active cell's column, as before.
    expect(service.targetFor(grid.shown('.rg-ch')[3])!.target).not.toHaveProperty('row')
    expect(service.targetFor(grid.shown('.rg-rn')[5])!.target).toMatchObject({ row: 5, column: 1 })
    grid.view.dispose()
  })
  it('says on every sort button and funnel why it waits while a sort or filter builds the view', async () => {
    const grid = mount({ rows: 500, columns: 40 })
    await grid.frame()
    const titles = (selector: string) => [...new Set(grid.shown(`.rg-ch ${selector}`).map(button => button.title))]
    const before = [titles('.rg-cs'), titles('.rg-cf')]
    expect(before).toEqual([['Sort ascending'], ['Filter column values']])
    grid.view.update({ resultCount: 1, held: heldReason, busy: { column: 1 } })
    await grid.frame()
    expect([titles('.rg-cs'), titles('.rg-cf')]).toEqual([[heldReason], [heldReason]])
    grid.view.update({ resultCount: 1, held: null, busy: null })
    await grid.frame()
    expect([titles('.rg-cs'), titles('.rg-cf')]).toEqual(before)
    grid.view.dispose()
  })
  it('marks the first sort key on its column\'s header, and sorts by the header a button is in', async () => {
    const grid = mount({ rows: 500, columns: 40 })
    await grid.frame()
    const headers = () => grid.shown('.rg-ch')
    expect(headers().some(header => header.hasAttribute('aria-sort'))).toBe(false)
    grid.view.update({ resultCount: 1, sort: [{ column: 2, descending: true }, { column: 0, descending: false }] })
    await grid.frame()
    expect(headers().slice(0, 3).map(header => header.getAttribute('aria-sort'))).toEqual([null, null, 'descending'])
    expect(headers().slice(0, 3).map(header => [header.querySelector('.rg-cs')!.classList.contains('on'), header.querySelector('.rg-co')!.textContent])).toEqual([[true, '2'], [false, ''], [true, '1']])
    grid.view.update({ resultCount: 1, sort: [] })
    await grid.frame()
    expect(headers().some(header => header.hasAttribute('aria-sort'))).toBe(false)
    grid.view.dispose()
  })
  it('answers for a header an update has marked to be written again, before the frame that writes it', async () => {
    const grid = mount({ rows: 500, columns: 40 })
    await grid.frame()
    grid.key('ArrowDown')
    await grid.frame()
    const header = grid.shown('.rg-ch')[3], service = new MenuTargetService()
    // Each of these resets every header slot and schedules a frame; a menu opened before it runs is still for column 3,
    // not for the active cell's column.
    for (const update of [{ filterable: new Set([1, 2]) }, { showTypes: false }]) {
      grid.view.update({ resultCount: 1, ...update })
      expect(gridTarget(grid.root, header).target, Object.keys(update)[0]).toEqual({ column: 3 })
      grid.view.update({ resultCount: 1, filterable: new Set([1, 2, 3]), showTypes: true })
      expect(service.targetFor(header)!.target, Object.keys(update)[0]).toMatchObject({ column: 3 })
    }
    grid.view.dispose()
  })
})

describe('the grid on a scroller it shares with the views built after it', () => {
  it('stops handling wheel events once disposed, so a native view built on the same scroller scrolls by wheel', async () => {
    // A low cap puts 50,000 rows in Mode B (virtual), whose wheel listener sits on the shell's scroller.
    const stats = new GridStats()
    stats.setScrollCap(4000)
    const wheel = (scroller: HTMLElement) => {
      const event = new WheelEvent('wheel', { deltaY: 120, deltaMode: 0, cancelable: true, bubbles: true })
      scroller.dispatchEvent(event)
      return event.defaultPrevented
    }
    const big = mount({ rows: 50_000, columns: 4, stats })
    await big.frame()
    expect(wheel(big.scroller), 'the virtual view handles the wheel itself').toBe(true)
    big.view.dispose()
    expect(wheel(big.scroller), 'a disposed view leaves the wheel alone').toBe(false)
    // Toggling Transpose (or, only at extreme zoom, a live table's rebuild): a native view on the same scroller.
    const small = mount({ rows: 5, columns: 4, stats, on: { root: big.root, scroller: big.scroller } })
    await small.frame()
    expect(wheel(small.scroller), "the native view's wheel scrolls natively").toBe(false)
    small.view.dispose()
    // Built and disposed again on the same scroller, a virtual view leaves no listener behind either.
    const again = mount({ rows: 50_000, columns: 4, stats, on: { root: big.root, scroller: big.scroller } })
    await again.frame()
    expect(wheel(again.scroller)).toBe(true)
    again.view.dispose()
    expect(wheel(again.scroller)).toBe(false)
    big.root.remove()
  })
})

describe("the grid's accessible name", () => {
  it("starts with a named result's name, then its number, and with the number alone when it has none", async () => {
    const named = mount({ rows: 5, columns: 3, resultName: 'Open orders', resultNumber: 2, resultCount: 5 })
    await named.frame()
    expect(named.root.getAttribute('aria-label')).toMatch(/^Open orders, Result 2 of 5, /)
    named.view.dispose()
    named.root.remove()
    const unnamed = mount({ rows: 5, columns: 3, resultNumber: 2, resultCount: 5 })
    await unnamed.frame()
    expect(unnamed.root.getAttribute('aria-label')).toMatch(/^Result 2 of 5, /)
    unnamed.view.dispose()
    unnamed.root.remove()
  })
})

describe('a mounted grid under another output view', () => {
  it('does no automatic work while hidden, then draws the saved selection without a resize', async () => {
    const stats = new GridStats()
    const grid = mount({ rows: 10_000, columns: 3, visible: false, rowSize: true, stats, state: { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false, selection: cells([2, 1]) } })
    const counts = () => ({
      tiles: grid.reads.length, prefetch: vi.mocked(grid.handle.prefetch).mock.calls.length,
      measure: vi.mocked(grid.handle.measure).mock.calls.length, blocks: vi.mocked(grid.handle.rowBytes).mock.calls.length,
      profiles: vi.mocked(grid.handle.profile).mock.calls.length
    })
    try {
      for (let i = 0; i < 4; i++) await grid.frame()
      expect(counts()).toEqual({ tiles: 0, prefetch: 0, measure: 0, blocks: 0, profiles: 0 })
      expect(stats.snapshot().frames).toHaveLength(0)
      grid.view.setVisible(true)
      grid.view.setVisible(true)
      await vi.waitFor(() => expect(grid.cellAt(2, 1)?.textContent).toBe('2:1'))
      expect(grid.cellAt(2, 1)?.classList.contains('is-act')).toBe(true)
      expect(counts()).toMatchObject({ measure: 1, blocks: 1, profiles: 1 })
      expect(grid.handle.profile).toHaveBeenCalledWith([], expect.any(AbortSignal))
      grid.view.setVisible(false)
      const before = counts()
      stats.reset()
      grid.view.panesChanged()
      grid.view.repaint()
      await grid.frame()
      expect(counts()).toEqual(before)
      expect(stats.snapshot().frames).toHaveLength(0)
      grid.view.setVisible(true)
      await vi.waitFor(() => expect(stats.snapshot().frames.length).toBeGreaterThan(0))
      expect(counts()).toMatchObject({ measure: 1, blocks: 1, profiles: 1 })
    } finally { grid.view.dispose(); grid.root.remove() }
  })

  it('shares one read allowance across a grid, its pending swap and the next handle', async () => {
    const grid = mount({ rows: 200, columns: 3 })
    const next = source(200, 3)
    try {
      await grid.frame()
      const owner = grid.reads[0].o.grid
      expect(owner).toBeDefined()
      await grid.view.prepare(next.handle, 128)
      expect(next.reads[0].o.grid).toBe(owner)
      grid.view.swap(next.handle, descriptor(next.handle), row => row)
      await grid.frame()
      await vi.waitFor(() => expect(next.reads.length).toBeGreaterThan(1))
      expect(next.reads.every(read => read.o.grid === owner)).toBe(true)
    } finally { grid.view.dispose(); grid.root.remove() }
  })

  it('cancels automatic work but keeps an explicit fit, and swaps to the latest handle without pre-reading it', async () => {
    const grid = mount({ rows: 200, columns: 3, rowSize: true, unsized: true })
    const next = source(20, 3)
    try {
      grid.view.fitColumn(0)
      const [initial, fit] = vi.mocked(grid.handle.measure).mock.calls
      grid.view.setVisible(false)
      expect(initial[4]?.aborted).toBe(true)
      expect(fit[4]?.aborted).toBe(false)
      expect(vi.mocked(grid.handle.rowBytes).mock.calls[0][2]?.aborted).toBe(true)
      expect(vi.mocked(grid.handle.profile).mock.calls[0][1]?.aborted).toBe(true)
      await grid.frame()
      expect(grid.state.sized).toBe(false)
      expect(grid.state.userSized?.has(0)).toBe(true)
      await grid.view.prepare(next.handle, 0)
      grid.view.swap(next.handle, descriptor(next.handle), row => row)
      await grid.frame()
      expect(next.reads).toHaveLength(0)
      expect(next.handle.measure).not.toHaveBeenCalled()
      grid.view.setVisible(true)
      await vi.waitFor(() => expect(grid.root.getAttribute('aria-rowcount')).toBe('21'))
      expect(next.handle.measure).toHaveBeenCalledTimes(1)
      expect(next.handle.profile).toHaveBeenCalledTimes(1)
    } finally { grid.view.dispose(); grid.root.remove() }
  })

  it('does not restart reads when notifying the owner about the first cell hides the grid', async () => {
    const grid = mount({ rows: 300, columns: 3, visible: false, rowSize: true })
    try {
      grid.onFirstCell.mockImplementationOnce(() => grid.view.setVisible(false))
      grid.view.setVisible(true)
      await grid.frame()
      expect(grid.onFirstCell).toHaveBeenCalledOnce()
      expect(grid.reads).toHaveLength(0)
      expect(grid.handle.rowBytes).not.toHaveBeenCalled()
      expect(grid.handle.profile).not.toHaveBeenCalled()
      grid.view.setVisible(true)
      await vi.waitFor(() => expect(grid.cellAt(0, 0)?.textContent).toBe('0:0'))
    } finally { grid.view.dispose(); grid.root.remove() }
  })

  it('keeps the saved offsets when moving the scroller resets them', async () => {
    const grid = mount({ rows: 10_000, columns: 40, state: { topRow: 20, virtualTop: 20 * gridLimits.rowHeight, scrollLeft: 24, sized: false } })
    try {
      await grid.frame()
      const { scrollTop, scrollLeft } = grid.scroller
      expect(scrollTop).toBeGreaterThan(0)
      expect(scrollLeft).toBeGreaterThan(0)
      grid.view.setVisible(false)
      grid.scroller.scrollTop = grid.scroller.scrollLeft = 0
      grid.scroller.dispatchEvent(new Event('scroll'))
      grid.view.setVisible(true)
      await vi.waitFor(() => expect([grid.scroller.scrollTop, grid.scroller.scrollLeft]).toEqual([scrollTop, scrollLeft]))
    } finally { grid.view.dispose(); grid.root.remove() }
  })

  it('uses the new height when a queued match is revealed before the first restored frame', async () => {
    const root = document.createElement('div'), scroller = document.createElement('div')
    let height = 900
    Object.defineProperties(scroller, { clientHeight: { get: () => height }, clientWidth: { value: 900 }, offsetWidth: { value: 900 } })
    const grid = mount({ rows: 500, columns: 3, on: { root, scroller } })
    try {
      grid.view.setVisible(false)
      height = 0
      grid.view.setMarks({ handle: grid.handle, current: { row: 250, column: 1 } })
      expect(grid.view.revealMark()).toBe(false)
      grid.view.setVisible(true)
      expect(grid.view.revealMark()).toBe(true)
      await grid.frame()
      height = 180
      await grid.frame()
      await grid.frame()
      expect(grid.cellAt(250, 1)?.textContent).toBe('250:1')
      expect((251 * gridLimits.rowHeight) - grid.state.virtualTop).toBeLessThanOrEqual(height - gridLimits.headerHeight)
    } finally { grid.view.dispose(); root.remove() }
  })

  it.each([false, true])('keeps a hidden sort reset across unmount (transposed %s)', transposed => {
    const grid = mount({ rows: 500, columns: 3, transposed })
    try {
      grid.view.setVisible(false)
      grid.state.virtualTop = 2100
      grid.state.topRow = 100
      if (grid.state.transposed) grid.state.transposed.scrollLeft = 3200
      const next = source(500, 3).handle
      grid.view.swap(next, descriptor(next), row => row, { top: 0 })
    } finally { grid.view.dispose(); grid.root.remove() }
    expect(grid.state.virtualTop).toBe(0)
    expect(grid.state.topRow).toBe(0)
    expect(grid.state.transposed?.scrollLeft ?? 0).toBe(0)
  })

  it('opens a table sorted while transposed at its first rows, though a taller pane had moved it up from its last ones', async () => {
    const root = document.createElement('div'), scroller = document.createElement('div')
    let height = 208
    Object.defineProperties(scroller, { clientHeight: { get: () => height }, clientWidth: { value: 900 }, offsetWidth: { value: 900 } })
    const table = mount({ rows: 1_000, columns: 3, on: { root, scroller } })
    await table.frame()
    table.key('End', { ctrlKey: true })
    await table.frame()
    height = 675
    await table.frame()
    expect(table.state.pushed).toBeDefined()
    table.view.dispose(); root.remove()
    const turned = mount({ rows: 1_000, columns: 3, transposed: true, state: table.state })
    await turned.frame()
    const next = source(1_000, 3).handle
    turned.view.swap(next, descriptor(next), row => row, { top: 0 })
    await turned.frame()
    turned.view.dispose(); turned.root.remove()
    const again = mount({ rows: 1_000, columns: 3, state: table.state })
    await again.frame()
    expect(again.state.virtualTop).toBe(0)
    again.view.dispose(); again.root.remove()
  })

  it('drops unfinished reads when the viewport loses its size and resumes at the next nonzero size', async () => {
    const root = document.createElement('div'), scroller = document.createElement('div')
    let height = 300
    Object.defineProperties(scroller, { clientHeight: { get: () => height }, clientWidth: { value: 900 }, offsetWidth: { value: 900 } })
    const grid = mount({ rows: 500, columns: 3, on: { root, scroller }, rowSize: true, unsized: true, before: handle => {
      vi.mocked(handle.measure).mockImplementationOnce(() => new Promise<never>(() => {}))
      vi.mocked(handle.profile).mockImplementationOnce(() => new Promise<never>(() => {}))
      vi.mocked(handle.rowBytes).mockImplementationOnce(() => new Promise<never>(() => {}))
    } })
    try {
      height = 0
      await grid.frame()
      expect(vi.mocked(grid.handle.measure).mock.calls[0][4]?.aborted).toBe(true)
      expect(vi.mocked(grid.handle.rowBytes).mock.calls[0][2]?.aborted).toBe(true)
      expect(vi.mocked(grid.handle.profile).mock.calls[0][1]?.aborted).toBe(true)
      height = 300
      await grid.frame()
      expect(grid.handle.measure).toHaveBeenCalledTimes(2)
      expect(grid.handle.rowBytes).toHaveBeenCalledTimes(2)
      expect(grid.handle.profile).toHaveBeenCalledTimes(2)
    } finally { grid.view.dispose(); grid.root.remove() }
  })

  it('cancels a delayed first measurement on hide and resumes on the first frame', async () => {
    const busy = Object.assign(new Error('Busy.'), { code: 'TOO_MANY_REQUESTS' })
    const grid = mount({ rows: 500, columns: 3, unsized: true, before: handle => { vi.mocked(handle.measure).mockRejectedValueOnce(busy) } })
    try {
      await Promise.resolve()
      const retries = (grid.view as unknown as { retries: Set<unknown> }).retries
      expect(retries.size).toBe(1)
      grid.view.setVisible(false)
      expect(retries.size).toBe(0)
      grid.view.setVisible(true)
      await vi.waitFor(() => expect(grid.state.sized).toBe(true))
      expect(grid.handle.measure).toHaveBeenCalledTimes(2)
    } finally { grid.view.dispose(); grid.root.remove() }
  })
})

describe('the first measure', () => {
  it.each([false, true])('measures the new BigQuery revision after a queued measurement is withdrawn (transposed %s)', async transposed => {
    let revision = 1
    const grid = mount({ rows: 500, columns: 3, transposed, unsized: true, before: handle => {
      const snapshot = handle.getSnapshot()
      vi.spyOn(handle, 'getSnapshot').mockImplementation(() => ({ ...snapshot, revision }))
      vi.mocked(handle.measure).mockRejectedValueOnce(new DOMException('Residence changed', 'AbortError'))
    } })
    try {
      // The client drops queued work when BigQuery changes residence. The grid's own signal is still live.
      revision++
      expect(vi.mocked(grid.handle.measure).mock.calls[0][4]?.aborted).toBe(false)
      await vi.waitFor(() => expect((grid.state.transposed ?? grid.state).sized).toBe(true))
      expect(grid.handle.measure).toHaveBeenCalledTimes(2)
    } finally { grid.view.dispose(); grid.root.remove() }
  })

  it('says whether its columns are too wide for it once they are sized, and that they are not until then', async () => {
    const onWide = vi.fn(), widths = [500, 500, 500]
    const grid = mount({ rows: 5, columns: 3, unsized: true, widths, onWide })
    expect(onWide.mock.calls).toEqual([[true, false]])
    await vi.waitFor(async () => { await grid.frame(); expect(onWide).toHaveBeenLastCalledWith(false, true) })
    expect(onWide).toHaveBeenCalledTimes(2)
    grid.view.dispose()
    // A measure that is refused leaves the widths as they are, which is then the answer.
    onWide.mockClear()
    const refused = mount({ rows: 5, columns: 3, unsized: true, widths, onWide, before: handle => { vi.mocked(handle.measure).mockRejectedValue(new Error('Gone.')) } })
    await vi.waitFor(async () => { await refused.frame(); expect(onWide).toHaveBeenLastCalledWith(true, true) })
    refused.view.dispose()
    // So are those of a grid without rows, which nothing sizes.
    onWide.mockClear()
    const empty = mount({ rows: 0, columns: 3, unsized: true, widths, onWide })
    expect(onWide.mock.calls).toEqual([[true, true]])
    empty.view.dispose()
  })

  it('ignores a late successful measurement from a previous revision', async () => {
    let revision = 1
    const grid = mount({ rows: 500, columns: 3, unsized: true, before: handle => {
      const snapshot = handle.getSnapshot()
      vi.spyOn(handle, 'getSnapshot').mockImplementation(() => ({ ...snapshot, revision }))
      vi.mocked(handle.measure).mockResolvedValueOnce({ rows: 1, widths: new Uint16Array([500, 500, 500]) })
    } })
    try {
      revision++
      await vi.waitFor(() => expect(grid.state.sized).toBe(true))
      expect(grid.handle.measure).toHaveBeenCalledTimes(2)
    } finally { grid.view.dispose(); grid.root.remove() }
  })

  it('measures again when it answered no rows (a windowed result not read yet), rather than sizing from headers for good', async () => {
    let calls = 0
    const grid = mount({ rows: 500, columns: 3, unsized: true, before: handle => {
      vi.mocked(handle.measure).mockImplementation(async (_first: number, _count: number, colStart: number, colEnd: number) =>
        ({ rows: calls++ === 0 ? 0 : 128, widths: Uint16Array.from({ length: colEnd - colStart }, () => calls === 1 ? 0 : 30) }))
    } })
    await grid.frame()
    expect(grid.state.sized).toBe(false)
    await vi.waitFor(async () => { await grid.frame(); expect(grid.state.sized).toBe(true) }, { timeout: 5000 })
    expect(calls).toBe(2)
    grid.view.dispose()
    grid.root.remove()
  })
})

describe('a first measure that never reads rows', () => {
  it('is tried again a bounded number of times, then sizes the columns from their headers and stops', async () => {
    let calls = 0
    const grid = mount({ rows: 500, columns: 3, unsized: true, before: handle => {
      vi.mocked(handle.measure).mockImplementation(async (_first: number, _count: number, colStart: number, colEnd: number) => { calls++; return { rows: 0, widths: new Uint16Array(colEnd - colStart) } })
    } })
    await vi.waitFor(async () => { await grid.frame(); expect(grid.state.sized).toBe(true) }, { timeout: 10_000, interval: 50 })
    expect(calls).toBe(gridLimits.measureRetries + 1)
    expect((grid.view as unknown as { retries: Set<unknown> }).retries.size).toBe(0)
    grid.view.dispose()
    grid.root.remove()
  })
})

describe('a disposed grid', () => {
  it('leaves no retry pending after a busy results port refused its measure', async () => {
    const busy = Object.assign(new Error('Busy.'), { code: 'TOO_MANY_REQUESTS' })
    const grid = mount({ rows: 5, columns: 3, unsized: true, before: handle => { vi.mocked(handle.measure).mockImplementation(() => Promise.reject(busy)) } })
    await grid.frame()
    const retries = (grid.view as unknown as { retries: Set<unknown> }).retries
    expect(grid.handle.measure).toHaveBeenCalled()
    expect(retries.size).toBeGreaterThan(0)
    // Dispose cancels each pending retry, rather than leaving it to fire into a disposed grid.
    const pending = [...retries], clear = vi.spyOn(globalThis, 'clearTimeout')
    grid.view.dispose()
    for (const timer of pending) expect(clear).toHaveBeenCalledWith(timer)
    clear.mockRestore()
    expect(retries.size).toBe(0)
    grid.root.remove()
  })
})

describe('natural-height outer-scroll virtualization', () => {
  function mountOuter(o: { rows: number; columns: number; outerHeight?: number; scrollerTop?: (outer: HTMLElement) => number; withOuter?: boolean; stickyToolbar?: HTMLElement }) {
    const made = source(o.rows, o.columns)
    const naturalHeight = gridLimits.headerHeight + o.rows * gridLimits.rowHeight
    const outer = document.createElement('div')
    if (o.withOuter !== false) outer.style.overflowY = 'auto'
    const root = document.createElement('div'), scroller = document.createElement('div')
    root.append(scroller)
    if (o.stickyToolbar) outer.append(o.stickyToolbar)
    outer.append(root)
    document.body.append(outer)
    const outerHeight = o.outerHeight ?? 300
    Object.defineProperty(outer, 'clientHeight', { configurable: true, get: () => outerHeight })
    Object.defineProperty(outer, 'clientTop', { configurable: true, value: 2 })
    outer.getBoundingClientRect = () => ({ top: 100, bottom: 100 + outerHeight + 4, left: 0, right: 900, width: 900, height: outerHeight + 4, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect
    Object.defineProperty(scroller, 'clientWidth', { value: 900 })
    Object.defineProperty(scroller, 'offsetWidth', { value: 900 })
    Object.defineProperty(scroller, 'clientHeight', { value: naturalHeight })
    const topOf = o.scrollerTop ?? ((host: HTMLElement) => 102 - host.scrollTop)
    scroller.getBoundingClientRect = () => {
      const top = topOf(outer)
      return { top, bottom: top + naturalHeight, left: 0, right: 900, width: 900, height: naturalHeight, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    }
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true }
    let lastViewport: { firstRow: number; lastRow: number; rows: number } | undefined
    const view = new GridView({
      root, scroller, handle: made.handle, descriptor: descriptor(made.handle), state, entry: 'e1',
      resultNumber: 1, resultCount: 1, platform: 'win32', outerScroll: true, stickyToolbar: o.stickyToolbar,
      onViewport: vp => { lastViewport = vp },
      onSelection: () => {}, onCopy: () => {}, onEscape: () => false, onStatus: () => {}, onError: error => { throw error }
    })
    const frame = async () => { await new Promise(done => setTimeout(done, 0)); view.invalidate(); await new Promise(done => requestAnimationFrame(() => done(undefined))); await new Promise(done => setTimeout(done, 0)) }
    const key = (name: string, init: KeyboardEventInit = {}) => view.key(new KeyboardEvent('keydown', { key: name, ...init }))
    const rowCount = () => root.querySelectorAll('[role="rowgroup"] > [role="row"]').length
    const cellAt = (row: number, col: number) => root.querySelector<HTMLElement>(`[role="row"][aria-rowindex="${row + 2}"] > [role="gridcell"][aria-colindex="${col + 2}"]`)
    return { outer, root, scroller, state, view, frame, key, rowCount, cellAt, viewport: () => lastViewport }
  }

  it('bounds the DOM row pool against the outer scroller, anchors row 0 offscreen, and scrolls the outer container on Ctrl+End, Ctrl+Home and PageDown', async () => {
    let offset = 102
    const grid = mountOuter({ rows: 2048, columns: 4, outerHeight: 300, scrollerTop: host => offset - host.scrollTop })
    await grid.frame()
    // 2,048 rows at natural height draws only a bounded pool near the 300px outer client box.
    expect(grid.rowCount()).toBeLessThan(60)
    expect(grid.cellAt(0, 0)?.textContent).toBe('0:0')
    expect(grid.viewport()).toMatchObject({ firstRow: 0, rows: 2048 })
    expect(grid.viewport()!.lastRow).toBeLessThan(30)

    // PageDown steps by the outer client height (~13 rows), not the full 40,982px natural height.
    grid.key('PageDown')
    expect(grid.state.selection!.active.row).toBeGreaterThan(5)
    expect(grid.state.selection!.active.row).toBeLessThan(30)

    // Ctrl+End scrolls the outer container so row 2,047 is in view and paints it.
    grid.key('End', { ctrlKey: true })
    expect(grid.state.selection!.active.row).toBe(2047)
    expect(grid.outer.scrollTop).toBeGreaterThan(40_000)
    await grid.frame()
    expect(grid.cellAt(2047, 0)?.textContent).toBe('2047:0')
    expect(grid.rowCount()).toBeLessThan(60)
    expect(grid.viewport()!.firstRow).toBeGreaterThan(2000)

    // Ctrl+Home aligns row 0 with the top of the grid header (not clipped under the top edge).
    grid.key('Home', { ctrlKey: true })
    expect(grid.outer.scrollTop).toBe(0)

    // When the grid sits completely below the outer viewport, it keeps row 0 anchored with a minimal pool.
    offset = 2000
    grid.outer.dispatchEvent(new Event('scroll'))
    await grid.frame()
    expect(grid.cellAt(0, 0)?.textContent).toBe('0:0')
    expect(grid.rowCount()).toBeLessThan(60)

    // Dispose detaches outer scroll listener cleanly.
    const removeSpy = vi.spyOn(grid.outer, 'removeEventListener')
    grid.view.dispose()
    expect(removeSpy).toHaveBeenCalledWith('scroll', expect.any(Function))
    removeSpy.mockRestore()
    grid.outer.remove()
  })

  it('pins just the opted-in header beneath a wrapping toolbar, paging and restoring focus clear of both', async () => {
    const stickyToolbar = document.createElement('div')
    let toolbarHeight = 40
    stickyToolbar.getBoundingClientRect = () => new DOMRect(0, 102, 900, toolbarHeight)
    const options = { rows: 2048, columns: 4, scrollerTop: (host: HTMLElement) => 202 - host.scrollTop }
    const grid = mountOuter({ ...options, stickyToolbar }), plain = mountOuter(options)
    grid.root.tabIndex = 0
    const head = (g: typeof grid) => g.root.querySelector<HTMLElement>('[aria-rowindex="1"]')!
    grid.key('PageDown')
    expect(grid.state.selection?.active.row).toBe(10) // 300px less 40px of toolbar and 22px of header, one row overlap.
    for (const g of [grid, plain]) {
      g.outer.scrollTop = 10060
      g.outer.dispatchEvent(new Event('scroll'))
      await g.frame()
    }
    expect(head(plain).style.top).toBe('')
    expect(head(grid).style.top).toBe('10000px')
    expect(grid.viewport()?.firstRow).toBe(500)
    expect(grid.rowCount()).toBeLessThan(60)
    toolbarHeight = 60
    await grid.frame()
    expect(head(grid).style.top).toBe('10020px')
    expect(grid.viewport()?.firstRow).toBe(501)
    grid.view.selectRow(450, false) // Opening an editor on another row leaves the editor in view.
    expect(grid.state.selection?.active.row).toBe(450)
    expect(document.activeElement).not.toBe(grid.root)
    expect(grid.outer.scrollTop).toBe(10060)
    grid.view.selectRow(440) // The existing select-and-reveal operation leaves focus where it was.
    expect(grid.outer.scrollTop).toBe(8840)
    expect(document.activeElement).not.toBe(grid.root)
    grid.view.selectRow(400, true)
    expect(document.activeElement).toBe(grid.root)
    expect(grid.outer.scrollTop).toBe(8040)
    await grid.frame()
    expect(grid.cellAt(400, 0)?.getAttribute('aria-selected')).toBe('true')
    grid.key('ArrowUp')
    expect(grid.outer.scrollTop).toBe(8020)
    grid.key('Home', { ctrlKey: true })
    expect(grid.outer.scrollTop).toBe(40)
    expect(grid.scroller.scrollTop).toBe(0)
    for (const g of [grid, plain]) { g.view.dispose(); g.outer.remove() }
  })

  it('follows a focused row that moves on a delayed sorted refresh, leaving an open editor in place', async () => {
    const stickyToolbar = document.createElement('div'), editor = stickyToolbar.appendChild(document.createElement('input'))
    stickyToolbar.getBoundingClientRect = () => new DOMRect(0, 102, 900, 40)
    const options = { rows: 42, columns: 4, scrollerTop: (host: HTMLElement) => 142 - host.scrollTop }
    const grid = mountOuter({ ...options, stickyToolbar }), plain = mountOuter(options)
    const refresh = async (g: typeof grid) => {
      const next = source(options.rows, options.columns)
      g.view.swap(next.handle, descriptor(next.handle), row => 41 - row)
      await g.frame()
    }
    for (const g of [grid, plain]) {
      g.root.tabIndex = 0
      g.view.selectRow(37, true) // Focus returns to the edited row before the new values arrive.
      await g.frame()
      const before = g.outer.scrollTop
      expect(g.viewport()!.firstRow).toBeGreaterThan(4)
      await refresh(g)
      expect(g.view.currentSelection()?.active.row).toBe(4)
      expect(g.outer.scrollTop).toBe(g === grid ? 4 * gridLimits.rowHeight : before)
      expect(document.activeElement).toBe(g.root)
    }
    expect(grid.cellAt(4, 0)?.getAttribute('aria-selected')).toBe('true')
    editor.focus()
    const before = grid.outer.scrollTop
    await refresh(grid)
    expect(grid.view.currentSelection()?.active.row).toBe(37)
    expect(document.activeElement).toBe(editor)
    expect(grid.outer.scrollTop).toBe(before)
    for (const g of [grid, plain]) { g.view.dispose(); g.outer.remove() }
  })

  it('hits the shifted header and its resize grips after horizontal scrolling, and the actual rows below', async () => {
    const stickyToolbar = document.createElement('div')
    stickyToolbar.getBoundingClientRect = () => new DOMRect(0, 102, 900, 40)
    const grid = mountOuter({ rows: 2048, columns: 32, stickyToolbar, scrollerTop: host => 142 - host.scrollTop })
    await grid.frame()
    grid.outer.scrollTop = 10000
    grid.outer.dispatchEvent(new Event('scroll'))
    grid.scroller.scrollLeft = grid.state.widths![0]!
    grid.scroller.dispatchEvent(new Event('scroll'))
    await grid.frame()
    const left = parseFloat(grid.root.style.getPropertyValue('--rg-rhw'))
    const press = (y: number) => {
      const at = { bubbles: true, button: 0, pointerId: 1, clientX: left + 10, clientY: y }
      grid.scroller.dispatchEvent(new PointerEvent('pointerdown', at))
      grid.scroller.dispatchEvent(new PointerEvent('pointerup', at))
      return grid.view.currentSelection()
    }
    expect(press(150)?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 1 } }])
    const fit = vi.spyOn(grid.view, 'fitColumn')
    grid.scroller.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: left + grid.state.widths![1]!, clientY: 150 }))
    expect(fit).toHaveBeenCalledWith(1)
    // Dragging across header cells extends only the columns. It must not send the page back up the list.
    const pointer = (type: string, x: number) => grid.scroller.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, clientX: x, clientY: 150 }))
    pointer('pointerdown', left + 10)
    pointer('pointermove', left + grid.state.widths![1]! + 10)
    await grid.frame()
    pointer('pointerup', left + grid.state.widths![1]! + 10)
    expect(grid.outer.scrollTop).toBe(10000)
    expect(grid.view.currentSelection()?.blocks).toMatchObject([{ kind: 'columns', focus: { column: 2 } }])
    // Only the bottom half of the row is exposed. A click clears the header without changing columns.
    grid.outer.scrollTop = 10010
    grid.outer.dispatchEvent(new Event('scroll'))
    await grid.frame()
    expect(press(165)?.active).toEqual({ column: 1, row: 500 })
    expect(grid.outer.scrollTop).toBe(10000)
    expect(grid.scroller.scrollLeft).toBe(grid.state.widths![0])
    // A double-click's second press can precede the frame that repositions the header.
    expect(press(165)?.blocks).toMatchObject([{ kind: 'cells', anchor: { row: 500, column: 1 } }])
    grid.view.dispose()
    grid.outer.remove()
  })

  it('caps the row pool safely when no scrolling ancestor exists or the outer container has zero height', async () => {
    const noOuter = mountOuter({ rows: 2048, columns: 3, withOuter: false })
    await noOuter.frame()
    expect(noOuter.rowCount()).toBeLessThan(100)
    noOuter.view.dispose()
    noOuter.outer.remove()

    const collapsed = mountOuter({ rows: 2048, columns: 3, outerHeight: 0 })
    await collapsed.frame()
    expect(collapsed.rowCount()).toBeLessThan(20)
    expect(collapsed.cellAt(0, 0)?.textContent).toBe('0:0')
    collapsed.view.dispose()
    collapsed.outer.remove()

    // Small natural-height lists (<= 20 rows) paint all rows directly even while offscreen.
    const smallOffscreen = mountOuter({ rows: 5, columns: 3, outerHeight: 300, scrollerTop: () => 2000 })
    await smallOffscreen.frame()
    expect(smallOffscreen.cellAt(4, 0)?.textContent).toBe('4:0')
    smallOffscreen.view.dispose()
    smallOffscreen.outer.remove()
  })

  it('shows per-run cellCaps in truncated cell hover tooltips', async () => {
    const columns = [
      { name: 'txt', dataType: 'nvarchar(max)', wire: 'text' as const, nullable: true },
      { name: 'doc', dataType: 'xml', wire: 'text' as const, role: 'xml' as const, nullable: true },
      { name: 'bin', dataType: 'varbinary(max)', wire: 'binary' as const, nullable: true }
    ]
    const cache = new Map<string, RowWindow>()
    const keyOf = (first: number, count: number, s: WindowShape) => `${first}:${count}:${s.colStart}:${s.colEnd}`
    const snapshot = { rowsRead: 1, rowsStored: 1, rowsAvailable: 1, bytesStored: 0, truncatedCells: 3, state: 'complete' as const, incomplete: false }
    const handle = {
      key: { generation: 1, resultId: 1 },
      columns,
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      getWindow: async (first: number, count: number, s: WindowOptions = {}) => {
        await Promise.resolve()
        const colStart = s.colStart ?? 0, colEnd = Math.min(columns.length, s.colEnd ?? columns.length)
        const width = colEnd - colStart
        const window: RowWindow = {
          first, count: 1, colStart, colEnd,
          text: Array.from({ length: width }, (_, index) => `val:${colStart + index}`),
          flags: new Uint8Array(width).fill(FLAG_TRUNCATED)
        }
        cache.set(keyOf(first, count, { colStart, colEnd }), window)
        return window
      },
      peekWindow: (first: number, count: number, s: WindowShape = {}) => cache.get(keyOf(first, count, { colStart: s.colStart ?? 0, colEnd: Math.min(columns.length, s.colEnd ?? columns.length) })),
      prefetch: vi.fn(),
      measure: vi.fn(async () => ({ rows: 1, widths: Uint16Array.from([12, 12, 12]) })),
      rowBytes: vi.fn(async (first: number) => ({ first, bytes: [], rowsAvailable: 1, estimated: [] }))
    } as unknown as ResultHandle
    const root = document.createElement('div'), scroller = document.createElement('div')
    root.append(scroller)
    document.body.append(root)
    for (const [name, value] of [['clientWidth', 900], ['offsetWidth', 900], ['clientHeight', 300]] as const) Object.defineProperty(scroller, name, { value })
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, widths: Float64Array.from([120, 120, 120]) }
    const cellCaps: CellCapLimits = { text: 100_000, document: 500_000, binary: 64_000 }
    const view = new GridView({
      root, scroller, handle, descriptor: descriptor(handle), state, entry: 'e1',
      resultNumber: 1, resultCount: 1, platform: 'win32', cellCaps,
      onSelection: () => {}, onCopy: () => {}, onEscape: () => false, onStatus: () => {}, onError: error => { throw error }
    })
    await new Promise(done => setImmediate(done))
    view.invalidate()
    await new Promise(done => requestAnimationFrame(() => done(undefined)))
    await new Promise(done => setImmediate(done))

    const cellAt = (col: number) => root.querySelector<HTMLElement>(`[role="row"][aria-rowindex="2"] > [role="gridcell"][aria-colindex="${col + 2}"]`)!
    for (const [col, expected] of [[0, 'This value was truncated at 100,000 characters.'], [1, 'This value was truncated at 500,000 characters.'], [2, 'This value was truncated at 64,000 bytes.']] as const) {
      const cell = cellAt(col)
      cell.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }))
      expect(cell.title).toBe(expected)
    }
    view.dispose()
    root.remove()
  })
})

describe('unplaced rows during live tracking', () => {
  it('withholds selection highlight and active descendant on initial mount and swap until placed or explicitly selected', async () => {
    // Pre-populate a cached tile BEFORE creating GridView so its constructor's synchronous runFrame paints rows immediately (no 1-frame flash).
    const made = source(5, 3)
    await made.handle.getWindow(0, 128, { colStart: 0, colEnd: 3 })
    const root = document.createElement('div'), scroller = document.createElement('div')
    root.append(scroller)
    document.body.append(root)
    for (const [name, value] of [['clientWidth', 900], ['offsetWidth', 900], ['clientHeight', 300]] as const) Object.defineProperty(scroller, name, { value })
    const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true, widths: Float64Array.from([100, 100, 100]), selection: cells([1, 0]) }
    const onSelection = vi.fn()
    const view = new GridView({
      root, scroller, handle: made.handle, descriptor: descriptor(made.handle), state, entry: 'e1',
      resultNumber: 1, resultCount: 1, platform: 'win32', unplaced: [1],
      onSelection, onCopy: () => {}, onEscape: () => false, onStatus: () => {}, onError: error => { throw error }
    })
    const frame = async () => { await new Promise(done => setImmediate(done)); view.invalidate(); await new Promise(done => requestAnimationFrame(() => done(undefined))); await new Promise(done => setImmediate(done)) }
    const cellAt = (row: number, col: number) => root.querySelector<HTMLElement>(`[role="row"][aria-rowindex="${row + 2}"] > [role="gridcell"][aria-colindex="${col + 2}"]`)
    const highlighted = () => ({
      selected: root.querySelectorAll('.is-sel').length,
      active: root.querySelectorAll('.is-act').length,
      rowHeaders: root.querySelectorAll('.rg-rn.sel').length,
      ariaSelected: root.querySelectorAll('[aria-selected="true"]').length,
      activeDescendant: root.getAttribute('aria-activedescendant')
    })

    // Immediately after construction (frame 0, synchronously over cached rows): rows painted, zero highlight on the unplaced row.
    expect(cellAt(1, 0)?.textContent).toBe('1:0')
    expect(highlighted()).toEqual({ selected: 0, active: 0, rowHeaders: 0, ariaSelected: 0, activeDescendant: null })

    // Swapping while row 1 stays unplaced keeps the highlight suppressed.
    const next = source(5, 3)
    view.swap(next.handle, descriptor(next.handle), row => row, { unplaced: [1] })
    await frame()
    expect(highlighted()).toEqual({ selected: 0, active: 0, rowHeaders: 0, ariaSelected: 0, activeDescendant: null })

    // Once placed at row 2 (unplaced cleared), row 2 is highlighted and becomes aria-activedescendant.
    const placed = source(5, 3)
    view.swap(placed.handle, descriptor(placed.handle), row => row === 1 ? 2 : row, { unplaced: [] })
    await frame()
    expect(cellAt(2, 0)?.classList.contains('is-act')).toBe(true)
    expect(cellAt(2, 0)?.classList.contains('is-sel')).toBe(true)
    expect(cellAt(2, 0)?.getAttribute('aria-selected')).toBe('true')
    expect(root.getAttribute('aria-activedescendant')).toBe(cellAt(2, 0)?.id)

    // Selecting the same cell when unplaced (no-op boundary navigation like ArrowLeft at col 0) clears unplaced, notifies onSelection and repaints.
    view.setUnplaced([2])
    await frame()
    expect(highlighted()).toEqual({ selected: 0, active: 0, rowHeaders: 0, ariaSelected: 0, activeDescendant: null })
    onSelection.mockClear()
    view.key(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    await frame()
    expect(onSelection).toHaveBeenCalledTimes(1)
    expect(cellAt(2, 0)?.classList.contains('is-act')).toBe(true)
    expect(cellAt(2, 0)?.classList.contains('is-sel')).toBe(true)

    // A block with one end unplaced is hidden whole, not only its first or last row; a whole column holds whatever its rows are.
    const block = source(5, 3)
    state.selection = cells([1, 0], [3, 0])
    view.swap(block.handle, descriptor(block.handle), row => row, { unplaced: [1] })
    await frame()
    expect([root.querySelectorAll('.is-sel').length, root.querySelectorAll('.rg-rn.sel').length, cellAt(3, 0)?.classList.contains('is-act')]).toEqual([0, 0, true])
    view.setUnplaced([])
    await frame()
    expect(root.querySelectorAll('.is-sel').length).toBe(3)
    state.selection = { entry: 'e1', active: { row: 1, column: 0 }, blocks: [{ kind: 'columns', anchor: { row: 1, column: 0 }, focus: { row: 1, column: 0 } }] }
    view.setUnplaced([1])
    await frame()
    expect([root.querySelectorAll('.is-sel').length, root.querySelectorAll('.is-act').length]).toEqual([5, 0])
    view.dispose()
    root.remove()
  })
})
