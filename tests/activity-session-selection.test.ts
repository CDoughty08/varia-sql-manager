// @vitest-environment happy-dom
// Activity Monitor session panes (Sessions, Blocking, Active Expensive Queries): filtering out or losing the selected
// session clears the selection instead of jumping to a neighbour, clearing the filter never picks a wrong session,
// sorting/reordering keeps the same session selected, remounting over a newer revision drops a gone session,
// a reused session id is another session, a range whose active row leaves names no other session, a right-click picks its row,
// and column selection (Ctrl+Space and header press) still works, stays whole and never targets unpicked rows.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { liveProbes, type LiveProbeSpec } from '../src/shared/live/catalog'
import ActivityMonitor from '../src/renderer/src/activity/ActivityMonitor'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { GridView, GridViewOptions } from '../src/renderer/src/grid/GridView'
import type { LiveSnapshot, LiveTable } from '../src/renderer/src/live/LiveService'
import { connectionInfo, connectionOptions, readyBackend, workbenchFixture } from './fixtures/workbench'

const { built, views } = vi.hoisted(() => ({ built: [] as GridViewOptions[], views: [] as GridView[] }))
vi.mock('../src/renderer/src/grid/GridView', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/renderer/src/grid/GridView')>()
  return { ...actual, GridView: class extends actual.GridView { constructor(options: GridViewOptions) { super(options); built.push(options); views.push(this) } } }
})

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const settled = async () => { for (let turn = 0; turn < 12; turn++) await new Promise(resolve => setImmediate(resolve)) }
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); built.length = 0; views.length = 0 })

let nextResultId = 10
const sessionsProbe = 'activity.sessions' as const
const loginTime = '2026-11-09 08:00:00.000'

function liveTable(index: number, values: readonly Record<string, string>[], departed?: readonly number[]): LiveTable {
  const { columns, mode } = (liveProbes[sessionsProbe] as LiveProbeSpec).tables![index]!
  const rows = values.map(row => columns.map(column => row[column.id] ?? ''))
  const counts = { rowsRead: rows.length, rowsStored: rows.length, rowsAvailable: rows.length, bytesStored: 0, truncatedCells: 0, state: 'complete' as const, incomplete: false }
  const resultId = nextResultId++
  return {
    probe: sessionsProbe, index, mode,
    ...departed ? { departed } : {},
    descriptor: { generation: 1, resultId, index, batchNumber: 0, iteration: 0, kind: 'rows', columns: columns.map(column => ({ name: column.name, dataType: column.dataType, wire: 'text', nullable: true })), ...counts },
    handle: {
      getSnapshot: () => counts, subscribe: () => () => {}, prefetch: () => {}, peekWindow: () => undefined, measure: async () => ({ rows: 0, widths: new Uint16Array(0) }),
      getWindow: async (first: number, count: number, o?: { colStart?: number; colEnd?: number }) => {
        const colStart = o?.colStart ?? 0, colEnd = o?.colEnd ?? columns.length, held = rows.slice(first, first + count), text = held.flatMap(row => row.slice(colStart, colEnd))
        return { first, count: held.length, colStart, colEnd, text, flags: new Uint8Array(text.length) }
      }
    }
  } as unknown as LiveTable
}

const sessionRow = (id: string, login: string, database: string): Record<string, string> => ({
  sessionId: id, login, database, status: 'running', loginTime, hostProcessId: '4100', hostName: 'APP-01', openTransactions: '0'
})
const blockingRow = (id: string, login: string): Record<string, string> => ({
  chainSession: id, chainSessionId: id, chainDepth: '0', chainStatus: 'running', chainLogin: login, chainLoginTime: loginTime, chainHostProcessId: '4100', chainHostName: 'APP-01', chainOpenTransactions: '1'
})
const activeRow = (id: string, requestId: string, database: string): Record<string, string> => ({
  activeQuery: `SELECT ${id}`, activeSessionId: id, activeRequestId: requestId, activeStartTime: loginTime, activeStatus: 'running', activeDatabase: database, activeLogin: `user_${id}`, activeLoginTime: loginTime, activeHostProcessId: '4100', activeHostName: 'APP-01', activeOpenTransactions: '0'
})

async function setup(pane: 'processes' | 'blocking' | 'activeQueries') {
  const fixture = workbenchFixture()
  cleanups.push(() => fixture.dispose())
  fixture.api.push(readyBackend())
  fixture.connections.add({ ...connectionInfo('c1'), engineEdition: 3 }, connectionOptions)
  const documentId = fixture.activity.open('c1')
  fixture.activity.setPane(documentId, 'primary', pane)
  const view = fixture.liveViews.last
  const { handle } = view
  const tables = new Map<string, LiveTable>()
  const listeners = new Set<() => void>()
  let snapshot: LiveSnapshot = { status: 'live', connectionId: 'c1', probes: { [sessionsProbe]: { state: 'fresh', intervalMs: 2_000, effectiveIntervalMs: 2_000, lastSampleAt: 1 } } }
  vi.spyOn(handle, 'getSnapshot').mockImplementation(() => snapshot)
  vi.spyOn(handle, 'subscribe').mockImplementation(listener => { listeners.add(listener); return () => { listeners.delete(listener) } })
  vi.spyOn(handle, 'table').mockImplementation((probe, index = 0) => tables.get(`${probe}:${index}`))
  const deliver = (...next: LiveTable[]) => {
    for (const item of next) tables.set(`${item.probe}:${item.index}`, item)
    snapshot = { status: 'live', connectionId: 'c1', probes: { [sessionsProbe]: { state: 'fresh', intervalMs: 2_000, effectiveIntervalMs: 2_000, lastSampleAt: Date.now() } } }
    for (const listener of [...listeners]) listener()
    view.tick({ subscriptionId: handle.id, tick: { type: 'live.tick', seq: nextResultId, sampledAt: Date.now(), samples: [{ probe: sessionsProbe, costMs: 1, effectiveIntervalMs: 2_000, status: [{ id: 'canKill', value: 1 }] }] } as never })
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const workbench = { ...fixture, platform: 'win32', theme: { getSnapshot: () => ({ active: { colors: {} } }), subscribe: () => () => {}, accent: () => undefined } } as unknown as Workbench
  await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ActivityMonitor, { documentId }) })); await settled() })
  cleanups.unshift(() => { act(() => root.unmount()); host.remove() })
  const tool = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === name)!
  const lastView = () => views.at(-1)!
  const lastOptions = () => built.at(-1)!
  const sizeScroller = () => {
    const scroller = lastOptions().scroller
    Object.defineProperties(scroller, { clientWidth: { value: 900, configurable: true }, offsetWidth: { value: 900, configurable: true }, clientHeight: { value: 300, configurable: true } })
    lastView().invalidate()
  }
  const press = (x: number, y: number, button = 0, init: { ctrlKey?: boolean; shiftKey?: boolean } = {}) => {
    const scroller = lastOptions().scroller
    const at = { bubbles: true, cancelable: true, button, clientX: x, clientY: y, pointerId: 1, ...init }
    scroller.dispatchEvent(new PointerEvent('pointerdown', at))
    scroller.dispatchEvent(new PointerEvent('pointerup', at))
  }
  /** The midpoint of column `column`'s header in the scroller's coordinates, so header clicks hit a known column reliably. */
  const headerCenterX = (column: number) => {
    const widths = lastOptions().state.widths!
    let x = parseFloat(lastOptions().root.style.getPropertyValue('--rg-rhw') || '40')
    for (let i = 0; i < column; i++) x += widths[i]!
    return x + Math.min(20, widths[column]! / 2)
  }
  const cellCenterY = (row: number) => 22 + row * 20 + 10
  const paletteEnabled = () => (['viewLivePlan', 'viewCachedPlan', 'sessionDetails', 'killProcess'] as const).map(id => fixture.commands.isEnabled(`activity.${id}`))
  /** Shows a pane neither half shows, so this one unmounts, runs `meanwhile`, and comes back to a newly built grid. */
  const away = async (meanwhile: () => void) => {
    const mounted = views.length
    await act(async () => { fixture.activity.setPane(documentId, 'primary', 'recentQueries'); await settled() })
    expect(host.querySelector(`[role="grid"][aria-label^="${lastOptions().label}"]`)).toBeNull()
    await act(async () => { meanwhile(); await settled() })
    await act(async () => { fixture.activity.setPane(documentId, 'primary', pane); await settled() })
    expect(views.length).toBeGreaterThan(mounted)
    sizeScroller()
    await act(async () => { await settled() })
  }
  return { away, fixture, documentId, host, deliver, tool, lastView, lastOptions, sizeScroller, press, headerCenterX, cellCenterY, paletteEnabled }
}

describe('Activity Monitor session selection (UI-010)', () => {
  it('clears Sessions selection on filter/departure, preserves it on reorder, drops it on remount, and keeps column selection without targeting unpicked rows', async () => {
    const fx = await setup('processes')
    const all = [sessionRow('57', 'app_orders', 'SalesDb'), sessionRow('61', 'svc_reporting', 'SalesDb'), sessionRow('66', 'app_billing', 'BillingDb')]
    await act(async () => { fx.deliver(liveTable(0, all)); await settled() })
    expect(fx.lastOptions()).toMatchObject({ label: 'Sessions', pickedRows: true, columnSelection: true })
    fx.sizeScroller()
    await act(async () => { await settled() })

    // Nothing is selected on open: plan buttons and palette session actions stay disabled.
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.tool('Cached Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Clicking or right-clicking a column header (or Select All) on a non-empty table selects the column / all for Copy
    // without silently targeting row 0 for Live Plan, Cached Plan, Details or Kill Process.
    await act(async () => { fx.press(fx.headerCenterX(1), 6); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 1 }, focus: { column: 1 } }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.tool('Cached Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    await act(async () => { fx.press(fx.headerCenterX(2), 6, 2); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 2 }, focus: { column: 2 } }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Select All stays 'all' when a new session arrives (never materializing into picked 'rows' that enable session actions),
    // and also when its active row leaves, also while the pane is away.
    await act(async () => { fx.lastView().selectAll(); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'all' }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])
    await act(async () => { fx.deliver(liveTable(0, [...all, sessionRow('70', 'app_new', 'SalesDb')])); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'all' }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])
    await act(async () => { fx.deliver(liveTable(0, [all[2]])); await settled() })
    expect(fx.lastView().currentSelection()).toMatchObject({ active: { row: 0 }, blocks: [{ kind: 'all' }] })
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])
    await act(async () => { fx.deliver(liveTable(0, all)); await settled() })
    await fx.away(() => fx.deliver(liveTable(0, [all[1], all[2]])))
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'all' }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])
    await act(async () => { fx.deliver(liveTable(0, all)); await settled() })

    // Multi-block selection: picking a cell and then Ctrl+clicking a column header (or converting the last block with Ctrl+Space)
    // must not target unpicked row 0 for session actions.
    await act(async () => { fx.press(fx.headerCenterX(0), fx.cellCenterY(2)); await settled() })
    expect(fx.lastView().currentSelection()?.active.row).toBe(2)
    expect(fx.tool('Live Plan').disabled).toBe(false)
    await act(async () => { fx.press(fx.headerCenterX(1), 6, 0, { ctrlKey: true }); await settled() })
    expect(fx.lastView().currentSelection()?.active.row).toBe(0)
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    await act(async () => { fx.press(fx.headerCenterX(0), fx.cellCenterY(2)); await settled() })
    await act(async () => { fx.press(fx.headerCenterX(0), fx.cellCenterY(0), 0, { ctrlKey: true }); await settled() })
    await act(async () => {
      expect(fx.lastView().key(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: true }))).toBe(true)
      await settled()
    })
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Multi-block starting with a column header then Ctrl+clicking row 2 targets row 2, and filtering row 2 out leaves the column alone.
    await act(async () => { fx.press(fx.headerCenterX(1), 6); await settled() })
    await act(async () => { fx.press(fx.headerCenterX(0), fx.cellCenterY(2), 0, { ctrlKey: true }); await settled() })
    expect(fx.lastView().currentSelection()?.active.row).toBe(2)
    expect(fx.tool('Live Plan').disabled).toBe(false)
    expect(fx.paletteEnabled()).toEqual([true, true, true, true])
    await act(async () => { fx.deliver(liveTable(0, [all[0], all[1]])); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 1 }, focus: { column: 1 } }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])
    await act(async () => { fx.deliver(liveTable(0, all)); await settled() })

    // A header press makes row 0 active, a row nobody picked: the column stays selected when that row leaves.
    await act(async () => { fx.press(fx.headerCenterX(2), 6); await settled() })
    expect(fx.lastView().currentSelection()?.active.row).toBe(0)
    await act(async () => { fx.deliver(liveTable(0, [all[2]])); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 2 }, focus: { column: 2 } }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])
    await act(async () => { fx.deliver(liveTable(0, all)); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 2 }, focus: { column: 2 } }])

    // Pick session 66 (row 2): plan buttons and palette commands enable.
    await act(async () => { fx.press(fx.headerCenterX(0), fx.cellCenterY(2)); await settled() })
    expect(fx.lastView().currentSelection()?.active.row).toBe(2)
    expect(fx.tool('Live Plan').disabled).toBe(false)
    expect(fx.tool('Cached Plan').disabled).toBe(false)
    expect(fx.paletteEnabled()).toEqual([true, true, true, true])

    // Reordering / sorting keeps selection on session 66 at its new row index (row 0).
    await act(async () => { fx.deliver(liveTable(0, [all[2], all[0], all[1]])); await settled() })
    expect(fx.lastView().currentSelection()?.active.row).toBe(0)
    expect(fx.tool('Live Plan').disabled).toBe(false)
    expect(fx.paletteEnabled()).toEqual([true, true, true, true])

    // Ctrl+Space from a picked cell selects the whole column; filtering out its active session keeps the column and picks no other row.
    await act(async () => {
      expect(fx.lastView().key(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: true }))).toBe(true)
      await settled()
    })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 0 }, focus: { column: 0 } }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])
    await act(async () => { fx.deliver(liveTable(0, [all[0], all[1]])); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 0 }, focus: { column: 0 } }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])
    await act(async () => { fx.deliver(liveTable(0, all)); await settled() })

    // Pick session 66 (row 2), then filter excludes it (only 57 and 61 remain): selection clears instead of jumping to 57 or 61.
    await act(async () => { fx.press(fx.headerCenterX(0), fx.cellCenterY(2)); await settled() })
    expect(fx.lastView().currentSelection()?.active.row).toBe(2)
    await act(async () => { fx.deliver(liveTable(0, [all[0], all[1]])); await settled() })
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.tool('Cached Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Clear the filter (all 3 sessions return): selection stays cleared and never lands on another session.
    await act(async () => { fx.deliver(liveTable(0, all)); await settled() })
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.tool('Cached Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Selected session ends and lingers muted for one sample (departed): it leaves the selection immediately.
    await act(async () => {
      fx.lastView().key(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
      await settled()
    })
    expect(fx.lastView().currentSelection()?.active.row).toBe(0)
    await act(async () => { fx.deliver(liveTable(0, [all[1], all[2], all[0]], [2])); await settled() })
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // A pick follows its session while the pane is away, and is dropped when the session leaves meanwhile.
    await act(async () => { fx.deliver(liveTable(0, all)); await settled() })
    await act(async () => {
      fx.lastView().key(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
      fx.lastView().key(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
      await settled()
    })
    expect(fx.lastView().currentSelection()?.active.row).toBe(1)
    await fx.away(() => fx.deliver(liveTable(0, [all[2], all[0], all[1]])))
    expect(fx.lastView().currentSelection()?.active.row).toBe(2)
    expect(fx.paletteEnabled()).toEqual([true, true, true, true])
    await fx.away(() => fx.deliver(liveTable(0, [all[0], all[2]])))
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Clicking a column header on an empty (0-row) filtered table stores no phantom selection and keeps session commands disabled.
    await act(async () => { fx.deliver(liveTable(0, [])); await settled() })
    fx.sizeScroller()
    await act(async () => { await settled() })
    expect(fx.lastView().currentSelection()).toBeUndefined()
    await act(async () => { fx.press(fx.headerCenterX(1), 6); await settled() })
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.tool('Cached Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])
  })

  const three = [sessionRow('57', 'app_orders', 'SalesDb'), sessionRow('61', 'svc_reporting', 'SalesDb'), sessionRow('66', 'app_billing', 'BillingDb')]
  const sessions = async () => {
    const fx = await setup('processes')
    await act(async () => { fx.deliver(liveTable(0, three)); await settled() })
    fx.sizeScroller()
    await act(async () => { await settled() })
    const click = (row: number, button = 0, init: { ctrlKey?: boolean; shiftKey?: boolean } = {}) => act(async () => { fx.press(fx.headerCenterX(0), fx.cellCenterY(row), button, init); await settled() })
    const deliver = (...rows: Record<string, string>[]) => act(async () => { fx.deliver(liveTable(0, rows)); await settled() })
    return { ...fx, click, show: deliver }
  }
  const off = [false, false, false, false], on = [true, true, true, true]

  it.each([['a Shift range', { shiftKey: true }], ['a Ctrl+click pair', { ctrlKey: true }]] as const)('names no other session when the active row of %s leaves', async (_name, held) => {
    const fx = await sessions()
    await fx.click(0)
    await fx.click(2, 0, held)
    expect(fx.lastView().currentSelection()?.active.row).toBe(2)
    expect(fx.paletteEnabled()).toEqual(on)
    // Another picked row leaving changes nothing for the active one.
    await fx.show(three[1], three[2])
    expect(fx.lastView().currentSelection()?.active.row).toBe(1)
    expect(fx.paletteEnabled()).toEqual(on)
    await fx.show(...three)
    await fx.click(0)
    await fx.click(2, 0, held)
    await fx.show(three[0], three[1])
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect([fx.tool('Live Plan').disabled, fx.tool('Cached Plan').disabled]).toEqual([true, true])
    expect(fx.paletteEnabled()).toEqual(off)
    await fx.show(...three)
    expect(fx.paletteEnabled()).toEqual(off)
  })

  it('picks no session with Shift+Space over a whole column or everything', async () => {
    const fx = await sessions()
    const rowsKey = async () => { await act(async () => { expect(fx.lastView().key(new KeyboardEvent('keydown', { key: ' ', code: 'Space', shiftKey: true }))).toBe(true); await settled() }) }
    const wholes = [() => fx.press(fx.headerCenterX(2), 6), () => fx.lastView().selectAll()]
    for (const whole of wholes) {
      await act(async () => { whole(); await settled() })
      await rowsKey()
      expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'all' }])
      expect(fx.tool('Live Plan').disabled).toBe(true)
      expect(fx.paletteEnabled()).toEqual(off)
    }
    // Over a picked cell it selects that session's row, which stays the picked one.
    await fx.click(1)
    await rowsKey()
    expect(fx.lastView().currentSelection()).toMatchObject({ active: { row: 1 }, blocks: [{ kind: 'rows' }] })
    expect(fx.paletteEnabled()).toEqual(on)
  })
  it('acts on the row a right-click is on, whatever was selected', async () => {
    const fx = await sessions(), kill = vi.spyOn(fx.fixture.activity, 'askKill').mockImplementation(() => undefined as never)
    const killed = async () => {
      expect(fx.paletteEnabled()).toEqual(on)
      await act(async () => { void fx.fixture.commands.execute('activity.killProcess', undefined, 'palette'); await settled() })
      return kill.mock.lastCall?.[1].sessionId
    }
    await act(async () => { fx.lastView().selectAll(); await settled() })
    await fx.click(1, 2)
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'cells', anchor: { row: 1 }, focus: { row: 1 } }])
    expect(await killed()).toBe(61)
    await act(async () => { fx.press(fx.headerCenterX(0), 6); await settled() })
    await fx.click(2, 2)
    expect(await killed()).toBe(66)
    // Within a picked range the range stays for Copy, and the row under the pointer becomes the active one.
    await fx.click(0)
    await fx.click(2, 0, { shiftKey: true })
    await fx.click(1, 2)
    expect(fx.lastView().currentSelection()).toMatchObject({ active: { row: 1 }, blocks: [{ kind: 'cells', anchor: { row: 0 }, focus: { row: 2 } }] })
    expect(await killed()).toBe(61)
  })

  it('takes a reused session id for another session, also while the pane is away', async () => {
    const fx = await sessions(), reused = { ...three[1], hostProcessId: '5200', loginTime: '2026-11-09 09:30:00.000' }
    await fx.click(1)
    await fx.away(() => fx.deliver(liveTable(0, [three[1], three[0], three[2]])))
    expect(fx.lastView().currentSelection()?.active.row).toBe(0)
    expect(fx.paletteEnabled()).toEqual(on)
    // The session's own changes keep it picked.
    await fx.show(three[0], { ...three[1], status: 'sleeping' }, three[2])
    expect(fx.paletteEnabled()).toEqual(on)
    await fx.show(three[0], reused, three[2])
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.paletteEnabled()).toEqual(off)
    await fx.click(1)
    await fx.away(() => fx.deliver(liveTable(0, three)))
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.paletteEnabled()).toEqual(off)
  })

  it.each([
    ['processes', 0, three[0], 'loginTime', { hostProcessId: 'hostProcessId', hostName: 'hostName', login: 'login' }],
    ['blocking', 1, blockingRow('57', 'app_orders'), 'chainLoginTime', { hostProcessId: 'chainHostProcessId', hostName: 'chainHostName', login: 'chainLogin' }],
    ['activeQueries', 2, activeRow('57', '0', 'SalesDb'), 'activeLoginTime', { hostProcessId: 'activeHostProcessId', hostName: 'activeHostName', login: 'activeLogin' }]
  ] as const)('keeps a pooled session of %s picked when its application opens the connection again, and takes its id from another client for another session', async (pane, index, row, column, client) => {
    const fx = await setup(pane)
    const show = (next: Record<string, string>) => act(async () => { fx.deliver(liveTable(index, [next])); await settled() })
    await show(row)
    fx.sizeScroller()
    await act(async () => { await settled() })
    await act(async () => { fx.lastView().key(new KeyboardEvent('keydown', { key: 'ArrowDown' })); await settled() })
    expect(fx.paletteEnabled()).toEqual(on)
    // The session's next request is still the session picked.
    if (pane === 'activeQueries') { await show({ ...row, activeStartTime: '2026-11-09 09:00:00.000' }); expect(fx.paletteEnabled()).toEqual(on) }
    // The connection reset of a pool gives the session a new login time and nothing else.
    const again = { ...row, [column]: '2026-11-09 09:10:00.000' }
    await show(again)
    expect(fx.lastView().currentSelection()?.active.row).toBe(0)
    expect(fx.paletteEnabled()).toEqual(on)
    await fx.away(() => fx.deliver(liveTable(index, [row])))
    expect(fx.paletteEnabled()).toEqual(on)
    // EXECUTE AS changes the login name alone.
    await show({ ...row, [client.login]: 'impersonated' })
    expect(fx.paletteEnabled()).toEqual(on)
    await show(row)
    // With a new login time, any other client is another session, and so is one that names no process.
    let hour = 10
    for (const [id, text] of [[client.hostProcessId, '5200'], [client.hostName, 'APP-02'], [client.login, 'other_login'], [client.hostProcessId, '']] as const) {
      const from = id === client.hostProcessId && text === '' ? { ...row, [id]: '' } : row
      await show(from)
      if (!fx.lastView().currentSelection()) await act(async () => { fx.lastView().key(new KeyboardEvent('keydown', { key: 'ArrowDown' })); await settled() })
      expect(fx.paletteEnabled(), id).toEqual(on)
      await show({ ...from, [id]: text, [column]: `2026-11-09 ${hour++}:30:00.000` })
      expect(fx.lastView().currentSelection(), id).toBeUndefined()
      expect(fx.paletteEnabled(), id).toEqual(off)
    }
  })

  it('clears Blocking selection when the selected session leaves the chain, never jumps to a neighbour, and keeps column selection', async () => {
    const fx = await setup('blocking')
    const two = [blockingRow('57', 'app_orders'), blockingRow('61', 'svc_reporting')]
    await act(async () => { fx.deliver(liveTable(1, two)); await settled() })
    expect(fx.lastOptions()).toMatchObject({ label: 'Blocking', pickedRows: true, columnSelection: true })
    fx.sizeScroller()
    await act(async () => { await settled() })

    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Header click from empty selection selects column 1 without enabling session actions on row 0.
    await act(async () => { fx.press(fx.headerCenterX(1), 6); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 1 }, focus: { column: 1 } }])
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Pick session 61 (row 1), then remove it in the next sample: selection clears instead of jumping to 57.
    await act(async () => {
      fx.lastView().key(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
      await settled()
    })
    expect(fx.lastView().currentSelection()?.active.row).toBe(1)
    expect(fx.paletteEnabled()).toEqual([true, true, true, true])

    await act(async () => { fx.deliver(liveTable(1, [two[0]])); await settled() })
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    await act(async () => { fx.deliver(liveTable(1, two)); await settled() })
    expect(fx.lastView().currentSelection()).toBeUndefined()

    // Ctrl+Space from a picked cell selects column 0, and clicking a different header selects column 2.
    await act(async () => {
      fx.lastView().key(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
      expect(fx.lastView().key(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: true }))).toBe(true)
      await settled()
    })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 0 }, focus: { column: 0 } }])
    await act(async () => { fx.press(fx.headerCenterX(2), 6); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 2 }, focus: { column: 2 } }])
  })

  it('clears Active Expensive Queries selection when the selected request leaves, never jumps to a neighbour, and keeps column selection', async () => {
    const fx = await setup('activeQueries')
    const two = [activeRow('57', '0', 'SalesDb'), activeRow('66', '0', 'BillingDb')]
    await act(async () => { fx.deliver(liveTable(2, two)); await settled() })
    expect(fx.lastOptions()).toMatchObject({ label: 'Active Expensive Queries', pickedRows: true, columnSelection: true })
    fx.sizeScroller()
    await act(async () => { await settled() })

    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.tool('Cached Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Header click from empty selection selects column 1 without enabling plan buttons or session actions on row 0.
    await act(async () => { fx.press(fx.headerCenterX(1), 6); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 1 }, focus: { column: 1 } }])
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.tool('Cached Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    // Pick request (66, 0) at row 1, then let it finish: selection clears instead of jumping to (57, 0).
    await act(async () => {
      fx.lastView().key(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
      await settled()
    })
    expect(fx.lastView().currentSelection()?.active.row).toBe(1)
    expect(fx.tool('Live Plan').disabled).toBe(false)
    expect(fx.tool('Cached Plan').disabled).toBe(false)
    expect(fx.paletteEnabled()).toEqual([true, true, true, true])

    await act(async () => { fx.deliver(liveTable(2, [two[0]])); await settled() })
    expect(fx.lastView().currentSelection()).toBeUndefined()
    expect(fx.tool('Live Plan').disabled).toBe(true)
    expect(fx.tool('Cached Plan').disabled).toBe(true)
    expect(fx.paletteEnabled()).toEqual([false, false, false, false])

    await act(async () => { fx.deliver(liveTable(2, two)); await settled() })
    expect(fx.lastView().currentSelection()).toBeUndefined()

    // Ctrl+Space from a picked cell selects column 0, and clicking header 2 selects column 2.
    await act(async () => {
      fx.lastView().key(new KeyboardEvent('keydown', { key: 'ArrowDown' }))
      expect(fx.lastView().key(new KeyboardEvent('keydown', { key: ' ', code: 'Space', ctrlKey: true }))).toBe(true)
      await settled()
    })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 0 }, focus: { column: 0 } }])
    await act(async () => { fx.press(fx.headerCenterX(2), 6); await settled() })
    expect(fx.lastView().currentSelection()?.blocks).toMatchObject([{ kind: 'columns', anchor: { column: 2 }, focus: { column: 2 } }])
  })
})
