// @vitest-environment happy-dom
// The toolbar's strip for result operations: its live region reads only what a tab says while it is shown (switching
// query tabs repeats nothing), and a Cancel that goes while it has the focus gives it to the tab's grid, not the page.
import { describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { OutputAnnouncer } from '../src/renderer/src/results/OutputPane'
import OperationStrip from '../src/renderer/src/results/OperationStrip'
import { ResultOperations } from '../src/renderer/src/results/operations'
import type { EntryKey } from '../src/renderer/src/results/ResultsService'
import { gridLimits as g } from '../src/renderer/src/grid/constants'
import { manualTimers } from './fixtures/workbench'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function fixture() {
  const timers = manualTimers(), clock = { now: 0 }
  const operations = new ResultOperations({ timers: timers.timers, now: () => clock.now })
  const tick = (ms: number) => act(() => { clock.now += ms; timers.advance(ms) })
  const store = { subscribe: () => () => {}, getSnapshot: () => ({}) }
  const workbench = { results: { ...store, operations }, compare: { ...store, getSnapshot: () => ({ announcements: new Map() }) },
    documents: { getSnapshot: () => ({ activeId: 'a' }) } } as unknown as Workbench
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const render = (tabId: string) => act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement('div', null, createElement(OperationStrip, { tabId }), createElement(OutputAnnouncer, { tabId, name: 'Test', key: tabId })) })) })
  const live = () => container.querySelector('[aria-live="polite"]')?.textContent
  return { operations, tick, render, live, container, root }
}

describe('operation strip', () => {
  it('reads out only what the shown tab says after it was shown, so switching tabs repeats nothing', () => {
    const { operations, tick, render, live, root } = fixture()
    const a = operations.begin('a', { kind: 'sort', target: 'Result 1', entry: 'e1' as EntryKey, cancel: () => a.end('cancelled') })
    render('a')
    tick(g.operationShowDelayMs)
    expect(live()).toBe('Sorting Result 1')
    act(() => { operations.cancel('a', a.id) })
    expect(live()).toBe('Sort canceled. The grid kept its previous order.')
    render('b')
    expect(live()).toBe('')
    // Back on the first tab: its last sentence is from before it was shown again, and stays unread.
    render('a')
    expect(live()).toBe('')
    act(() => root.unmount())
  })

  it('pulses for a click made while it shows, not for one refused before its popover opened', () => {
    const { operations, render, container, root } = fixture()
    operations.begin('a', { kind: 'sort', target: 'Result 1', entry: 'e1' as EntryKey, cancel: () => {} })
    operations.refused('a')
    render('a')
    const pulse = () => container.querySelector<HTMLElement>('.op-strip')!.dataset.pulse
    expect(pulse()).toBeUndefined()
    act(() => { operations.refused('a') })
    expect(pulse()).toBe('b')
    // One begun since the popover opened pulses for its first click.
    act(() => { operations.begin('a', { kind: 'filter', target: 'Result 2', entry: 'e2' as EntryKey, cancel: () => {} }) })
    act(() => { operations.refused('a', 'e2' as EntryKey) })
    expect([...container.querySelectorAll<HTMLElement>('.op-strip')].map(strip => strip.dataset.pulse)).toEqual(['b', 'a'])
    act(() => root.unmount())
    operations.dispose()
  })

  it('gives the focus to the tab grid when its focused Cancel goes', () => {
    const { operations, tick, render, container, root } = fixture()
    const grid = document.createElement('div')
    grid.tabIndex = 0
    grid.setAttribute('data-result-grid', '')
    grid.setAttribute('data-tab-id', 'a')
    document.body.append(grid)
    const op = operations.begin('a', { kind: 'filter', target: 'Result 1', entry: 'e1' as EntryKey, cancel: () => op.end('cancelled') })
    render('a')
    tick(g.operationShowDelayMs)
    const cancel = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel filter, Result 1"]')!
    act(() => { cancel.focus() })
    act(() => { cancel.click() })
    expect(cancel.isConnected).toBe(false)
    expect(document.activeElement).toBe(grid)
    // A Cancel the user left before its operation ended gives nothing: the focus stays where they put it.
    let next!: ReturnType<typeof operations.begin>
    act(() => { next = operations.begin('a', { kind: 'filter', target: 'Result 1', entry: 'e1' as EntryKey, cancel: () => {} }) })
    tick(g.operationShowDelayMs)
    const again = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel filter, Result 1"]')!
    act(() => { again.focus() })
    act(() => { again.blur() })
    act(() => { next.end('dropped') })
    expect(again.isConnected).toBe(false)
    expect(document.activeElement).not.toBe(grid)
    // Switching to another app blurs it too, but the user did not leave it: the grid takes the focus when it goes.
    let third!: ReturnType<typeof operations.begin>
    act(() => { third = operations.begin('a', { kind: 'filter', target: 'Result 1', entry: 'e1' as EntryKey, cancel: () => {} }) })
    tick(g.operationShowDelayMs)
    const last = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel filter, Result 1"]')!
    act(() => { last.focus() })
    const away = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    act(() => { last.blur() })
    away.mockRestore()
    act(() => { third.end('dropped') })
    expect(document.activeElement).toBe(grid)
    act(() => root.unmount())
    grid.remove()
  })
})
