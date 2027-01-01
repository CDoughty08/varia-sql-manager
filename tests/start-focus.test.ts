// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startFocus } from '../src/renderer/src/core/start-focus'
import { buildPopoutRecord } from '../src/renderer/src/editor-groups/popout-window-host'
import { windows } from '../src/renderer/src/core/windows'

const cleanups: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] }) })
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren() })

/** A start whose query is drawn once `draw` is called; `front` says whether the window is the one in use. */
function start({ front = true, panel = true } = {}) {
  const state = { front, panel }, editor = document.createElement('textarea')
  vi.spyOn(document, 'hasFocus').mockImplementation(() => state.front)
  const focusMain = vi.fn(() => { if (!editor.isConnected) return false; editor.focus(); return true })
  const first = startFocus(() => ({ groups: { focusMain }, panes: { getSnapshot: () => ({ editor: state.panel }) } }))
  cleanups.push(() => first.dispose())
  return { state, editor, focusMain, first, draw: () => { document.body.append(editor) }, frames: () => vi.advanceTimersByTime(500) }
}

describe('the keyboard at the start', () => {
  it.each(['move', 'restore'])('recovers the main document when a query window returns focus after %s', transition => {
    const { first, state, editor, focusMain, draw, frames } = start()
    const field = document.body.appendChild(document.createElement('input'))
    if (transition === 'restore') field.focus()
    draw()
    first.begin()
    frames()
    expect(document.activeElement).toBe(transition === 'restore' ? field : editor)
    // The focused control left with a query window, after startup has already placed the keyboard.
    field.remove()
    editor.blur()
    state.front = false
    focusMain.mockClear()
    window.dispatchEvent(new Event('focus'))
    frames()
    expect(focusMain).not.toHaveBeenCalled()
    state.front = true
    window.dispatchEvent(new Event('focus'))
    frames()
    expect(document.activeElement).toBe(editor)
    // Re-entering with an existing focus or choosing a field as the window comes forward leaves it alone.
    document.body.append(field)
    field.focus()
    window.dispatchEvent(new Event('focus'))
    frames()
    expect(document.activeElement).toBe(field)
    field.blur()
    window.dispatchEvent(new Event('focus'))
    field.focus()
    frames()
    expect(document.activeElement).toBe(field)
    expect(focusMain).toHaveBeenCalledTimes(1)
  })

  it('leaves a modal, a new press, a closed editor and a disposed workbench alone on activation', () => {
    const { first, state, editor, focusMain, draw, frames } = start()
    draw()
    first.begin()
    frames()
    editor.blur()
    focusMain.mockClear()
    const dialog = document.body.appendChild(document.createElement('div'))
    dialog.setAttribute('aria-modal', 'true')
    window.dispatchEvent(new Event('focus'))
    frames()
    dialog.remove()
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('pointerdown'))
    frames()
    state.panel = false
    window.dispatchEvent(new Event('focus'))
    frames()
    first.dispose()
    state.panel = true
    window.dispatchEvent(new Event('focus'))
    frames()
    expect(focusMain).not.toHaveBeenCalled()
  })
  it('goes to the shown query once that is drawn, and is then left alone', () => {
    const { first, editor, focusMain, draw, frames } = start()
    frames()
    expect(focusMain).not.toHaveBeenCalled()
    first.begin()
    frames()
    expect(document.activeElement).toBe(document.body)
    draw()
    frames()
    expect(document.activeElement).toBe(editor)
    const calls = focusMain.mock.calls.length
    editor.blur()
    frames()
    expect(focusMain).toHaveBeenCalledTimes(calls)
  })
  it('goes on from a page that is there before its content, also when the page moves meanwhile', () => {
    const { first, editor, focusMain, frames } = start(), page = document.createElement('div')
    page.tabIndex = -1
    page.dataset.focusStandIn = ''
    document.body.append(page)
    focusMain.mockImplementation(() => { (editor.isConnected ? editor : page).focus(); return true })
    first.begin()
    frames()
    expect(document.activeElement).toBe(page)
    page.blur()
    frames()
    expect(document.activeElement).toBe(page)
    page.append(editor)
    frames()
    expect(document.activeElement).toBe(editor)
  })
  it('stays where the user has put it, or after any press since the app started', () => {
    const field = document.createElement('input'), one = start()
    document.body.append(field)
    field.focus()
    one.draw()
    one.first.begin()
    one.frames()
    expect(document.activeElement).toBe(field)
    field.blur()
    const two = start()
    // Before the restore is done.
    window.dispatchEvent(new Event('keydown'))
    two.draw()
    two.first.begin()
    two.frames()
    expect(two.focusMain).not.toHaveBeenCalled()
  })
  it('is still due after presses in another window only', () => {
    const { first, state, editor, draw, frames } = start({ front: false }), other = Object.assign(new EventTarget(), { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} }) as unknown as Window
    const added = windows.add(other, { popoutKind: 'panel' })
    cleanups.push(() => added.dispose())
    draw()
    first.begin()
    frames()
    other.dispatchEvent(new Event('keydown'))
    state.front = true
    window.dispatchEvent(new Event('focus'))
    frames()
    expect(document.activeElement).toBe(editor)
  })
  it('waits for the window to come forward rather than bringing it there', () => {
    const { first, state, editor, focusMain, draw, frames } = start({ front: false })
    draw()
    first.begin()
    frames()
    expect(focusMain).not.toHaveBeenCalled()
    state.front = true
    window.dispatchEvent(new Event('focus'))
    frames()
    expect(document.activeElement).toBe(editor)
  })
  it('is put off by a dialog, and by what is pressed in it, until that has closed', async () => {
    const { first, editor, focusMain, draw, frames } = start(), dialog = document.createElement('div'), field = document.createElement('input')
    dialog.setAttribute('aria-modal', 'true')
    dialog.append(field)
    document.body.append(dialog)
    field.focus()
    draw()
    first.begin()
    frames()
    window.dispatchEvent(new Event('keydown'))
    // Another dialog follows the first one.
    const next = dialog.cloneNode() as HTMLElement
    dialog.replaceWith(next)
    await Promise.resolve()
    frames()
    expect(focusMain).not.toHaveBeenCalled()
    next.remove()
    await Promise.resolve()
    frames()
    expect(document.activeElement).toBe(editor)
  })
  it('does not open an editor panel the user had closed', () => {
    const { first, state, editor, focusMain, draw, frames } = start({ panel: false })
    draw()
    first.begin()
    frames()
    expect(focusMain).not.toHaveBeenCalled()
    // Not laid out yet is no different from closed: it is asked again.
    state.panel = true
    frames()
    expect(document.activeElement).toBe(editor)
  })
  it('goes to a query window restored behind the active one when the user first comes to it, not as the window opens', () => {
    const page = document.implementation.createHTMLDocument('Query'), editor = page.body.appendChild(page.createElement('textarea'))
    const target = Object.assign(new EventTarget(), { document: page, closed: false, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} }) as unknown as Window
    let front = false
    page.hasFocus = () => front
    vi.spyOn(document, 'hasFocus').mockImplementation(() => !front)
    const added = windows.add(target, { popoutKind: 'editor' }), dispose = vi.fn(), bounds = { x: 0, y: 0, width: 600, height: 400 }
    const onFirstFocus = vi.fn(() => editor.focus()), frames = () => vi.advanceTimersByTime(500)
    const record = buildPopoutRecord({
      id: 'w', name: 'w', dipBounds: bounds, pendingInit: { documents: ['q'] }, suppressInitialFocus: true, holdsClose: () => false, onFirstFocus, onClosed: () => {},
      opened: { target, frame: { root: page.body, setTitle: () => {}, dispose }, status: { dispose }, listeners: added } as never
    })
    cleanups.push(() => record.dispose())
    const come = (there: boolean) => { front = there; if (there) target.dispatchEvent(new Event('focus')); frames() }
    come(true)
    expect(onFirstFocus).not.toHaveBeenCalled()
    come(false)
    come(true)
    expect(page.activeElement).toBe(editor)
    come(false)
    come(true)
    expect(onFirstFocus).toHaveBeenCalledTimes(1)
  })
  it('is left alone once the workbench is gone', () => {
    const { first, focusMain, draw, frames } = start()
    first.begin()
    draw()
    first.dispose()
    frames()
    expect(focusMain).not.toHaveBeenCalled()
    expect(windows.main).toBe(window)
  })
})
