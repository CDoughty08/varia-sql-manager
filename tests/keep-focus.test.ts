// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusDrawnIn, focusOnChrome, keepFocusOnChrome } from '../src/renderer/src/core/keep-focus'
import { windows } from '../src/renderer/src/core/windows'
import RunBar from '../src/renderer/src/ssis-studio/RunBar'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).reverse().forEach(clean => clean())
  document.body.replaceChildren()
})

/** Whether the press left focus alone: Chromium moves it unless the pointer event was prevented. */
const press = (selector: string, button = 0) => {
  const event = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button })
  document.querySelector(selector)!.dispatchEvent(event)
  return event.defaultPrevented
}

describe('presses on a window\'s chrome', () => {
  it('keep focus in the query on dividers and the blank status bar, and leave every control its own press', () => {
    document.body.innerHTML = `
      <div class="dv-sash"></div><div class="output-sash" role="separator" tabindex="0"></div><div class="query-bar"><span class="scope">All</span><button class="parse"></button></div>
      <footer class="status-bar"><span class="blank">Connected.</span><button class="chip"><i class="icon"></i></button><button class="off" disabled>Zoom</button>
        <div class="query-status-bar"><span class="segment">master</span><span class="keyed" tabindex="0">MSSQL</span></div></footer>
      <main><p class="elsewhere">text</p></main>`
    const guard = keepFocusOnChrome(window)
    cleanups.push(() => guard.dispose())
    for (const blank of ['.dv-sash', '.output-sash', '.status-bar', '.blank', '.off', '.segment', '.scope']) expect(press(blank), blank).toBe(true)
    for (const control of ['.chip', '.icon', '.keyed', '.parse', '.elsewhere']) expect(press(control), control).toBe(false)
    // Another button opens a menu, which takes focus and gives it back itself.
    expect(press('.blank', 2)).toBe(false)
    guard.dispose()
    expect(press('.blank')).toBe(false)
  })

  it('are told from its panes by where the focus is, so Select All means the query from the bars and nothing from a tree', () => {
    document.body.innerHTML = `
      <header class="title-bar"><button class="menu"></button></header>
      <div class="editor-groups"><section class="dv-groupview" tabindex="-1"><div data-document-tab="q"><button class="close"></button></div>
        <div class="query-bar"><button class="parse"></button></div><div class="monaco-editor"><a class="hover" tabindex="0"></a></div></section></div>
      <div class="explorer-tree" tabindex="0"></div><footer class="status-bar"><button class="chip"></button></footer>`
    expect(focusOnChrome(null)).toBe(true)
    expect(focusOnChrome(document.body)).toBe(true)
    for (const bar of ['.menu', '.dv-groupview', '.close', '.parse', '.chip']) expect(focusOnChrome(document.querySelector(bar)), bar).toBe(true)
    for (const pane of ['.hover', '.explorer-tree']) expect(focusOnChrome(document.querySelector(pane)), pane).toBe(false)
  })

  it('still close and commit what does so as the keyboard leaves it, and never leave the keyboard nowhere', async () => {
    document.body.innerHTML = `
      <div class="monaco-editor"><textarea class="typing"></textarea></div><input class="filter"><div class="quick-input"><input class="palette"></div><input class="tab-rename">
      <div class="popover"><button class="commit"></button></div><div class="output-sash"></div><footer class="status-bar"></footer><div class="query-bar"></div>`
    const find = (selector: string) => document.querySelector<HTMLElement>(selector)!
    const typing = find('.typing'), left = vi.fn()
    // As the palette and the rename box do: gone once they lose focus. A filter commits and stays.
    for (const box of ['.palette', '.tab-rename']) find(box).addEventListener('blur', event => (event.target as HTMLElement).remove())
    for (const box of ['.filter', '.typing']) find(box).addEventListener('blur', () => { left(box) })
    // A popover closes at a press outside it, after this handler has seen the press.
    document.addEventListener('pointerdown', event => { if (!(event.target as HTMLElement).closest('.popover')) document.querySelector('.popover')?.remove() }, true)
    const closed = vi.fn(() => { typing.focus() }), guard = keepFocusOnChrome(window, closed)
    cleanups.push(() => guard.dispose())
    const pressWith = async (focused: string, at: string) => {
      find(focused).focus()
      left.mockClear(); closed.mockClear()
      expect(press(at), at).toBe(true)
      await Promise.resolve()
      return [document.activeElement!.className, closed.mock.calls.length, left.mock.calls.length]
    }
    expect(await pressWith('.commit', '.status-bar')).toEqual(['typing', 1, 0])
    expect(await pressWith('.palette', '.status-bar')).toEqual(['typing', 1, 0])
    expect(document.querySelector('.palette')).toBeNull()
    expect(await pressWith('.tab-rename', '.output-sash')).toEqual(['typing', 1, 0])
    expect(document.querySelector('.tab-rename')).toBeNull()
    for (const at of ['.status-bar', '.output-sash', '.query-bar']) {
      expect(await pressWith('.filter', at)).toEqual(['filter', 0, 1])
      expect(await pressWith('.typing', at)).toEqual(['typing', 0, 0])
    }
    // Nothing had the keyboard, so nothing is owed it.
    typing.blur()
    closed.mockClear()
    press('.status-bar')
    await Promise.resolve()
    expect(closed).not.toHaveBeenCalled()
  })

  it('close SSIS Studio\'s execution target menu', async () => {
    document.body.innerHTML = '<div class="bar"></div><footer class="status-bar"></footer>'
    const root = createRoot(document.querySelector('.bar')!), guard = keepFocusOnChrome(window), nothing = () => {}
    cleanups.push(() => { act(() => root.unmount()) }, () => guard.dispose())
    act(() => root.render(createElement(RunBar, {
      status: 'idle', selectedCount: 0, pauseAtStart: false, outputOpen: false, errorCount: 0, warningCount: 0,
      onRunPackage: nothing, onRunSelected: nothing, onTogglePauseAtStart: nothing, onStop: nothing, onToggleOutput: nothing, onSelectTarget: nothing,
      executionTargets: { selectedTargetId: 'auto', resolvedTargetId: 'auto', targets: [] }
    })))
    const button = document.querySelector<HTMLElement>('[data-testid="ssis-target-selector-btn"]')!
    button.getBoundingClientRect = () => ({ width: 120, height: 24, left: 0, bottom: 24 }) as DOMRect
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    // A kept press sends no mousedown.
    act(() => { expect(press('.status-bar')).toBe(true) })
    expect(button.getAttribute('aria-expanded')).toBe('false')
  })

  it('give the query the focus only in the window that draws it, so no other window comes forward', () => {
    const popout = document.implementation.createHTMLDocument()
    popout.body.innerHTML = '<div data-query-popout-window="p1"></div>'
    const focusActive = vi.fn(), scope = vi.spyOn(windows, 'activeWorkspace').mockReturnValue('sql')
    cleanups.push(() => scope.mockRestore())
    /** The windows whose press gives focus to the active query, drawn in `drawnIn`. */
    const given = (activeId: string, drawnIn: string | undefined) => [document, popout].map(page => {
      focusActive.mockClear()
      focusDrawnIn({ document: page }, { getSnapshot: () => ({ documents: [], activeId, busy: false }), focusActive }, { windowOf: () => drawnIn })
      return focusActive.mock.calls.length
    })
    expect(given('q1', undefined)).toEqual([1, 0])
    expect(given('q1', 'p1')).toEqual([0, 1])
    expect(given('q1', 'p2')).toEqual([0, 0])
    expect(given('', undefined)).toEqual([0, 0])
    scope.mockReturnValue('ssis')
    expect(given('q1', undefined)).toEqual([0, 0])
  })

  it('are watched in the main window and in every window that attaches', () => {
    const workbench = readFileSync('src/renderer/src/core/workbench.ts', 'utf8')
    expect(workbench).toContain('keepFocusOnChrome(window, () => focusDrawnIn(window, documents, editorGroups))')
    expect(workbench).toContain('keepFocusOnChrome(target, () => focusDrawnIn(target, documents, editorGroups))')
  })
})
