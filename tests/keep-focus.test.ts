// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { focusOnChrome, keepFocusOnChrome } from '../src/renderer/src/core/keep-focus'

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
      <div class="dv-sash"></div><div class="output-sash" role="separator" tabindex="0"></div>
      <footer class="status-bar"><span class="blank">Connected.</span><button class="chip"><i class="icon"></i></button><button class="off" disabled>Zoom</button>
        <div class="query-status-bar"><span class="segment">master</span><span class="keyed" tabindex="0">MSSQL</span></div></footer>
      <main><p class="elsewhere">text</p></main>`
    const guard = keepFocusOnChrome(window)
    cleanups.push(() => guard.dispose())
    for (const blank of ['.dv-sash', '.output-sash', '.status-bar', '.blank', '.off', '.segment']) expect(press(blank), blank).toBe(true)
    for (const control of ['.chip', '.icon', '.keyed', '.elsewhere']) expect(press(control), control).toBe(false)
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

  it('are watched in the main window and in every window that attaches', () => {
    const workbench = readFileSync('src/renderer/src/core/workbench.ts', 'utf8')
    expect(workbench).toContain('keepFocusOnChrome(window)')
    expect(workbench).toContain('keepFocusOnChrome(target)')
  })
})
