// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { domFocusAdapter } from '../src/renderer/src/core/focus'
import { nextFrame } from '../src/renderer/src/core/frame'
import { focusWhenDrawn } from '../src/renderer/src/core/modal'
import { trackWorkspacePlaces } from '../src/renderer/src/core/workspace-places'
import type { KeyDownEvent } from '../src/renderer/src/core/keybindings'
import { MenuService } from '../src/renderer/src/menus/MenuService'
import { MenuTargetService } from '../src/renderer/src/menus/targets'
import { TabRenameService } from '../src/renderer/src/services/tab-rename'
import { workbenchFixture } from './fixtures/workbench'
import { deferred } from './fixtures/documents'

const cleanups: (() => void)[] = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] }) })
afterEach(() => { cleanups.splice(0).reverse().forEach(clean => clean()); vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren() })

/** A workspace that shows a page, which takes the focus on the next frame as Activity Monitor does, beside another document's tab, and a status bar around it. */
function setup(modalOpen = () => false) {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  document.body.innerHTML = `<div id="sql"><div id="tab" data-document-tab tabindex="-1"></div><div id="shown" data-document-tab tabindex="-1"></div>
    <button id="page"></button><input id="filter"><p id="text"></p></div><div id="ssis"><button id="canvas"></button></div><button id="status"></button>`
  const at = (id: string) => document.getElementById(id)!
  const fixture = workbenchFixture(), { documents, commands, context, keybindings, theme } = fixture
  const { id: tabId } = documents.create('one.sql', 'SELECT 1', 'master', undefined, true)
  documents.create('two.sql', '', 'master')
  const focusActive = () => focusWhenDrawn(nextFrame, () => at('page').focus())
  const targets = new MenuTargetService({ editor: () => undefined, commandEnabled: () => true })
  targets.register(at('tab'), () => ({ kind: 'documentTab', tabId }))
  const menus = new MenuService({ platform: 'win32', commands, context, keybindings, theme, targets, modalOpen, keyActsOnTab: () => false,
    focus: domFocusAdapter({ getSnapshot: () => documents.getSnapshot(), focusActive }), focusBeside: focusActive })
  const attached = menus.attach(window), places = trackWorkspacePlaces(document, workspace => at(workspace), menus)
  cleanups.push(() => { places.dispose(); attached.dispose(); menus.dispose(); fixture.dispose() })
  /** A press as Chromium makes it: the page hears of it first, then what it lands on has the focus, or nothing has. */
  const press = (id: string, button = 0) => {
    at(id).dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button }))
    if (at(id).matches('button, input, [tabindex]')) at(id).focus()
    else (document.activeElement as HTMLElement).blur()
  }
  const openMenu = (from?: string) => {
    if (from) at(from).focus()
    else (document.activeElement as HTMLElement).blur()
    press('tab', 2)
    at('tab').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    expect([menus.menuTab(), document.activeElement?.id]).toEqual([tabId, 'tab'])
  }
  const shortcut = () => menus.handleKeyDown({ key: 'w', code: 'KeyW', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, repeat: false, defaultPrevented: false, preventDefault() {}, stopPropagation() {} } as KeyDownEvent)
  const drawn = () => { vi.advanceTimersByTime(100) }
  const execute = vi.spyOn(commands, 'execute')
  const choose = async (id: string) => {
    const index = menus.controller.view.levels[0].items.findIndex(item => item.kind === 'command' && item.id === id)
    expect(index).toBeGreaterThanOrEqual(0)
    menus.controller.click(0, index)
    expect(execute).toHaveBeenLastCalledWith(id, expect.objectContaining({ tabId }), 'menu')
    await execute.mock.results.at(-1)!.value
  }
  return { at, menus, places, press, openMenu, shortcut, drawn, focused: () => document.activeElement?.id, choose, fixture, tabId }
}

describe('commands chosen from another query tab’s pointer menu', () => {
  it.each(['file.close', 'file.closeOthers', 'file.closeToRight'])('returns typing to the shown query after cancelling %s', async command => {
    const { openMenu, fixture: { api, documents }, choose, focused, drawn } = setup()
    const shown = documents.create('shown.sql', 'SELECT 1', 'master', undefined, true)
    api.confirmClose.mockResolvedValue({ ok: true, value: 'cancel' })
    openMenu('page')
    await choose(command)
    expect(api.confirmClose).toHaveBeenCalledOnce()
    expect(documents.getSnapshot().activeId).toBe(shown.id)
    drawn()
    expect(focused()).toBe('page')
  })
  it('returns typing after cancelling Save As', async () => {
    const { openMenu, fixture: { api }, choose, focused, drawn } = setup()
    api.saveSqlFile.mockResolvedValue({ ok: true, value: null })
    openMenu('page')
    await choose('file.saveAs')
    drawn()
    expect(focused()).toBe('page')
    expect(api.saveSqlFile).toHaveBeenCalledOnce()
  })
  it.each([false, true])('returns typing after toggling the pin from %s even if the tab is remounted', async pinned => {
    const { openMenu, fixture: { documents }, choose, focused, drawn, at, tabId } = setup()
    if (pinned) documents.setPinned(tabId, true)
    openMenu('page')
    const done = choose('document.pin')
    if (!pinned) at('tab').remove()
    await done
    drawn()
    expect(focused()).toBe('page')
    expect(!!documents.get(tabId)?.pinned).toBe(!pinned)
  })
  it('gives inline Rename the shown query as its return target for Escape and Enter', async () => {
    const { openMenu, choose, at, tabId } = setup()
    const start = vi.spyOn(TabRenameService.prototype, 'start')
    openMenu('page')
    await choose('document.rename')
    const rename = (start.mock.instances[0] as TabRenameService).getSnapshot()
    expect(rename.id).toBe(tabId)
    expect(rename.returnTo).toBe(at('page'))
  })
  it('leaves a newer focus or a dialog alone while Save As finishes', async () => {
    let modal = false
    const { at, openMenu, fixture: { api }, choose, focused, drawn, press } = setup(() => modal)
    for (const next of ['filter', 'shown', 'tab', 'modal']) {
      const wait = deferred<void>()
      api.saveSqlFile.mockImplementationOnce(async () => { await wait.promise; return { ok: true, value: null } })
      openMenu('page')
      const done = choose('file.saveAs')
      if (next === 'modal') modal = true
      else if (next === 'tab') press('tab')
      else at(next).focus()
      wait.resolve()
      await done
      drawn()
      expect(focused()).toBe(modal ? 'tab' : next)
    }
  })
})

describe('a tab\'s menu over a page that takes the focus a frame later', () => {
  it('leaves the focus with the control whose press closed the menu', () => {
    const { at, menus, openMenu, press, drawn, focused } = setup()
    for (const id of ['filter', 'status', 'canvas']) {
      openMenu()
      press(id)
      expect(menus.ownsKeyboard()).toBe(false)
      drawn()
      expect(focused()).toBe(id)
    }
    // Also when what had the focus before the menu can no longer take it.
    openMenu('status')
    at('status').remove()
    press('filter')
    drawn()
    expect(focused()).toBe('filter')
  })
  it('gives it to the page when the press lands on nothing that takes it, and after Escape', () => {
    const { at, menus, openMenu, press, drawn, focused } = setup()
    openMenu()
    press('text')
    drawn()
    expect(focused()).toBe('page')
    openMenu()
    menus.close('escape')
    // Not on the tab meanwhile, where Backspace would close it.
    expect(document.activeElement).toBe(document.body)
    drawn()
    expect(focused()).toBe('page')
    // Its menu once more before the page has the focus: closed, that one does not go back to the tab either.
    openMenu()
    press('tab', 2)
    at('tab').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    menus.close('escape')
    drawn()
    expect(focused()).toBe('page')
  })
  it('does not make the tab its workspace\'s place to come back to', () => {
    const { at, menus, places, openMenu, press, shortcut, drawn, focused } = setup()
    // Nowhere yet, so switching back goes to the shown document.
    openMenu()
    expect(places.last('sql')).toBe(at('tab'))
    shortcut()
    at('canvas').focus()
    drawn()
    expect([focused(), places.last('sql'), places.last('ssis')]).toEqual(['canvas', undefined, at('canvas')])
    // The place it had before, also when the focus goes back outside the workspaces.
    at('filter').focus()
    for (const from of [undefined, 'status']) {
      openMenu(from)
      shortcut()
      expect(places.last('sql')).toBe(at('filter'))
    }
    // And past the menubar's menu, which replaced the tab's.
    openMenu('status')
    menus.controller.menubarPointerDown('file', { x: 1, y: 1 })
    menus.close('escape')
    expect(places.last('sql')).toBe(at('filter'))
    // A tab the user put the focus on, by its own keys or a press, stays that place.
    openMenu('shown')
    menus.close('escape')
    expect([focused(), places.last('sql')]).toEqual(['shown', at('shown')])
    openMenu('tab')
    menus.close('escape')
    expect([focused(), places.last('sql')]).toEqual(['tab', at('tab')])
    openMenu('filter')
    press('shown')
    expect(places.last('sql')).toBe(at('shown'))
  })
})
