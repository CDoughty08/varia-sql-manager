// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ActivityMonitor from '../src/renderer/src/activity/ActivityMonitor'
import { paneFloor, splitRange, stackedPanes } from '../src/renderer/src/activity/ActivityMonitorService'
import { PaneStatus, type PaneProblem } from '../src/renderer/src/activity/panes/PaneState'
import { useSessionRows } from '../src/renderer/src/activity/panes/useSessionRows'
import { clearUnexpectedErrors, getUnexpectedErrors } from '../src/renderer/src/core/errors'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import { activityPanes, liveColumnId } from '../src/shared/activity/catalog'
import type { ActivityDetailsResult } from '../src/shared/activity/schema'
import { commandDescriptor } from '../src/shared/commands/catalog'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { browserChartEnvironment } from '../src/renderer/src/live/ChartView'
import type { LiveGrid } from '../src/renderer/src/live/LiveGrid'
import type { LiveSnapshot, LiveTable } from '../src/renderer/src/live/LiveService'
import { MetricRing } from '../src/renderer/src/live/ring'
import { seriesIndex } from '../src/renderer/src/activity/tiles'
import { descriptor, fakeResultClient } from './fixtures/results'
import { connectionInfo, workbenchFixture } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

async function monitor(patch: (snapshot: LiveSnapshot) => LiveSnapshot = snapshot => snapshot) {
  const fixture = workbenchFixture(), host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
  cleanups.push(() => fixture.dispose(), () => { act(() => root.unmount()); host.remove() })
  fixture.connect(connectionInfo('c1'))
  const documentId = fixture.activity.open('c1')
  const { handle } = fixture.liveViews.last
  let shown = patch(handle.getSnapshot())
  // As the app places it (core/workbench.ts): the monitor's first control.
  vi.spyOn(fixture.activity, 'focusView').mockImplementation(() => host.querySelector<HTMLElement>('[data-activity-focus]')?.focus())
  vi.spyOn(handle, 'getSnapshot').mockImplementation(() => shown)
  const workbench = { ...fixture, theme: { getSnapshot: () => ({ active: { colors: {} } }), subscribe: () => () => {}, accent: () => undefined } } as unknown as Workbench
  const draw = () => act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ActivityMonitor, { documentId }) })) })
  await draw()
  return { ...fixture, workbench, host, documentId, leave: () => act(async () => { root.render(null) }), show: async (next: LiveSnapshot) => { shown = next; await draw() } }
}

/** A probe's table of two rows, each its own result, so its grid draws. */
const twoRows = () => {
  const results = fakeResultClient(), ids = new Map<string, number>()
  return (probe: LiveTable['probe'], index = 0): LiveTable => {
    const key = `${probe}:${index}`, id = ids.get(key) ?? ids.size + 1
    ids.set(key, id)
    const result = descriptor(id)
    return { probe, index, mode: 'snapshot', descriptor: result, handle: results.open(result) }
  }
}

const late = (state: 'failing' | 'fresh') => (snapshot: LiveSnapshot): LiveSnapshot => ({ ...snapshot, status: 'live', probes: { 'activity.overview': {
  state, intervalMs: 2_000, effectiveIntervalMs: 2_000, lastSampleAt: Date.now() - (state === 'fresh' ? 0 : 9_000),
  ...state === 'failing' ? { error: { probe: 'activity.overview', code: 'BLOCKED', message: 'The overview waited too long for a lock.', retryInMs: 4_000, terminal: false } } : {}
} } })

describe('Activity Monitor page', () => {
  it('says why a sample failed from the header\'s Stale chip, with nothing mounted above the tiles', async () => {
    const { host } = await monitor(late('failing'))
    expect(host.querySelector('.activity-banner')).toBeNull()
    const chip = host.querySelector<HTMLButtonElement>('button.stale-badge')!
    expect(chip.textContent).toContain('Stale')
    await act(async () => { chip.click() })
    expect(document.body.textContent).toContain('Overview: The overview waited too long for a lock.')
    expect(host.querySelector('.activity-banner')).toBeNull()
  })

  it('says a probe that stopped for good has stopped, and leaves the overview\'s reason to the permission banner', async () => {
    const denied = (probe: 'activity.overview' | 'activity.sessions') => ({ state: 'failing', intervalMs: 2_000, effectiveIntervalMs: 2_000, lastSampleAt: Date.now() - 9_000,
      error: { probe, code: 'PERMISSION_DENIED', message: 'Denied.', retryInMs: 0, terminal: true } }) as const
    const fx = await monitor(snapshot => ({ ...snapshot, status: 'live', probes: { 'activity.overview': denied('activity.overview'), 'activity.sessions': denied('activity.sessions') } }))
    expect(fx.host.querySelector('.activity-banner')).not.toBeNull()
    expect(fx.host.querySelector('.activity-state > [role="status"]')!.textContent).toBe('Sessions: Denied.')
    await act(async () => { fx.host.querySelector<HTMLButtonElement>('button.stale-badge')!.click() })
    expect(document.body.textContent).toContain('Overview: Denied.')
    expect(document.body.textContent).toContain('Sampling has stopped until you choose Refresh Now.')
    expect(document.body.textContent).not.toContain('keeps trying')
  })

  it('puts the focus back where it was when Details closes, and leaves it alone when it had moved on', async () => {
    const fx = await monitor()
    const session = { sessionId: 57, loginTime: '2026-11-09T08:00:00.000', hostProcessId: 4100 }, button = [...fx.host.querySelectorAll('button')].find(item => !item.disabled)!
    const panel = () => fx.host.querySelector<HTMLElement>('.activity-details')
    act(() => button.focus())
    await act(async () => { fx.activity.openDetails(fx.documentId, session) })
    expect(document.activeElement).toBe(panel())
    await act(async () => { fx.activity.closeDetails(fx.documentId) })
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(button)
    await act(async () => { fx.activity.openDetails(fx.documentId, session) })
    const other = document.body.appendChild(document.createElement('input'))
    cleanups.push(() => other.remove())
    act(() => other.focus())
    await act(async () => { fx.activity.closeDetails(fx.documentId) })
    expect(document.activeElement).toBe(other)
  })

  it('puts the focus in the monitor when Details closes after a tab switch, which mounted it with the focus on another tab', async () => {
    const fx = await monitor(), other = document.body.appendChild(document.createElement('button'))
    cleanups.push(() => other.remove())
    await act(async () => { fx.activity.openDetails(fx.documentId, { sessionId: 57, loginTime: '2026-11-09T08:00:00.000', hostProcessId: 4100 }) })
    await fx.leave()
    act(() => other.focus())
    await fx.show(fx.liveViews.last.handle.getSnapshot())
    expect(document.activeElement).toBe(fx.host.querySelector('.activity-details'))
    await act(async () => { fx.activity.closeDetails(fx.documentId) })
    expect(document.activeElement).toBe(fx.host.querySelector('[data-activity-focus]'))
  })

  it('keeps the focus in the monitor when what had it goes by itself', async () => {
    const start = (fx: { host: HTMLElement }) => fx.host.querySelector('[data-activity-focus]')
    // Details, opened from a control that has gone since.
    const fx = await monitor(), hide = fx.host.querySelector<HTMLButtonElement>('.activity-chart-close')!
    act(() => hide.focus())
    await act(async () => { fx.activity.openDetails(fx.documentId, { sessionId: 57, loginTime: '2026-11-09T08:00:00.000', hostProcessId: 4100 }) })
    await act(async () => { fx.activity.toggleTile(fx.documentId, fx.activity.get(fx.documentId)!.expanded[0]!) })
    expect(hide.isConnected).toBe(false)
    await act(async () => { fx.activity.closeDetails(fx.documentId) })
    expect(document.activeElement).toBe(start(fx))
    // The Stale chip, then its popover, as a sample succeeds.
    for (const inside of [false, true]) {
      const stale = await monitor(late('failing')), chip = stale.host.querySelector<HTMLButtonElement>('button.stale-badge')!
      act(() => chip.focus())
      if (inside) {
        await act(async () => { chip.click() })
        act(() => document.querySelector<HTMLButtonElement>('.activity-stale-popover button')!.focus())
      }
      expect(document.activeElement === chip).toBe(!inside)
      await stale.show(late('fresh')(stale.liveViews.last.handle.getSnapshot()))
      expect([chip.isConnected, document.querySelector('.activity-stale-popover')]).toEqual([false, null])
      expect(document.activeElement, inside ? 'popover' : 'chip').toBe(start(stale))
    }
  })

  it('keeps the focus in the pane as a buffer pool snapshot starts, ends and is cancelled', async () => {
    const fx = await monitor(live => ({ ...live, status: 'live' }))
    await act(async () => {
      fx.activity.setPane(fx.documentId, 'primary', 'tempdbMemory')
      fx.activity.setTempDbMemoryView(fx.documentId, 'bufferPool')
    })
    const pane = fx.host.querySelector<HTMLElement>('[data-activity-grid="tempdbMemory"]')!, own = () => pane.querySelector<HTMLButtonElement>('.scroll-strip-end .activity-tool')!
    const press = (name: string) => { const button = [...pane.querySelectorAll<HTMLButtonElement>('[data-activity-buffer-pool] button')].find(item => item.textContent === name)!; act(() => button.focus()); expect(document.activeElement).toBe(button); return button }
    const answers: ((value: Awaited<ReturnType<typeof fx.api.activityBufferPoolSnapshot>>) => void)[] = []
    fx.api.activityBufferPoolSnapshot.mockImplementation(() => new Promise(resolve => { answers.push(resolve) }))
    const start = () => act(async () => { void fx.activity.captureBufferPoolSnapshot(fx.documentId) })
    act(() => own().focus())
    expect(document.activeElement).toBe(own())
    await start()
    expect([document.activeElement, own().textContent]).toEqual([own(), 'Cancel Snapshot'])
    // Cancelled from the toolbar, and started again from the page of a failed one, whose button goes with it.
    await act(async () => { own().click() })
    expect([document.activeElement, own().textContent]).toEqual([own(), 'Capture Buffer Pool Snapshot…'])
    await start()
    await act(async () => { answers.at(-1)!({ ok: false, error: 'Snapshot timed out.', code: 'TIMEOUT' }) })
    const again = press('Try Again')
    await act(async () => { again.click() })
    expect([document.activeElement, own().textContent]).toEqual([own(), 'Cancel Snapshot'])
    await act(async () => { answers.at(-1)!({ ok: true, value: { databases: [], totalCachedMb: 0, totalDirtyMb: 0, totalFreeSpaceMb: 0, totalPages: 0, truncated: false, elapsedMs: 1 } }) })
    expect(fx.activity.get(fx.documentId)!.bufferPool.status).toBe('ready')
    expect(document.activeElement).toBe(own())
  })

  it('closes Details with Escape from anywhere in the monitor, and Tab passes over what it covers', async () => {
    const fx = await monitor(), session = { sessionId: 57, loginTime: '2026-11-09T08:00:00.000', hostProcessId: 4100 }
    await act(async () => { fx.activity.openDetails(fx.documentId, session) })
    const panel = () => fx.host.querySelector<HTMLElement>('.activity-details')
    const toggles = [...fx.host.querySelectorAll<HTMLElement>('.activity-tile-toggle')]
    // The flyout from x 700; the tile buttons 100 px apart, so it covers the last ones.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const at = toggles.indexOf(this as HTMLElement), [left, width] = this === panel() ? [700, 300] : at < 0 ? [0, 10] : [100 + at * 100, 26]
      return { left, right: left + width, width, top: 0, bottom: 20, height: 20, x: left, y: 0 } as DOMRect
    })
    cleanups.push(() => vi.restoreAllMocks())
    const press = (key: string, init: KeyboardEventInit = {}) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })) })
    act(() => toggles[5]!.focus())
    await press('Tab')
    act(() => toggles[6]!.focus())
    expect(toggles).not.toContain(document.activeElement)
    expect(document.activeElement).not.toBe(document.body)
    act(() => toggles[5]!.focus())
    await press('Tab', { shiftKey: true })
    act(() => toggles[6]!.focus())
    expect(document.activeElement).toBe(toggles[5])
    // A press on what is left of a covered control takes the focus there, even right after a Tab.
    await press('Tab')
    act(() => { toggles[6]!.dispatchEvent(new Event('pointerdown', { bubbles: true })); toggles[6]!.focus() })
    expect(document.activeElement).toBe(toggles[6])
    act(() => toggles[5]!.focus())
    await press('Escape', { shiftKey: true })
    expect(panel()).not.toBeNull()
    // The Escape that ends an input method's composition is not the page's.
    await press('Escape', { isComposing: true })
    expect(panel()).not.toBeNull()
    await press('Escape')
    expect(panel()).toBeNull()
    expect(document.activeElement).toBe(toggles[5])
  })

  it('gives a pane\'s failure in its status line, which reads the counts alone otherwise', async () => {
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const draw = (problem: PaneProblem | undefined, hasRows: boolean) => act(async () => { root.render(createElement(PaneStatus, { problem, hasRows, children: '3 sessions' })) })
    await draw(undefined, true)
    expect(host.textContent).toBe('3 sessions')
    await draw({ kind: 'failing', code: 'BLOCKED', message: 'Blocked by a lock.' }, true)
    expect(host.textContent).toBe('Rows from the last good sample: Blocked by a lock. · 3 sessions')
    expect(host.querySelector('p')!.title).toBe('Rows from the last good sample: Blocked by a lock.')
    expect(host.querySelector('[role="status"]')!.textContent).not.toContain('3 sessions')
    // Without rows the pane's own surface says it.
    await draw({ kind: 'failing', code: 'BLOCKED', message: 'Blocked by a lock.' }, false)
    expect(host.textContent).toBe('3 sessions')
  })

  const verb = (host: HTMLElement, command: string) => host.querySelector<HTMLButtonElement>(`[data-command="${command}"]`)!
  const tool = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLButtonElement>('.activity-tool')].find(button => button.textContent === name)!

  it('keeps the filter box and Clear filters out of the part of the Sessions toolbar that scrolls', async () => {
    const { host } = await monitor()
    for (const control of ['input[type="search"]', '[aria-label="Clear Filters"]']) expect(host.querySelector(`.activity-pane-strip ${control}`)!.closest('.scroll-strip-end'), control).not.toBeNull()
  })

  it('offers the same minute interval in the header and Set Refresh Interval', async () => {
    const fx = await monitor()
    const minute = fx.host.querySelector('[aria-label="Refresh Interval"] option[value="60"]')!
    expect(minute.textContent).toBe('Every 1 min')
    await act(async () => { await fx.commands.execute('activity.setInterval', { tabId: fx.documentId }, 'palette') })
    expect(fx.quickInput.getSnapshot().rows.find(row => row.item.id === '60')?.item.label).toBe(minute.textContent)
  })

  it('keeps both plan actions at the end of the toolbar in either session table', async () => {
    const fx = await monitor()
    for (const pane of ['processes', 'activeQueries'] as const) {
      await act(async () => { fx.activity.setPane(fx.documentId, 'primary', pane) })
      for (const name of ['Live Plan', 'Cached Plan']) expect(tool(fx.host, name).closest('.scroll-strip-end'), pane).not.toBeNull()
    }
  })

  it('says the filter in the filter box\'s tooltip, the only words an icon-sized box has', async () => {
    const { host } = await monitor(), box = host.querySelector<HTMLInputElement>('.activity-filter-box input')!
    const title = () => box.closest<HTMLElement>('[title]')!.title
    expect(title()).toMatch(/^Filter Sessions\n/)
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, 'app_orders')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(title()).toMatch(/^Filter Sessions: app_orders\n/)
    // What the stylesheet lights the icon by.
    expect(box.placeholder).not.toBe('')
  })

  it('draws the plan commands with the icons their menu has, which tell them apart', async () => {
    const { host } = await monitor()
    const icons = (['viewLivePlan', 'viewCachedPlan'] as const).map(id => commandDescriptor(`activity.${id}`).icon)
    expect(new Set(icons).size).toBe(2)
    expect(['Live Plan', 'Cached Plan'].map(name => tool(host, name).querySelector('[data-icon]')!.getAttribute('data-icon'))).toEqual(icons)
  })

  it('disables what a stopped monitor cannot do, says why, and counts no rows it lost', async () => {
    const live = (snapshot: LiveSnapshot): LiveSnapshot => ({ ...snapshot, status: 'live' })
    const fx = await monitor(live), { handle } = fx.liveViews.last
    vi.spyOn(handle, 'table').mockImplementation(twoRows())
    await fx.show(live(handle.getSnapshot()))
    const count = () => fx.host.querySelector('.activity-pane-status')!.textContent
    expect(count()).toMatch(/^2 sessions/)
    expect([verb(fx.host, 'activity.togglePause').disabled, verb(fx.host, 'activity.refresh').disabled]).toEqual([false, false])
    expect(tool(fx.host, 'Live Plan').title).toContain('Select a session first.')
    await fx.show({ ...handle.getSnapshot(), status: 'ended', ended: { ended: 'failed', ticks: 4, elapsedMs: 1 }, error: { code: 'SQL_ERROR', message: 'It failed.' } })
    for (const button of [verb(fx.host, 'activity.togglePause'), verb(fx.host, 'activity.refresh'), tool(fx.host, 'Live Plan'), tool(fx.host, 'Cached Plan')]) {
      expect(button.disabled, button.textContent!).toBe(true)
      expect(button.title).toContain('The monitor has stopped sampling.')
      expect(button.title).not.toContain('Select a session')
    }
    expect(count()).toBe('Stopped')
    // The palette's greyed rows say the same.
    for (const id of ['viewLivePlan', 'viewCachedPlan', 'sessionDetails', 'killProcess'] as const) {
      expect([fx.commands.isEnabled(`activity.${id}`), fx.commands.unavailableReason(`activity.${id}`)], id).toEqual([false, 'The monitor has stopped sampling.'])
    }
    fx.activity.togglePause(fx.documentId)
    expect(fx.activity.get(fx.documentId)?.paused).toBe(false)
  })

  it('says a paused monitor must resume before Refresh Now', async () => {
    const fx = await monitor(snapshot => ({ ...snapshot, status: 'live' })), refresh = () => verb(fx.host, 'activity.refresh')
    const pause = () => act(async () => { fx.activity.togglePause(fx.documentId) })
    expect([refresh().disabled, refresh().title.includes('Resume sampling first.')]).toEqual([false, false])
    await pause()
    expect([refresh().disabled, verb(fx.host, 'activity.togglePause').disabled]).toEqual([true, false])
    expect(refresh().title).toContain('Resume sampling first.')
    await pause()
    expect([refresh().disabled, refresh().title.includes('Resume sampling first.')]).toEqual([false, false])
  })

  it('counts no rows in any pane once the monitor stopped, and says why once', async () => {
    const fx = await monitor(snapshot => ({ ...snapshot, status: 'live' })), { handle } = fx.liveViews.last
    vi.spyOn(handle, 'table').mockImplementation(twoRows())
    clearUnexpectedErrors()
    // Drawn anew, as a grid built before its table waits for a tick.
    await fx.leave()
    const running = handle.getSnapshot()
    const views = [...activityPanes.filter(pane => pane !== 'tempdbMemory').map(pane => [pane, undefined] as const), ...(['tempdbSpace', 'tempdbSessions', 'memoryClerks'] as const).map(view => ['tempdbMemory', view] as const)]
    for (const [pane, view] of views) {
      const lines = () => ['.activity-pane-rows > .activity-note', '.activity-pane-status'].flatMap(line => [...fx.host.querySelectorAll(`[data-activity-grid="${pane}"] ${line}`)].map(found => found.textContent))
      await act(async () => {
        fx.activity.setPane(fx.documentId, 'primary', pane)
        if (view) fx.activity.setTempDbMemoryView(fx.documentId, view)
      })
      await fx.show(running)
      const grid = () => fx.host.querySelector<HTMLElement>(`[data-activity-grid="${pane}"] [role="grid"]`), tab = fx.host.querySelector(`[data-activity-region="primary"] [data-activity-pane="${pane}"]`)
      expect(lines(), `${pane} ${view}`).toEqual([expect.stringMatching(/\b2 /)])
      expect(grid(), `${pane} ${view}`).not.toBeNull()
      for (const status of ['ended', 'lost'] as const) {
        await fx.show(running)
        act(() => grid()!.focus())
        expect(document.activeElement).toBe(grid())
        await fx.show({ ...running, status })
        expect(lines(), `${pane} ${view} ${status}`).toEqual(['No rows: the monitor stopped sampling.', 'Stopped'])
        // Under the note a grid would still count its rows for a screen reader, and offer its menu on them.
        expect([grid(), document.activeElement], `${pane} ${view} ${status}`).toEqual([null, tab])
      }
    }
    expect(getUnexpectedErrors().entries).toEqual([])
  })

  const pickedFirst = { entry: 'live', active: { row: 0, column: 0 }, blocks: [{ kind: 'cells', anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } }] }
  it('offers nothing on a row still selected when the monitor stops', async () => {
    const live = (snapshot: LiveSnapshot): LiveSnapshot => ({ ...snapshot, status: 'live' })
    const fx = await monitor(live), { handle } = fx.liveViews.last
    const snapshot = { newRows: 0, following: true, lost: false, selection: pickedFirst, activeKey: '57' }
    const cells = Object.fromEntries(Object.entries({ sessionId: '57', loginTime: '2026-11-09T08:00:00.000', hostProcessId: '4100' }).map(([id, value]) => [liveColumnId('sessions', id), value]))
    const grid = { getSnapshot: () => snapshot, subscribe: () => () => {}, activeRow: async () => (cells), peekActiveRow: () => cells } as unknown as LiveGrid
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const Rows = () => { const { onGrid } = useSessionRows(fx.documentId, 'sessions'); useEffect(() => onGrid(grid), [onGrid]); return null }
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fx.workbench, children: createElement(Rows) })) })
    const enabled = () => (['viewLivePlan', 'viewCachedPlan', 'sessionDetails', 'killProcess'] as const).map(id => fx.commands.isEnabled(`activity.${id}`))
    expect(enabled()).toEqual([true, true, true, true])
    await fx.show({ ...handle.getSnapshot(), status: 'ended', ended: { ended: 'failed', ticks: 4, elapsedMs: 1 }, error: { code: 'SQL_ERROR', message: 'It failed.' } })
    expect(enabled()).toEqual([false, false, false, false])
  })

  it('offers the job actions on the row a right-click has just made active only when it runs a job, before its read lands', async () => {
    const fx = await monitor(snapshot => ({ ...snapshot, status: 'live' }))
    const row = (values: Record<string, string>) => Object.fromEntries(Object.entries({ loginTime: '2026-11-09T08:00:00.000', hostProcessId: '4100', ...values }).map(([id, value]) => [liveColumnId('sessions', id), value]))
    const rows = {
      plain: row({ sessionId: '57', application: 'app_orders' }),
      job: row({ sessionId: '61', application: 'SQLAgent - TSQL JobStep (Job 0x1D2C3B4A5E6F40718293A4B5C6D7E8F9 : Step 2)', job: 'Nightly, step 2', jobName: 'Nightly' }),
      pool: row({ sessionId: '63', application: 'Varia SQL Manager - Activity Monitor', varia: 'Varia Activity Monitor' })
    }
    // The read of the row clicked never answers here: the menu asks before it can.
    let cells: Record<string, string> | undefined
    const grid = { getSnapshot: () => ({ newRows: 0, following: true, lost: false, selection: pickedFirst }), subscribe: () => () => {}, activeRow: () => new Promise(() => {}), peekActiveRow: () => cells } as unknown as LiveGrid
    const host = document.body.appendChild(document.createElement('div')), root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    const Rows = () => { const { onGrid } = useSessionRows(fx.documentId, 'sessions'); useEffect(() => onGrid(grid), [onGrid]); return null }
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench: fx.workbench, children: createElement(Rows) })) })
    const enabled = (active?: Record<string, string>) => { cells = active; return (['openJob', 'stopJob', 'killProcess', 'sessionDetails'] as const).map(id => fx.commands.isEnabled(`activity.${id}`)) }
    expect(enabled(rows.plain)).toEqual([false, false, true, true])
    expect(enabled(rows.job)).toEqual([true, true, true, true])
    expect(enabled(rows.pool)).toEqual([false, false, false, true])
    // A row not in memory yet turns nothing off: the action reads it again.
    expect(enabled()).toEqual([true, true, true, true])
  })

  it('disables what needs the connection in Details and Buffer Pool once it is gone, and says why', async () => {
    const result = { sessionId: 57, readAt: new Date(2026, 10, 9, 14, 5, 0).toISOString(), elapsedMs: 12, state: 'present', session: { sessionId: 57, loginTime: '2026-11-09T08:00:00.000' } } as unknown as ActivityDetailsResult
    const fx = await monitor(snapshot => ({ ...snapshot, status: 'live' }))
    fx.api.activityDetails.mockImplementation(async () => ({ ok: true, value: result }))
    await act(async () => {
      fx.activity.setPane(fx.documentId, 'primary', 'tempdbMemory')
      fx.activity.setTempDbMemoryView(fx.documentId, 'bufferPool')
      fx.activity.openDetails(fx.documentId, { sessionId: 57, loginTime: '2026-11-09T08:00:00.000', hostProcessId: 4100 })
    })
    const details = fx.host.querySelector<HTMLElement>('.activity-details')!
    expect(details.querySelector('.activity-details-foot')!.textContent).toBe('Read at 14:05:00 in 12 ms')
    const needing = () => [...['View Live Plan', 'View Cached Plan', 'Refresh Details'].map(name => details.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!), ...details.querySelectorAll<HTMLButtonElement>('.activity-details-load button'),
      ...[...fx.host.querySelectorAll<HTMLButtonElement>('[data-activity-grid="tempdbMemory"] button')].filter(button => button.textContent === 'Capture Buffer Pool Snapshot…')]
    expect(needing().map(button => button.disabled)).toEqual([false, false, false, false, false])
    await act(async () => { fx.connections.remove('c1') })
    await fx.show({ ...fx.liveViews.last.handle.getSnapshot(), status: 'ended', ended: { ended: 'disconnected', ticks: 1, elapsedMs: 1 } })
    expect(needing()).toHaveLength(5)
    for (const button of needing()) expect([button.disabled, button.title.includes('Reconnect to the server first.')], button.ariaLabel ?? button.textContent!).toEqual([true, true])
  })

  it('leaves the focus alone when the TempDB & Memory pane is shown', async () => {
    const fx = await monitor()
    act(() => (document.activeElement as HTMLElement | null)?.blur())
    await act(async () => { fx.activity.setPane(fx.documentId, 'secondary', 'tempdbMemory') })
    expect(fx.host.querySelector('[data-activity-grid="tempdbMemory"]')).not.toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it('shows an ordinary disconnect as a state, with Reconnect', async () => {
    const { host } = await monitor(snapshot => ({ ...snapshot, status: 'ended', ended: { ended: 'disconnected', ticks: 1, elapsedMs: 1 } }))
    const banner = host.querySelector('.activity-banner')!
    expect([banner.querySelector('[data-icon="error"], .codicon-error'), banner.hasAttribute('data-state')]).toEqual([null, true])
    expect([...banner.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Reconnect…'])
  })

  it('keeps the sample cost in the header, a dash before the first sample and the last one while paused', async () => {
    const probe = (state: string, costMs?: number) => ({ 'activity.overview': { state, intervalMs: 2_000, effectiveIntervalMs: 2_000, ...costMs === undefined ? {} : { costMs } } }) as unknown as LiveSnapshot['probes']
    const fx = await monitor(snapshot => ({ ...snapshot, probes: probe('fresh') })), { handle } = fx.liveViews.last
    const cost = () => fx.host.querySelector('.activity-cost-value')!.textContent
    expect(cost()).toBe('—')
    await fx.show({ ...handle.getSnapshot(), status: 'live', probes: probe('fresh', 12) })
    expect(cost()).toBe('12 ms')
    await fx.show({ ...handle.getSnapshot(), status: 'paused', probes: probe('paused', 12) })
    expect(cost()).toBe('12 ms')
    // A tab switch mounts the page anew.
    const again = await monitor(snapshot => ({ ...snapshot, status: 'paused', probes: probe('paused', 12) }))
    expect(again.host.querySelector('.activity-cost-value')!.textContent).toBe('12 ms')
    expect(again.host.querySelector<HTMLElement>('.activity-cost')!.title).toContain('When it last sampled:\nOverview: 12 ms')
  })

  it('swaps a chart for its table from the card\'s title row, and says what a press shows', async () => {
    const { host } = await monitor()
    const card = host.querySelector<HTMLElement>('.activity-chart')!, toggle = card.querySelector<HTMLButtonElement>('.activity-chart-head > .live-chart-toggle')!
    expect([card.querySelectorAll('.live-chart-toggle').length, toggle.textContent, card.querySelector('.activity-chart-caption')!.textContent]).toEqual([1, 'View as Table', ''])
    expect(toggle.dataset.label).toBe('View as Chart')
    // Both are cut in a narrow card: the pointer reads them whole.
    const heading = card.querySelector<HTMLElement>('.activity-chart-title')!
    expect(heading.title).toBe(heading.textContent)
    await act(async () => { toggle.click() })
    expect([toggle.textContent, card.querySelector('.activity-chart-caption')!.textContent]).toEqual(['View as Chart', 'no samples yet'])
    expect(toggle.dataset.label).toBe('View as Table')
    expect(card.querySelector<HTMLElement>('.activity-chart-caption > span')!.title).toBe('no samples yet')
    // The rows have the whole plot: no caption line of their own over them.
    expect([card.querySelector('.live-chart-table-room') !== null, card.querySelector('.live-chart-table-caption')]).toEqual([true, null])
    await act(async () => { toggle.click() })
    expect([toggle.textContent, card.querySelector('.live-chart-table-room')]).toEqual(['View as Table', null])
  })

  it('asks before a buffer pool snapshot in a dialog, which closes when the server goes', async () => {
    const fx = await monitor(), dialog = () => document.querySelector('[role="alertdialog"], .sub-dialog')
    await act(async () => { fx.activity.askBufferPoolSnapshot(fx.documentId) })
    expect(dialog()!.textContent).toContain('sys.dm_os_buffer_descriptors')
    expect([...dialog()!.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Capture Buffer Pool Snapshot', 'Cancel'])
    expect(document.activeElement?.textContent).toBe('Cancel')
    await act(async () => { fx.activity.cancelBufferPoolConfirm(fx.documentId) })
    expect(dialog()).toBeNull()
    await act(async () => { fx.activity.askBufferPoolSnapshot(fx.documentId) })
    await act(async () => { fx.connections.remove('c1') })
    expect(dialog()).toBeNull()
  })

  it('keeps room for the count on the Blocking tab, so blocking that starts or ends moves no tab', async () => {
    const fx = await monitor(), { handle } = fx.liveViews.last, at = seriesIndex('blockedSessions')
    const tab = () => fx.host.querySelector<HTMLElement>('[data-activity-pane="blocking"]')!, slots = () => fx.host.querySelectorAll('.activity-tab-count').length
    const blocked = async (count: number) => {
      const ring = new MetricRing(4, at + 1)
      ring.push(1_000, Array.from({ length: at + 1 }, (_, index) => index === at ? count : 0), 0)
      vi.spyOn(handle, 'ring').mockImplementation(() => ring)
      await fx.show({ ...handle.getSnapshot() })
      return [slots(), tab().querySelector('.activity-tab-count')!.textContent, tab().querySelector<HTMLElement>('.status-pill')?.title]
    }
    expect([await blocked(0), await blocked(2), await blocked(1_250), await blocked(0)]).toEqual([[2, '', undefined], [2, '2', '2 blocked sessions'], [2, '99+', '1,250 blocked sessions'], [2, '', undefined]])
    // The last sample stays in the ring; only a monitor that samples, or is paused, counts it.
    const counts = async (status: LiveSnapshot['status']) => { await fx.show({ ...handle.getSnapshot(), status }); return [slots(), tab().querySelector('.activity-tab-count')!.textContent] }
    await blocked(2)
    expect([await counts('live'), await counts('paused'), await counts('ended'), await counts('lost')]).toEqual([[2, '2'], [2, '2'], [2, ''], [2, '']])
  })

  it('puts the panes back to their first sizes with a double-click on the splitter', async () => {
    const { host } = await monitor(), splitter = host.querySelector<HTMLElement>('.activity-splitter')!
    // The shared sash gives it its size, cursor and touch behavior.
    expect(splitter.classList.contains('varia-sash')).toBe(true)
    const initial = splitter.getAttribute('aria-valuenow')
    await act(async () => { splitter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })) })
    expect(splitter.getAttribute('aria-valuenow')).not.toBe(initial)
    expect(splitter.title).toContain('Double-click to reset')
    await act(async () => { splitter.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(splitter.getAttribute('aria-valuenow')).toBe(initial)
  })

  it('leaves the splitter room at every height the stacked panes can have, and reports the limits it is drawn at', () => {
    for (const height of [stackedPanes.both, stackedPanes.comfortable, 500, 1_200]) {
      const { minimum, maximum } = splitRange(height), room = height - stackedPanes.splitter
      expect(maximum - minimum, `${height} px`).toBeGreaterThan(0.25)
      expect(minimum * room).toBeGreaterThanOrEqual(stackedPanes.pane - 0.01)
      expect((1 - maximum) * room).toBeGreaterThanOrEqual(stackedPanes.pane - 0.01)
    }
    // High contrast's scroll bar is thicker than the themed one: the floor grows with it, and the splitter still moves.
    expect([paneFloor(0), paneFloor(8), paneFloor(17)]).toEqual([142, 142, 151])
    const forced = splitRange(stackedPanes.both, paneFloor(17))
    expect(forced.minimum * (stackedPanes.both - stackedPanes.splitter)).toBeGreaterThanOrEqual(150.99)
    expect(forced.maximum - forced.minimum).toBeGreaterThan(0.15)
    expect(splitRange(1_200)).toEqual({ minimum: 0.25, maximum: 0.75 })
    expect(splitRange()).toMatchObject({ minimum: 0.25, maximum: 0.75 })
  })
})

describe('A chart\'s tooltip room', () => {
  it('ends at every box that would cut the tooltip off, not only at the window', () => {
    const place = (style: string, top: number, bottom: number, parent: HTMLElement) => {
      const element = parent.appendChild(document.createElement('div'))
      element.style.cssText = style
      element.getBoundingClientRect = () => ({ top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top }) as DOMRect
      return element
    }
    const room = (...parents: [string, number, number][]) => {
      let box: HTMLElement = document.body
      const outer = parents.map(([style, top, bottom]) => box = place(style, top, bottom, box))[0]
      // happy-dom names no overflow of its own, where a browser says visible.
      for (let parent: HTMLElement | null = box; parent; parent = parent.parentElement) parent.style.overflowY ||= 'visible'
      const { over, under } = browserChartEnvironment().room(place('', 200, 300, box))
      outer?.remove()
      return [over, under]
    }
    const window = [200, innerHeight - 300]
    expect(room(['', 190, 310])).toEqual(window)
    for (const style of ['overflow-y: hidden', 'overflow-y: auto', 'overflow-y: clip', 'contain: paint', 'contain: strict', 'contain: content']) expect(room([style, 190, 320]), style).toEqual([10, 20])
    // The nearest edge counts on each side, whichever box it is of, and never one beyond the window.
    expect(room(['overflow-y: auto', 150, 305], ['', 199, 301], ['overflow-y: hidden', 180, 400])).toEqual([20, 5])
    expect(room(['overflow-y: hidden', -50, 5000])).toEqual(window)
  })
})
