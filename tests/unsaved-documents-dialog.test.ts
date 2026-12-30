// @vitest-environment happy-dom
// Save Changes, the one question about the unsaved documents a command closes: what it lists, and what each button answers.
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { windows } from '../src/renderer/src/core/windows'
import { WorkbenchProvider, useServiceSnapshot } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { UnsavedReviewService } from '../src/renderer/src/services/unsaved-review'
import RecoveryDialog from '../src/renderer/src/RecoveryDialog'
import { SnapshotStore } from '../src/renderer/src/core/store'
import UnsavedDocumentsDialog from '../src/renderer/src/UnsavedDocumentsDialog'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()) })

const listed = [{ id: 'a', name: 'a.sql', place: 'C:/a.sql' }, { id: 'b', name: 'b.sql', place: 'Not saved to a file' }]

function harness() {
  const unsavedReview = new UnsavedReviewService(), container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  function Host() {
    const documents = useServiceSnapshot(unsavedReview)
    return documents ? createElement(UnsavedDocumentsDialog, { documents }) : null
  }
  act(() => { root.render(createElement(WorkbenchProvider, { workbench: { unsavedReview } as unknown as Workbench, children: createElement(Host) })) })
  cleanups.push(() => { act(() => { root.unmount() }); unsavedReview.dispose(); container.remove() })
  const dialog = (page = document) => page.querySelector<HTMLElement>('[role="dialog"]')
  const press = (label: string) => act(async () => { [...dialog()!.querySelectorAll('button')].find(button => button.textContent === label)!.click() })
  const check = (label: string) => act(async () => { dialog()!.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!.click() })
  let answer: ReturnType<UnsavedReviewService['ask']> | undefined
  const ask = () => act(async () => { answer = unsavedReview.ask(listed) })
  return { unsavedReview, dialog, press, check, ask, answer: () => answer! }
}

describe('the Save Changes dialog', () => {
  it('lists every document with where it is kept, all selected, and starts on the button that saves them', async () => {
    const f = harness()
    await f.ask()
    expect([...f.dialog()!.querySelectorAll('tbody tr')].map(row => [...row.querySelectorAll('td')].slice(1).map(cell => cell.textContent))).toEqual([['a.sql', 'C:/a.sql'], ['b.sql', 'Not saved to a file']])
    expect([...f.dialog()!.querySelectorAll('input')].every(input => input.checked)).toBe(true)
    expect(document.activeElement?.textContent).toBe('Save Selected')
    const footer = [...f.dialog()!.querySelectorAll('button')].slice(-3).map(button => button.textContent)
    expect(footer).toEqual(['Save Selected', "Don't Save Any", 'Cancel'])
  })
  it('answers with the selected ones, with none, and with nothing for Cancel and Escape', async () => {
    const f = harness()
    await f.ask()
    await f.check('Save b.sql')
    await f.press('Save Selected')
    expect(await f.answer()).toEqual(new Set(['a']))
    expect(f.dialog()).toBeNull()
    await f.ask()
    await f.press("Don't Save Any")
    expect(await f.answer()).toEqual(new Set())
    await f.ask()
    await f.press('Cancel')
    expect(await f.answer()).toBeUndefined()
    await f.ask()
    await act(async () => { f.dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
    expect(await f.answer()).toBeUndefined()
  })
  it('keeps the file name separate from the part that shrinks in Save Changes and AutoRecover', async () => {
    const f = harness()
    const documents = [
      { id: 'a', name: 'Report', place: 'C:\\Users\\someone\\Documents\\SQL Server Management Studio\\Projects\\Sales\\report.sql' },
      { id: 'b', name: 'Totals', place: '/home/someone/Documents/SQL Server Management Studio/Projects/Sales/totals.sql' }
    ]
    await act(async () => { void f.unsavedReview.ask(documents) })
    const recovery = new SnapshotStore({ entries: documents.map(({ id, name, place }) => ({ id, name, path: place, savedAt: '2026-01-01T00:00:00Z' })) })
    const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: { recovery, documents: {} } as unknown as Workbench, children: createElement(RecoveryDialog) })) })
    cleanups.push(() => { act(() => { root.unmount() }); container.remove() })
    for (const dialog of [f.dialog()!, container]) {
      const files = [...dialog.querySelectorAll<HTMLTableCellElement>('tbody td:nth-child(3)')]
      expect(files.map(cell => cell.title)).toEqual(documents.map(item => item.place))
      expect(files.map(cell => cell.textContent)).toEqual(documents.map(item => item.place))
      expect(files.map(cell => cell.querySelector('.path-text-name')?.textContent)).toEqual(['report.sql', 'totals.sql'])
    }
  })
  it('keeps Tab inside, both ways', async () => {
    const f = harness()
    await f.ask()
    // Nothing is laid out here, and Tab skips what has no box.
    const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList)
    cleanups.push(() => rects.mockRestore())
    const buttons = [...f.dialog()!.querySelectorAll('button')], first = buttons[0]!, cancel = buttons.at(-1)!
    const tab = (from: HTMLElement, shiftKey = false) => {
      from.focus()
      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
      act(() => { from.dispatchEvent(event) })
      return [document.activeElement, event.defaultPrevented]
    }
    expect([first.getAttribute('aria-label'), cancel.textContent]).toEqual(['Close Save Changes', 'Cancel'])
    expect(tab(cancel)).toEqual([first, true])
    expect(tab(first, true)).toEqual([cancel, true])
    // Between them the browser moves it.
    expect(tab(first)).toEqual([first, false])
  })
  it('cannot save when nothing is selected', async () => {
    const f = harness()
    await f.ask()
    await f.check('Select all documents')
    expect([...f.dialog()!.querySelectorAll('button')].find(button => button.textContent === 'Save Selected')!.disabled).toBe(true)
  })
  it('shows Select all as mixed while only some are selected, as Recover Unsaved Documents does', async () => {
    const f = harness()
    await f.ask()
    const recovery = new SnapshotStore({ entries: listed.map(({ id, name }) => ({ id, name, savedAt: '2026-01-01T00:00:00Z' })) })
    const container = document.body.appendChild(document.createElement('div')), root = createRoot(container)
    act(() => { root.render(createElement(WorkbenchProvider, { workbench: { recovery, documents: {} } as unknown as Workbench, children: createElement(RecoveryDialog) })) })
    cleanups.push(() => { act(() => { root.unmount() }); container.remove() })
    for (const [dialog, all, one, other] of [[f.dialog()!, 'Select all documents', 'Save a.sql', 'Save b.sql'], [container, 'Select all documents', 'Recover a.sql', 'Recover b.sql']] as const) {
      const box = (label: string) => dialog.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
      const after = async (label: string) => { await act(async () => { box(label).click() }); return [box(all).checked, box(all).indeterminate] }
      expect([box(all).checked, box(all).indeterminate]).toEqual([true, false])
      expect(await after(one)).toEqual([false, true])
      expect(await after(other)).toEqual([false, false])
      expect(await after(one)).toEqual([false, true])
      expect(await after(all)).toEqual([true, false])
      expect(box(other).checked).toBe(true)
    }
  })
  it('opens in the window the command came from, and cancels when that window closes', async () => {
    const f = harness(), page = document.implementation.createHTMLDocument('Query window')
    const popout = Object.assign(new EventTarget(), { document: page, closed: false, focus: () => {} }) as unknown as Window
    Object.defineProperty(page, 'defaultView', { value: popout })
    page.hasFocus = () => true
    const added = windows.add(popout)
    cleanups.push(() => added.dispose())
    popout.dispatchEvent(new Event('pointerdown'))
    await f.ask()
    expect(f.dialog()).toBeNull()
    expect(f.dialog(page)!.parentElement!.parentElement).toBe(page.body)
    expect(page.activeElement?.textContent).toBe('Save Selected')
    // The main window's own page going away is not the popout's.
    let answered = false
    const settled = f.answer().then(answer => { answered = true; return answer })
    await act(async () => { window.dispatchEvent(new Event('pagehide')) })
    expect(answered).toBe(false)
    await act(async () => { popout.dispatchEvent(new Event('pagehide')) })
    expect(answered).toBe(true)
    expect(await settled).toBeUndefined()
    expect(f.dialog(page)).toBeNull()
  })
  it('cancels a question the workbench drops or replaces', async () => {
    const f = harness()
    await f.ask()
    const first = f.answer()
    await f.ask()
    expect(await first).toBeUndefined()
    await act(async () => { f.unsavedReview.dispose() })
    expect(await f.answer()).toBeUndefined()
  })
})
