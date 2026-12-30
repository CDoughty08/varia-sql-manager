// @vitest-environment happy-dom
// The pivot builder's foot: its waiting notes go into a live region mounted with the builder, outside the part marked
// busy while it builds, so a screen reader announces them.
import { describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { emptyDraft } from '../src/renderer/src/results/pivot'
import PivotPanel from '../src/renderer/src/results/PivotPanel'
import { windowedPivotText, type PivotTab } from '../src/renderer/src/results/PivotService'
import type { TabResults } from '../src/renderer/src/results/ResultsService'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('pivot builder', () => {
  it('announces waiting for a place and for a busy backend from a live region outside the busy controls', () => {
    const listeners = new Set<() => void>()
    let snapshot = { tabs: { t: { open: true, source: 'e1', sourceName: 'Result 1', draft: emptyDraft, running: false } as PivotTab }, info: new Map() }
    const set = (tab: Partial<PivotTab>) => act(() => { snapshot = { ...snapshot, tabs: { t: { ...snapshot.tabs.t, ...tab } as PivotTab } }; for (const listener of listeners) listener() })
    const pivot = { subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }, getSnapshot: () => snapshot, canPivot: () => true, cancel: vi.fn(), close: vi.fn(), run: vi.fn(), setDraft: vi.fn() }
    const results = { subscribe: () => () => {}, getSnapshot: () => 0, sortOf: () => undefined }
    const handle = { getSnapshot: () => ({ state: 'complete' }) }
    const descriptor = { kind: 'rows', rowsStored: 3, columns: [{ name: 'Region', dataType: 'nvarchar(10)', wire: 'text', nullable: true }] }
    const tab = { sets: [{ key: 'e1', number: 1, descriptor, handle, label: 'Result 1' }] } as unknown as TabResults
    const workbench = { pivot, results } as unknown as Workbench
    const container = document.createElement('div')
    const root = createRoot(container)
    act(() => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(PivotPanel, { tabId: 't', tab }) })) })
    const status = () => [...container.querySelectorAll('[role="status"]')].find(element => !element.classList.contains('error'))!
    const live = status()
    expect(live.textContent).toBe('')
    set({ running: true, queued: 'place' })
    // The same region, now saying why it waits, with no busy ancestor; the draft's controls are the busy part.
    expect(status()).toBe(live)
    expect(live.textContent).toBe('Waiting for other pivots and comparisons to finish: four build at once.')
    expect(live.closest('[aria-busy]')).toBeNull()
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    set({ queued: 'busy' })
    expect(live.textContent).toBe('The backend is busy, so the pivot is asked again in a moment.')
    set({ running: false, queued: undefined })
    expect(live.textContent).toBe('')
    expect(container.querySelector('[aria-busy]')).toBeNull()
    // The source is named as the service names it: with its number when another result of the run has its name.
    set({ sourceName: 'Totals (Result 1)', pivot: 'e9' })
    expect(container.querySelector('.pivot-source')!.textContent).toBe('Totals (Result 1)')
    expect(container.textContent).toContain('Building again replaces Pivot of Totals (Result 1) once the new one is built.')
    // The Pivot it replaces is named by its own title, fixed when made, though the source has since lost its number.
    ;(tab.sets as unknown[]).push({ key: 'e9', number: 2, descriptor: { ...descriptor, kind: 'pivot' }, handle, label: 'Pivot of Totals (Result 1)' } as never)
    set({ sourceName: 'Totals' })
    expect(container.querySelector('.pivot-source')!.textContent).toBe('Totals')
    expect(container.textContent).toContain('Building again replaces Pivot of Totals (Result 1) once the new one is built.')
    act(() => { root.unmount() })
  })
  it('says a refusal under Columns, scrolled into view, and leaves the foot to the button', () => {
    const snapshot = { tabs: { t: { open: true, source: 'e1', sourceName: 'Result 1', draft: { ...emptyDraft, column: 0 }, running: false, pivot: 'e9' } as PivotTab }, info: new Map() }
    let shown = snapshot
    const listeners = new Set<() => void>()
    const pivot = { subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }, getSnapshot: () => shown, canPivot: () => true, cancel: vi.fn(), close: vi.fn(), run: vi.fn(), setDraft: vi.fn() }
    const results = { subscribe: () => () => {}, getSnapshot: () => 0, sortOf: () => ({ view: { rows: 2 } }) }
    const tab = { sets: [{ key: 'e1', number: 1, descriptor: { kind: 'rows', rowsStored: 3, columns: [{ name: 'Region', dataType: 'nvarchar(10)', wire: 'text', nullable: true }] }, handle: { getSnapshot: () => ({ state: 'complete' }) }, label: 'Result 1' }] } as unknown as TabResults
    const container = document.createElement('div'), root = createRoot(container)
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {})
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: { pivot, results } as unknown as Workbench, children: createElement(PivotPanel, { tabId: 't', tab }) })) })
    const foot = container.querySelector('.pivot-foot')!, body = container.querySelector('.pivot-body')!
    expect(scrolled).not.toHaveBeenCalled()
    act(() => { shown = { ...snapshot, tabs: { t: { ...snapshot.tabs.t, error: 'Too many column groups.' } } }; for (const listener of listeners) listener() })
    const error = body.querySelector('[role="status"].error')!
    expect(error.textContent).toBe('Too many column groups.')
    expect(error.closest('section')!.querySelector('h3')!.textContent).toBe('Columns')
    expect(scrolled.mock.contexts).toContain(error)
    // Right under the choice it is about, before the hint: a short form has room for these two alone.
    expect(error.previousElementSibling!.getAttribute('aria-label')).toBe('Column Group')
    expect(error.nextElementSibling!.className).toBe('pivot-hint')
    // The explanations end the form, so the foot is as tall with them and an error as without.
    expect([...body.children].slice(-2).map(note => note.textContent)).toEqual(['The pivot reads the rows as the grid shows them, sorted and filtered.', 'Building again replaces Pivot of Result 1 once the new one is built.'])
    expect(foot.textContent).toBe('Build Pivot')
    scrolled.mockRestore()
    act(() => { root.unmount() })
  })
  it.each([
    // The whole section fits; the choice and the reason do; the reason runs past the bottom of the form under the choice.
    ['the section', 140, 0, { select: true, error: true }], ['the choice and the reason', 84, 0, { select: true, error: true }],
    ['the choice', 57, 0, { select: true, error: false }], ['the choice, from further down', 57, 230, { select: true, error: false }]
  ])('shows %s of a refusal in a form %i px tall', (_part, form, from, whole) => {
    // Where the parts are in the form's content: [top, height].
    const place = (element: Element): [number, number] => element.matches('section') ? [100, 130] : element.matches('select') ? [118, 24] : [142, 53]
    let top = from
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      const [at, height] = place(this), first = Math.min(at, at + height - form), last = Math.max(at, at + height - form)
      top = Math.min(Math.max(top, first), last)
    })
    const snapshot = { tabs: { t: { open: true, source: 'e1', sourceName: 'Result 1', draft: { ...emptyDraft, column: 0 }, running: false, error: 'Too many column groups.' } as PivotTab }, info: new Map() }
    const pivot = { subscribe: () => () => {}, getSnapshot: () => snapshot, canPivot: () => true, cancel: vi.fn(), close: vi.fn(), run: vi.fn(), setDraft: vi.fn() }
    const results = { subscribe: () => () => {}, getSnapshot: () => 0, sortOf: () => undefined }
    const tab = { sets: [{ key: 'e1', number: 1, descriptor: { kind: 'rows', rowsStored: 3, columns: [{ name: 'Region', dataType: 'nvarchar(10)', wire: 'text', nullable: true }] }, handle: { getSnapshot: () => ({ state: 'complete' }) }, label: 'Result 1' }] } as unknown as TabResults
    const container = document.createElement('div'), root = createRoot(container)
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: { pivot, results } as unknown as Workbench, children: createElement(PivotPanel, { tabId: 't', tab }) })) })
    const shown = (selector: string) => { const [at, height] = place(container.querySelector(selector)!); return at >= top && at + height <= top + form }
    expect({ select: shown('select[aria-label="Column Group"]'), error: shown('[role="status"].error') }).toEqual(whole)
    scrolled.mockRestore()
    act(() => { root.unmount() })
  })
  it.each([
    ['remote', 'complete', 'rows', windowedPivotText],
    ['memory', 'complete', 'plan', 'This result cannot be pivoted.'],
    ['memory', 'open', 'rows', 'Pivot this result after it finishes loading.']
  ])('says why a result held %s, %s, of %s cannot be pivoted, rather than offering to build it', (residence, state, kind, note) => {
    const snapshot = { tabs: { t: { open: true, source: 'e1', sourceName: 'Result 1', draft: emptyDraft, running: false } as PivotTab }, info: new Map() }
    const pivot = { subscribe: () => () => {}, getSnapshot: () => snapshot, canPivot: () => false, cancel: vi.fn(), close: vi.fn(), run: vi.fn(), setDraft: vi.fn() }
    const results = { subscribe: () => () => {}, getSnapshot: () => 0, sortOf: () => undefined }
    const handle = { getSnapshot: () => ({ state, residence }) }
    const descriptor = { kind, rowsStored: 0, columns: [{ name: 'Region', dataType: 'STRING', wire: 'text', nullable: true }] }
    const tab = { sets: [{ key: 'e1', number: 1, descriptor, handle, label: 'Result 1' }] } as unknown as TabResults
    const container = document.createElement('div')
    const root = createRoot(container)
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: { pivot, results } as unknown as Workbench, children: createElement(PivotPanel, { tabId: 't', tab }) })) })
    expect(container.textContent).toContain(note)
    if (note !== windowedPivotText) expect(container.textContent).not.toContain(windowedPivotText)
    act(() => { root.unmount() })
  })
})
