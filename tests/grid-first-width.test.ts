// @vitest-environment happy-dom
// A grid sizes its columns once, from its first rows: the owner's widest texts keep room for what those rows do not hold,
// and a list read again under one kept state makes room for longer values.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ResultColumn, ResultDescriptor } from '../src/shared/contracts'
import { GridView, type GridSource } from '../src/renderer/src/grid/GridView'
import { GrownGrid, useGrownColumns } from '../src/renderer/src/grid/LocalGrid'
import type { StartMost } from '../src/renderer/src/grid/measure'
import type { GridViewState } from '../src/renderer/src/results/ResultsService'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const cleanups: (() => void)[] = []
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); document.body.replaceChildren() })

/** The width a column gets when the first rows' values are `chars` long. */
async function firstWidth(chars: number, widest?: readonly (string | undefined)[], startMost?: readonly (StartMost | undefined)[]): Promise<number> {
  const { state } = grid(chars, widest, startMost)
  await vi.waitFor(() => expect(state.sized).toBe(true))
  return state.widths![0]!
}
/** A grid whose first rows' values are `chars` long, or cannot be measured. */
function grid(chars: number | Error, widest?: readonly (string | undefined)[], startMost?: readonly (StartMost | undefined)[], growColumns = false, running?: { rowsBefore?: number }) {
  const root = document.body.appendChild(document.createElement('div')), scroller = root.appendChild(document.createElement('div'))
  for (const [name, value] of [['clientWidth', 900], ['offsetWidth', 900], ['clientHeight', 300], ['offsetHeight', 300]] as const) Object.defineProperty(scroller, name, { configurable: true, value })
  const columns: ResultColumn[] = [{ name: 'Status', dataType: 'nvarchar' }, { name: 'End', dataType: 'datetimeoffset' }] as ResultColumn[]
  const snapshot = { state: running ? 'open' as const : 'complete' as const, rowsRead: 1, rowsStored: 1, rowsAvailable: 1, bytesStored: 0, truncatedCells: 0, incomplete: false }
  const window = { first: 0, count: 1, colStart: 0, colEnd: 2, text: ['Running', ''], flags: new Uint8Array(2) }
  const source = (longest: number | Error) => {
    const measure = vi.fn(async () => { if (longest instanceof Error) throw longest; return { rows: 1, widths: new Uint16Array([longest, 0]) } })
    return { getSnapshot: () => snapshot, subscribe: () => () => {}, getWindow: async () => window, peekWindow: () => window, prefetch: () => {}, measure } satisfies GridSource
  }
  const handle = source(chars)
  const descriptor = { generation: 1, resultId: 1, batchNumber: 1, iteration: 1, index: 0, columns, kind: 'rows', ...snapshot } as ResultDescriptor
  const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: false, ...running }
  const view = new GridView({
    root, scroller, handle, state, entry: 'e', resultNumber: 1, resultCount: 1, platform: 'win32', ...widest ? { widest } : {}, ...startMost ? { startMost } : {}, growColumns,
    descriptor,
    onSelection: () => {}, onCopy: () => {}, onEscape: () => false, onStatus: () => {}, onError: error => { throw error }
  })
  cleanups.push(() => view.dispose())
  return { root, state, view, handle, next: (longest: number) => view.swap(source(longest), { ...descriptor, resultId: 2 }, row => row) }
}

it('gives a column room for the owner\'s widest text when its first rows are short, and for longer rows as before', async () => {
  const short = await firstWidth(7), word = await firstWidth(7, ['Ended unexpectedly']), long = await firstWidth(30, ['Ended unexpectedly'])
  expect(word).toBeGreaterThan(short)
  expect(word).toBe(await firstWidth('Ended unexpectedly'.length))
  expect(long).toBeGreaterThan(word)
})

it('remembers the widths its first rows asked for, without the ones the user set', async () => {
  const { state } = grid(30)
  await vi.waitFor(() => expect(state.sized).toBe(true))
  expect([...state.measured!]).toEqual([...state.widths!])
  const sized = grid(30)
  sized.state.userSized = new Set([0])
  await vi.waitFor(() => expect(sized.state.sized).toBe(true))
  expect(sized.state.measured![0]).toBeNaN()
})

it('keeps the row numbers as wide as the run before needed while a re-run has fewer rows, so no header moves', async () => {
  const corner = async (running?: { rowsBefore?: number }) => {
    const { root, state } = grid(7, undefined, undefined, false, running)
    await vi.waitFor(() => expect(state.sized).toBe(true))
    return parseFloat(root.style.getPropertyValue('--rg-rhw'))
  }
  const few = await corner({})
  expect(await corner({ rowsBefore: 100_000 })).toBeGreaterThan(few)
  expect(await corner({ rowsBefore: 1 })).toBe(few)
})

it('starts a column no wider than its owner allows, so a long name leaves the next column in view', async () => {
  const long = await firstWidth(120), short = await firstWidth(7)
  expect(long).toBe(400)
  expect(await firstWidth(120, undefined, [200])).toBe(200)
  expect(await firstWidth(7, undefined, [200])).toBe(short)
  expect(await firstWidth(120, undefined, [undefined, 200])).toBe(long)
  // Where the grid (900 px) is too narrow for that and the room the next column needs, it takes less, down to its least.
  expect(await firstWidth(120, undefined, [{ most: 200, least: 96, leave: 160 }])).toBe(200)
  const less = await firstWidth(120, undefined, [{ most: 400, least: 96, leave: 600 }])
  expect(less).toBeGreaterThan(200)
  expect(less).toBeLessThan(300)
  expect(await firstWidth(120, undefined, [{ most: 200, least: 96, leave: 880 }])).toBe(96)
})

it('grows a live list\'s column for wider values that come later, but no wider than its owner allows', async () => {
  const grown = async (startMost?: readonly (StartMost | undefined)[]) => {
    const { state, next } = grid(7, undefined, startMost, true)
    await vi.waitFor(() => expect(state.sized).toBe(true))
    const first = state.widths![0]!
    next(120)
    await vi.waitFor(() => expect(state.widths![0]).toBeGreaterThan(first))
    return state.widths![0]
  }
  expect(await grown()).toBe(400)
  expect(await grown([200])).toBe(200)
  expect(await grown([{ most: 200, least: 96, leave: 160 }])).toBe(200)
})

it('sizes the columns from the first rows it can read when a live view that had stopped starts again', async () => {
  const { state, view, handle, next } = grid(new Error('The result was released.'), ['Ended unexpectedly'])
  const hinted = state.widths![0]!
  await vi.waitFor(() => expect(handle.measure).toHaveBeenCalled())
  // Refused, it is not asked again, however often the grid is drawn.
  for (let frame = 0; frame < 3; frame++) { view.panesChanged(); await new Promise(resolve => requestAnimationFrame(resolve)) }
  expect(handle.measure).toHaveBeenCalledOnce()
  expect(state.widths![0]).toBe(hinted)
  next(7)
  await vi.waitFor(() => expect(state.sized).toBe(true))
  expect(state.widths![0]).toBe(await firstWidth(7, ['Ended unexpectedly']))
  expect(state.widths![0]).toBeLessThan(hinted)
})

it('measures a list again when a second read holds a longer value than its columns were sized for', async () => {
  const state: GridViewState = { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true }
  const table = (...names: string[]) => ({ columns: [{ name: 'Name' }], rows: names.map(name => [name]) })
  const List = ({ data }: { readonly data: ReturnType<typeof table> }) => { useGrownColumns(data, state); return null }
  const root = createRoot(document.createElement('div'))
  cleanups.push(() => act(() => root.unmount()))
  const show = async (data: ReturnType<typeof table>) => { state.sized = true; await act(async () => root.render(createElement(List, { data }))) }
  await show(table('Daily.dtsx'))
  expect(state.sized).toBe(true)
  await show(table('Child.dtsx'))
  expect(state.sized).toBe(true)
  await show(table('Load every warehouse.dtsx'))
  expect(state.sized).toBe(false)
})

it('keeps a fault in the measuring of a grid\'s columns in the grid', async () => {
  const host = document.createElement('div'), root = createRoot(host, { onCaughtError: () => {} })
  cleanups.push(() => act(() => root.unmount()))
  const broken = { columns: [{ name: 'Name' }], get rows(): never { throw new Error('No rows') } }
  await act(async () => root.render(createElement('div', null, 'page', createElement(GrownGrid, { table: broken, state: { topRow: 0, virtualTop: 0, scrollLeft: 0, sized: true }, label: 'Broken', preset: 'page' }))))
  expect(host.textContent).toMatch(/^page/)
  expect(host.querySelector('.local-grid')).not.toBeNull()
})
