// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ActivityMonitor from '../src/renderer/src/activity/ActivityMonitor'
import { splitRange, stackedPanes } from '../src/renderer/src/activity/ActivityMonitorService'
import { PaneStatus, type PaneProblem } from '../src/renderer/src/activity/panes/PaneState'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import type { LiveSnapshot } from '../src/renderer/src/live/LiveService'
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
  vi.spyOn(handle, 'getSnapshot').mockImplementation(() => shown)
  const workbench = { ...fixture, theme: { getSnapshot: () => ({ active: { colors: {} } }), subscribe: () => () => {}, accent: () => undefined } } as unknown as Workbench
  const draw = () => act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ActivityMonitor, { documentId }) })) })
  await draw()
  return { ...fixture, host, documentId, show: async (next: LiveSnapshot) => { shown = next; await draw() } }
}

describe('Activity Monitor page', () => {
  it('says why a sample failed from the header\'s Stale chip, with nothing mounted above the tiles', async () => {
    const failing = (snapshot: LiveSnapshot): LiveSnapshot => ({ ...snapshot, status: 'live', probes: { 'activity.overview': {
      state: 'failing', intervalMs: 2_000, effectiveIntervalMs: 2_000, lastSampleAt: Date.now() - 9_000,
      error: { probe: 'activity.overview', code: 'BLOCKED', message: 'The overview waited too long for a lock.', retryInMs: 4_000, terminal: false }
    } } })
    const { host } = await monitor(failing)
    expect(host.querySelector('.activity-banner')).toBeNull()
    const chip = host.querySelector<HTMLButtonElement>('button.stale-badge')!
    expect(chip.textContent).toContain('Stale')
    await act(async () => { chip.click() })
    expect(document.body.textContent).toContain('Overview: The overview waited too long for a lock.')
    expect(host.querySelector('.activity-banner')).toBeNull()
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

  it('leaves the splitter room at every height the stacked panes can have, and reports the limits it is drawn at', () => {
    for (const height of [stackedPanes.both, stackedPanes.comfortable, 500, 1_200]) {
      const { minimum, maximum } = splitRange(height), room = height - stackedPanes.splitter
      expect(maximum - minimum, `${height} px`).toBeGreaterThan(0.25)
      expect(minimum * room).toBeGreaterThanOrEqual(stackedPanes.pane - 0.01)
      expect((1 - maximum) * room).toBeGreaterThanOrEqual(stackedPanes.pane - 0.01)
    }
    expect(splitRange(1_200)).toEqual({ minimum: 0.25, maximum: 0.75 })
    expect(splitRange()).toMatchObject({ minimum: 0.25, maximum: 0.75 })
  })
})
