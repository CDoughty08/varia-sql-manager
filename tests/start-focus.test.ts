// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { startFocus } from '../src/renderer/src/core/start-focus'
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
