// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import DialogWindow, { centredBounds, closesDialogWindow, DialogHeading, dialogWindowBounds, dialogWindowSize, rememberDialogWindowBounds, rememberDialogWindowSize } from '../src/renderer/src/popouts/DialogWindow'
import { preparePopoutDocument } from '../src/renderer/src/popouts/popout-document'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import { modalOpen, openModal } from '../src/renderer/src/core/modal'
import { windows } from '../src/renderer/src/core/windows'
import { returnFocusBeside } from '../src/renderer/src/core/focus'
import { dialogWindowKinds, dialogWindowName } from '../src/shared/popouts'
import ExpressionEditorModal from '../src/renderer/src/ssis-studio/ExpressionEditorModal'
import UnlockModal from '../src/renderer/src/ssis-studio/UnlockModal'
import NewProjectModal from '../src/renderer/src/ssis-studio/NewProjectModal'
import VaultModal from '../src/renderer/src/ssis-studio/VaultModal'
import ConnectionManagerEditor from '../src/renderer/src/ssis-studio/ConnectionManagerEditor'
import DeployModal from '../src/renderer/src/ssis-studio/DeployModal'
import ImportSsisdbModal from '../src/renderer/src/ssis-studio/ImportSsisdbModal'
import SsisEditorModal from '../src/renderer/src/ssis-studio/editors/SsisEditorModal'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const cleanups: (() => void)[] = []
afterEach(() => { cleanups.splice(0).reverse().forEach(clean => clean()); vi.restoreAllMocks(); localStorage.clear() })
const screen = { width: 1920, height: 1040 }

/** A dialog window as the page sees it: its own document, events, size, and whether it was closed. */
function fakeChild() {
  const doc = document.implementation.createHTMLDocument('')
  const listeners = new Map<string, ((event?: Event) => void)[]>()
  const child = {
    document: doc, closed: false, innerWidth: 1000, innerHeight: 700,
    addEventListener: (event: string, listener: (event?: Event) => void) => { listeners.set(event, [...listeners.get(event) ?? [], listener]) },
    removeEventListener: (event: string, listener: (event?: Event) => void) => { listeners.set(event, (listeners.get(event) ?? []).filter(item => item !== listener)) },
    close: vi.fn(() => { child.closed = true }), focus: vi.fn()
  }
  return { child, emit: (event: string, value?: Event) => { for (const listener of listeners.get(event) ?? []) listener(value) } }
}

async function mount(options: { dialogWindows?: boolean; refuse?: boolean; platform?: string } = {}) {
  const host = document.createElement('div')
  document.body.append(host)
  const fake = fakeChild(), attached = { dispose: vi.fn() }, attachWindow = vi.fn(() => attached)
  const open = vi.spyOn(window, 'open').mockImplementation(() => options.refuse ? null : fake.child as unknown as Window)
  const workbench = { platform: options.platform ?? 'win32', attachWindow, ...options.dialogWindows === false ? {} : { dialogWindows: true } } as unknown as Workbench
  const onClose = vi.fn()
  const root = createRoot(host)
  const render = (shown: boolean) => act(async () => {
    root.render(createElement(WorkbenchProvider, { workbench, children: shown ? createElement(DialogWindow, { kind: 'options', onClose, children:
      createElement('form', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'fixture-title' }, createElement(DialogHeading, { id: 'fixture-title', title: 'Options', closeLabel: 'Close options', onClose })) }) : null }))
  })
  await render(true)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
  return { host, fake, open, attachWindow, attached, onClose, hide: () => render(false) }
}

describe('dialog window sizes', () => {
  it('open at the kind\'s default, or the size the user left a resizable one, within its minimum and the screen', () => {
    const { width, height, minWidth, minHeight } = dialogWindowKinds.options
    expect(dialogWindowSize('options', screen, null)).toEqual({ width, height })
    expect(dialogWindowSize('connect', screen, null)).toEqual({ width: 900, height: 730 })
    expect(dialogWindowKinds.connect).toMatchObject({ width: 900, height: 730, minWidth: 640, minHeight: 480, resizable: true })
    expect(dialogWindowSize('options', screen, JSON.stringify({ width: 1200, height: 800 }))).toEqual({ width: 1200, height: 800 })
    expect(dialogWindowSize('options', screen, JSON.stringify({ width: 10, height: 10 }))).toEqual({ width: minWidth, height: minHeight })
    // An oversized stored size resets safely to the kind's default (fitted to the screen), rather than expanding full screen.
    expect(dialogWindowSize('options', { width: 1024, height: 700 }, JSON.stringify({ width: 4000, height: 4000 }))).toEqual({ width: 960, height: 668 })
    for (const damaged of ['{', '"x"', JSON.stringify({ width: 'wide', height: 700 }), JSON.stringify({ width: 1.5, height: 700 })]) expect(dialogWindowSize('options', screen, damaged)).toEqual({ width, height })
    // About cannot be resized, so a stored size never applies to it.
    expect(dialogWindowSize('about', screen, JSON.stringify({ width: 900, height: 900 }))).toEqual({ width: dialogWindowKinds.about.width, height: dialogWindowKinds.about.height })
    rememberDialogWindowSize('options', { width: 1100.4, height: 720.6 })
    expect(dialogWindowSize('options', screen)).toEqual({ width: 1100, height: 721 })
    rememberDialogWindowSize('about', { width: 900, height: 900 })
    expect(localStorage.getItem('varia.dialogWindow.about')).toBeNull()
  })
  it('restore saved bounds when they fit the current screen and re-centre when oversized or missing coordinates', () => {
    const main = { screenX: 100, screenY: 50, outerWidth: 1440, outerHeight: 960 }
    rememberDialogWindowBounds('connect', { x: 240, y: 120, width: 960, height: 760 })
    expect(dialogWindowBounds('connect', main, screen)).toEqual({ x: 240, y: 120, width: 960, height: 760, positioned: true })
    const legacy = JSON.stringify({ x: 800, y: 520, width: 640, height: 440 })
    expect(dialogWindowBounds('options', main, screen, legacy)).toEqual({ ...centredBounds(main, { width: 800, height: 560 }), positioned: false })
    // Oversized stored bounds fall back to centred default size.
    rememberDialogWindowBounds('connect', { x: 50, y: 50, width: 3200, height: 2000 })
    expect(dialogWindowBounds('connect', main, { width: 1366, height: 768 })).toEqual({ ...centredBounds(main, { width: 900, height: 730 }), positioned: false })
    // Legacy size-only storage still restores size and centres cleanly.
    rememberDialogWindowSize('connect', { width: 920, height: 740 })
    expect(dialogWindowBounds('connect', main, screen)).toEqual({ ...centredBounds(main, { width: 920, height: 740 }), positioned: false })
    // An empty size never overwrites valid saved bounds.
    rememberDialogWindowBounds('connect', { x: 240, y: 120, width: 960, height: 760 })
    rememberDialogWindowBounds('connect', { x: 0, y: 0, width: 0, height: 0 })
    expect(dialogWindowBounds('connect', main, screen)).toEqual({ x: 240, y: 120, width: 960, height: 760, positioned: true })
  })
  it('centre over the main window in screen DIPs while keeping CSS-pixel size', () => {
    expect(centredBounds({ screenX: 100, screenY: 50, outerWidth: 1440, outerHeight: 960 }, { width: 940, height: 680 })).toEqual({ x: 350, y: 190, width: 940, height: 680 })
    // A main window shorter than the dialog keeps its top edge.
    expect(centredBounds({ screenX: 0, screenY: 40, outerWidth: 1024, outerHeight: 500 }, { width: 940, height: 680 }).y).toBe(40)
    // At 120% zoom, a 960x700 CSS dialog occupies 1152x840 screen DIPs; centering uses DIPs for position and CSS px for size.
    expect(centredBounds({ screenX: 2000, screenY: 100, outerWidth: 1440, outerHeight: 960 }, { width: 960, height: 700 }, 1.2)).toEqual({ x: 2144, y: 160, width: 960, height: 700 })
    // Oversized stored bounds for zoomed screen fall back to default fitted to available CSS pixels.
    expect(dialogWindowSize('options', { width: 1600, height: 1000 }, JSON.stringify({ width: 1400, height: 900 }), 1.2)).toEqual({ width: 960, height: 700 })
    // On a smaller screen at 144% zoom, default height fits within the screen DIP work area.
    expect(dialogWindowSize('options', { width: 1600, height: 1000 }, null, 1.44)).toEqual({ width: 960, height: 672 })
  })
  it.each([
    { availLeft: 0, availTop: 0, availWidth: 5120, availHeight: 1440, zoom: 1 },
    { availLeft: -1872, availTop: -1040, availWidth: 1872, availHeight: 1040, zoom: 1.44 }
  ])('fits first-open Options from all four query popout corners at zoom $zoom', ({ zoom, ...area }) => {
    const screen = { width: area.availWidth, height: area.availHeight }
    const right = area.availLeft + screen.width, bottom = area.availTop + screen.height
    const width = Math.round(960 * zoom), height = Math.round(700 * zoom)
    for (const screenX of [area.availLeft, right - 840]) {
      for (const screenY of [area.availTop, bottom - 480]) {
        const popout = { screenX, screenY, outerWidth: 840, outerHeight: 480, screen: area }
        expect.soft(dialogWindowBounds('options', popout, screen, null, zoom), 'popout at ' + screenX + ',' + screenY).toEqual({
          x: screenX === area.availLeft ? area.availLeft : right - width,
          y: screenY === area.availTop ? area.availTop : bottom - height,
          width: 960, height: 700, positioned: false
        })
      }
    }
  })
  it('repairs an invalid saved position on the current work area and keeps a valid position on a different display', () => {
    const screen = { width: 1920, height: 1040 }
    const popout = { screenX: 20, screenY: 40, outerWidth: 840, outerHeight: 480, screen: { availLeft: 0, availTop: 40 } }
    const restore = (x: number, y: number, area?: typeof screen & { x: number; y: number }) =>
      dialogWindowBounds('options', popout, screen, JSON.stringify({ x, y, width: 960, height: 700, area }))
    expect(restore(-80, 0)).toMatchObject({ x: 0, y: 40, positioned: true })
    expect(restore(1170, 610)).toMatchObject({ x: 960, y: 380, positioned: true })
    const secondary = { x: -1920, y: -100, width: 1920, height: 1080 }
    expect(restore(-1800, 200, secondary)).toMatchObject({ x: -1800, y: 200, positioned: true })
    // No stored work area and only 60 DIPs on this screen. Main must pick the owning display.
    expect(restore(-900, 100)).toMatchObject({ x: -900, y: 100, positioned: true })
  })
  it('keeps saved dialogs inside their work area both at the original zoom and after a zoom change', () => {
    const work = { width: 1920, height: 1040 }, main = { screenX: -8, screenY: -8, outerWidth: 1936, outerHeight: 1056, screen: { availLeft: 0, availTop: 0 } }
    const at = (kind: 'options' | 'connect' | 'ssisEditor', zoom: number, stored: object, on = main) => {
      const opened = dialogWindowBounds(kind, on, work, JSON.stringify(stored), zoom)
      return { ...opened, right: opened.x + Math.round(opened.width * zoom), bottom: opened.y + Math.round(opened.height * zoom) }
    }
    // Opened once at 100 % and closed, each is remembered centred there.
    for (const [kind, zoom] of [['ssisEditor', 1.2], ['connect', 1.31], ['options', 1.31], ['options', 1.44]] as const) {
      const { positioned: _, ...centred } = dialogWindowBounds(kind, main, work, null, 1), opened = at(kind, zoom, centred)
      expect(opened, kind + zoom).toMatchObject({ x: centred.x, width: centred.width, height: centred.height, bottom: 1040, positioned: true })
      expect(opened.right).toBeLessThanOrEqual(1920)
    }
    // Left at the bottom right corner.
    const corner = { x: 960, y: 340, width: 960, height: 700 }
    expect(at('options', 1.2, corner)).toMatchObject({ x: 768, y: 200, right: 1920, bottom: 1040 })
    expect(at('options', 1, corner)).toMatchObject({ x: 960, y: 340 })
    // Even a position already beyond the edge must reopen with its controls in reach.
    const over = { x: 1500, y: 600, width: 960, height: 700, zoom: 1.2, area: { x: 0, y: 0, ...work } }
    expect(at('options', 1.2, over)).toMatchObject({ x: 768, y: 200 })
    expect(at('options', 1, over)).toMatchObject({ x: 960, y: 340 })
    expect(at('options', 1.31, over)).toMatchObject({ right: 1920, bottom: 1040 })
    // Zoomed out, the minimum decides the size on the screen, which stays the same between these two zooms.
    expect(at('options', 1 / 1.31, { x: 1500, y: 600, width: 960, height: 700, zoom: 1 / 1.44, area: { x: 0, y: 0, ...work } })).toMatchObject({ x: 1120, y: 480 })
    // On another display its own work area counts, not that of the window it is opened from.
    const second = { x: 1920, y: 0, width: 2560, height: 1400 }
    expect(at('options', 1.2, { x: 3520, y: 700, width: 960, height: 700, area: second })).toMatchObject({ x: 3328, y: 560 })
    expect(at('options', 1.2, { x: 2200, y: 300, width: 960, height: 700, area: second })).toMatchObject({ x: 2200, y: 300 })
    expect(at('options', 1.2, { x: 2200, y: 300, width: 960, height: 700 })).toMatchObject({ x: 2200, y: 300 })
    // A damaged zoom or area leaves the size and place.
    for (const damaged of [{ zoom: 'x' }, { zoom: -1 }, { area: 3 }, { area: null }, { area: { x: 0 } }]) expect(at('options', 1, { ...corner, ...damaged })).toMatchObject({ x: 960, y: 340, width: 960 })
  })
  it('round-trips saved bounds identically across repeated openings at 120% zoom and after reset to 100%', () => {
    const main = { screenX: 2000, screenY: 100, outerWidth: 1440, outerHeight: 960 }
    const zoomedScreen = { width: 2560, height: 1440 }
    const openAndMeasure = (zoom: number) => {
      const requested = dialogWindowBounds('options', main, zoomedScreen, undefined, zoom)
      // Main keeps screen-DIP x/y and scales CSS-pixel width/height by zoom.
      const dipBounds = { x: requested.x, y: requested.y, width: Math.round(requested.width * zoom), height: Math.round(requested.height * zoom) }
      // Child inherits zoom: screenX/screenY stay in DIPs, innerWidth/innerHeight are DIPs / zoom.
      rememberDialogWindowBounds('options', { x: dipBounds.x, y: dipBounds.y, width: Math.round(dipBounds.width / zoom), height: Math.round(dipBounds.height / zoom) })
      return dipBounds
    }
    const first = openAndMeasure(1.2)
    const second = openAndMeasure(1.2)
    const third = openAndMeasure(1.2)
    expect(first).toEqual({ x: 2144, y: 160, width: 1152, height: 840 })
    expect(second).toEqual(first)
    expect(third).toEqual(first)
    // After Reset Zoom to 100%, position stays put and size returns cleanly to 960x700 without shrinking.
    const resetFirst = openAndMeasure(1)
    const resetSecond = openAndMeasure(1)
    expect(resetFirst).toEqual({ x: 2144, y: 160, width: 960, height: 700 })
    expect(resetSecond).toEqual(resetFirst)
  })
})

describe('DialogWindow', () => {
  it('renders the dialog into its own window, under a title bar, attached to the workbench', async () => {
    const view = await mount()
    const [, name, features] = view.open.mock.calls[0] as [string, string, string]
    expect(name).toMatch(dialogWindowName)
    expect(name.startsWith('varia-dialog-options-')).toBe(true)
    expect(features).toMatch(/^left=-?\d+,top=-?\d+,width=960,height=700$/)
    expect(view.attachWindow).toHaveBeenCalledWith(view.fake.child, 'sql')
    const doc = view.fake.child.document
    expect(view.host.querySelector('[role="dialog"]')).toBeNull()
    expect(doc.querySelector('.dialog-window-root [role="dialog"]')).not.toBeNull()
    expect(doc.title).toBe('Options')
    // The heading is the frameless window's title bar, with its own close button (macOS has its traffic lights instead).
    expect(doc.querySelector('.dialog-titlebar h2')?.textContent).toBe('Options')
    const close = doc.querySelector<HTMLButtonElement>('.dialog-titlebar [aria-label="Close options"]')
    expect(close).not.toBeNull()
    close!.click()
    expect(view.onClose).toHaveBeenCalled()
  })
  it('treats the window closed by the user as the dialog\'s Cancel, and closes the window and remembers its size when the dialog goes', async () => {
    const view = await mount()
    await act(async () => { view.fake.emit('pagehide') })
    expect(view.onClose).toHaveBeenCalledTimes(1)
    const again = await mount()
    again.fake.child.innerWidth = 1111
    await again.hide()
    expect(again.fake.child.close).toHaveBeenCalled()
    expect(again.attached.dispose).toHaveBeenCalled()
    expect(again.onClose).not.toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem('varia.dialogWindow.options') ?? '{}')).toEqual({ width: 1111, height: 700 })
  })
  it('takes ⌘W in its window as the dialog\'s Cancel on macOS only, unless something took it first', () => {
    const child = document.implementation.createHTMLDocument('')
    const key = (init: Partial<{ metaKey: boolean; shiftKey: boolean; defaultPrevented: boolean; doc: Document }> = {}) =>
      ({ key: 'w', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: false, currentTarget: { ownerDocument: init.doc ?? child }, ...init })
    expect(closesDialogWindow(key(), 'darwin')).toBe(true)
    expect(closesDialogWindow(key(), 'win32')).toBe(false)
    expect(closesDialogWindow(key({ shiftKey: true }), 'darwin')).toBe(false)
    // A shortcut being recorded takes ⌘W first (KeybindingService prevents its default): the dialog stays open.
    expect(closesDialogWindow(key({ defaultPrevented: true }), 'darwin')).toBe(false)
    // Over the main window ⌘W stays the workbench's.
    expect(closesDialogWindow(key({ doc: document }), 'darwin')).toBe(false)
  })
  it('opens one window under StrictMode, whose development double run would otherwise open and close one', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const fake = fakeChild(), open = vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
    const workbench = { platform: 'win32', attachWindow: () => ({ dispose: vi.fn() }), dialogWindows: true } as unknown as Workbench
    const root = createRoot(host)
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(WorkbenchProvider, { workbench, children: createElement(DialogWindow, { kind: 'options', onClose: vi.fn(), children: createElement('form', { role: 'dialog' }) }) })))
    })
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })
    expect(open).toHaveBeenCalledTimes(1)
    expect(fake.child.close).not.toHaveBeenCalled()
  })
  it('gives the keyboard back to the main window only when the dialog opened from it', async () => {
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {})
    vi.spyOn(windows, 'active').mockReturnValue(window)
    const fromMain = await mount()
    await fromMain.hide()
    expect(focus).toHaveBeenCalledTimes(1)
    // From a popout, the dialog's own focus return raises the popout: the main window stays behind.
    const popout = {} as Window
    vi.spyOn(windows, 'active').mockReturnValue(popout)
    const fromPopout = await mount()
    await fromPopout.hide()
    expect(focus).toHaveBeenCalledTimes(1)
  })
  it('never steals OS focus when an unfocused DialogWindow unmounts, but returns focus on a focused OS pagehide close (UI-567)', async () => {
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {})
    vi.spyOn(windows, 'active').mockReturnValue(window)

    // 1. Unfocused DialogWindow unmounting programmatically must NOT steal OS focus to opener/window.
    const unfocused = await mount()
    vi.spyOn(unfocused.fake.child.document, 'hasFocus').mockReturnValue(false)
    await unfocused.hide()
    expect(focus).not.toHaveBeenCalled()

    // 2. Focused DialogWindow closed via OS pagehide (where child.closed is already true before cleanup) DOES return focus.
    const focused = await mount()
    const hasFocus = vi.spyOn(focused.fake.child.document, 'hasFocus').mockReturnValue(true)
    await act(async () => { focused.fake.emit('focus') })
    hasFocus.mockReturnValue(false)
    await act(async () => { focused.fake.emit('pagehide') })
    focused.fake.child.closed = true
    await focused.hide()
    expect(focus).toHaveBeenCalled()
  })
  it('notices within a second a window torn down without its pagehide', async () => {
    vi.useFakeTimers()
    try {
      const view = await mount()
      view.fake.child.closed = true
      await act(async () => { vi.advanceTimersByTime(1000) })
      expect(view.onClose).toHaveBeenCalledTimes(1)
      await act(async () => { vi.advanceTimersByTime(3000) })
      expect(view.onClose).toHaveBeenCalledTimes(1)
      // After pagehide, the poll finding the window closed does not close a dialog that stayed open (its save failed).
      const kept = await mount()
      await act(async () => { kept.fake.emit('pagehide') })
      kept.fake.child.closed = true
      await act(async () => { vi.advanceTimersByTime(3000) })
      expect(kept.onClose).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })
  it('shows a dialog that stays open after its window was closed (Options while OK saves) over the main window', async () => {
    const view = await mount()
    await act(async () => { view.fake.emit('pagehide') })
    expect(view.onClose).toHaveBeenCalledTimes(1)
    expect(view.host.querySelector('.modal-backdrop [role="dialog"]')).not.toBeNull()
    expect(view.host.querySelector('[aria-label="Close options"]')).not.toBeNull()
  })
  it('shows over the main window, with its close button, where the window cannot open', async () => {
    for (const options of [{ refuse: true }, { dialogWindows: false }]) {
      const view = await mount(options)
      expect(view.host.querySelector('.modal-backdrop [role="dialog"]')).not.toBeNull()
      expect(view.host.querySelector('[aria-label="Close options"]')).not.toBeNull()
      cleanups.splice(0).reverse().forEach(clean => clean())
      vi.restoreAllMocks()
    }
  })
  it('gives focus back beside the dialog: to a dialog opened over the main window meanwhile, never behind its backdrop', () => {
    const editor = document.createElement('textarea'), closing = document.createElement('form'), connect = document.createElement('section')
    closing.setAttribute('aria-modal', 'true')
    closing.setAttribute('data-closing', '')
    connect.setAttribute('aria-modal', 'true')
    // Its heading's close button comes first, as in the real dialogs: focus goes to the field, not the button.
    const heading = document.createElement('header'), dismiss = document.createElement('button'), server = document.createElement('input'), user = document.createElement('input')
    heading.className = 'connection-heading'
    heading.append(dismiss)
    connect.append(heading, server, user)
    document.body.append(editor, closing)
    const otherwise = vi.fn()
    try {
      // Only the closing dialog (Options over the main window, while React removes it): focus goes back to the editor.
      returnFocusBeside(editor, '[data-closing]', otherwise)
      expect(document.activeElement).toBe(editor)
      // Options closed with its window mid-save remounts over the main window: that copy of the closing dialog is skipped too.
      const remounted = document.createElement('form')
      remounted.setAttribute('aria-modal', 'true')
      remounted.setAttribute('data-closing', '')
      remounted.append(document.createElement('input'))
      document.body.append(remounted)
      returnFocusBeside(editor, '[data-closing]', otherwise)
      expect(document.activeElement).toBe(editor)
      remounted.remove()
      // Connect opened over the main window while Options was open: its first field takes focus, not the editor behind it.
      document.body.append(connect)
      returnFocusBeside(editor, '[data-closing]', otherwise)
      expect(document.activeElement).toBe(server)
      // Where the user was in it, when they had moved on to another field.
      user.focus()
      editor.focus()
      user.focus()
      returnFocusBeside(editor, '[data-closing]', otherwise)
      expect(document.activeElement).toBe(user)
      // From a popout's element: the main window's dialog holds the popout too.
      const popout = document.implementation.createHTMLDocument(''), grid = popout.createElement('div')
      grid.tabIndex = 0
      popout.body.append(grid)
      server.focus()
      const raise = vi.spyOn(window, 'focus').mockImplementation(() => {})
      returnFocusBeside(grid, '[data-closing]', otherwise)
      expect(document.activeElement).toBe(server)
      // The main window comes forward with it: the OS might otherwise raise the popout, whose keys the dialog holds.
      expect(raise).toHaveBeenCalled()
      returnFocusBeside(null, '[data-closing]', otherwise)
      expect(otherwise).not.toHaveBeenCalled()
      connect.remove()
      returnFocusBeside(null, '[data-closing]', otherwise)
      expect(otherwise).toHaveBeenCalledTimes(1)
    } finally { editor.remove(); closing.remove(); connect.remove() }
  })
  it('holds the keys only while the user is in the dialog window: the main window works beside it', async () => {
    const view = await mount()
    const doc = view.fake.child.document
    vi.spyOn(windows, 'activeDocument').mockReturnValue(document)
    expect(modalOpen()).toBe(false)
    vi.spyOn(windows, 'activeDocument').mockReturnValue(doc)
    expect(modalOpen()).toBe(true)
    // With a dialog over the main window too, the dialog window the user is in is the one their menus and focus act in.
    const other = document.createElement('div')
    other.setAttribute('aria-modal', 'true')
    document.body.append(other)
    try {
      expect(openModal()).toBe(doc.querySelector('[aria-modal="true"]'))
      vi.spyOn(windows, 'activeDocument').mockReturnValue(document)
      expect(openModal()).toBe(other)
    } finally { other.remove() }
  })
  it('renders maximize/restore controls and titlebar double-click for maximizable SSIS dialog kinds, and preserves normal bounds', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const fake = fakeChild()
    const attachWindow = vi.fn(() => ({ dispose: vi.fn() }))
    const open = vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
    const toggleDialogMaximize = vi.fn(async () => ({ ok: true as const, value: { maximized: true } }))
    const previousVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia?: unknown }).varia = { toggleDialogMaximize }
    const workbench = { platform: 'win32', attachWindow, dialogWindows: true } as unknown as Workbench
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia?: unknown }).varia = previousVaria
    })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, {
          kind: 'ssisEditor',
          title: 'Execute SQL Task',
          onClose: vi.fn(),
          children: createElement('div', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ssis-t' },
            createElement(DialogHeading, { id: 'ssis-t', title: 'Execute SQL Task', icon: 'database', closeLabel: 'Close Editor', onClose: vi.fn() })
          )
        })
      }))
    })

    const [, winName, features] = open.mock.calls[0] as [string, string, string]
    expect(winName).toMatch(/^varia-dialog-ssisEditor-/)
    const expectedSize = dialogWindowSize('ssisEditor', { width: window.screen.availWidth, height: window.screen.availHeight }, null)
    expect(features).toMatch(new RegExp(`width=${expectedSize.width},height=${expectedSize.height}$`))
    const doc = fake.child.document
    expect(doc.title).toBe('Execute SQL Task')

    const maxBtn = doc.querySelector<HTMLButtonElement>('.dialog-titlebar [aria-label="Maximize Window"]')
    expect(maxBtn).not.toBeNull()
    await act(async () => { maxBtn!.click() })
    expect(toggleDialogMaximize).toHaveBeenCalledWith(winName)
    expect(doc.querySelector('.dialog-titlebar [aria-label="Restore Window"]')).not.toBeNull()

    // Resizing while maximized does not overwrite saved normal bounds.
    rememberDialogWindowBounds('ssisEditor', { x: 120, y: 80, width: 1060, height: 760 })
    fake.child.innerWidth = 1920
    fake.child.innerHeight = 1040
    await act(async () => { fake.emit('blur') })
    expect(JSON.parse(localStorage.getItem('varia.dialogWindow.ssisEditor') ?? '{}')).toEqual({ x: 120, y: 80, width: 1060, height: 760 })

    // Titlebar double-click toggles restore.
    toggleDialogMaximize.mockResolvedValueOnce({ ok: true as const, value: { maximized: false } })
    const titlebar = doc.querySelector<HTMLDivElement>('.dialog-titlebar')!
    await act(async () => { titlebar.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(toggleDialogMaximize).toHaveBeenCalledTimes(2)
    expect(doc.querySelector('.dialog-titlebar [aria-label="Maximize Window"]')).not.toBeNull()
  })
  it('supports fallback maximize/restore toggle and renders synchronously without WorkbenchProvider', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(DialogWindow, {
        kind: 'ssisExpression',
        onClose: vi.fn(),
        children: createElement('div', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'expr-t' },
          createElement(DialogHeading, { id: 'expr-t', title: 'SSIS Expression Editor', closeLabel: 'Close Expression Editor', onClose: vi.fn() })
        )
      }))
    })

    const backdrop = host.querySelector<HTMLDivElement>('.modal-backdrop')
    expect(backdrop).not.toBeNull()
    expect(backdrop?.dataset.maximized).toBeUndefined()
    const maxBtn = host.querySelector<HTMLButtonElement>('[aria-label="Maximize Dialog"]')
    expect(maxBtn).not.toBeNull()
    act(() => { maxBtn!.click() })
    expect(backdrop?.dataset.maximized).toBe('true')
    expect(host.querySelector('[aria-label="Restore Dialog"]')).not.toBeNull()
  })
  it('returns focus to a parent dialog window when a nested child dialog closes', async () => {
    const parentDialog = { closed: false, focus: vi.fn() } as unknown as Window
    vi.spyOn(windows, 'active').mockReturnValue(parentDialog)
    const mainFocus = vi.spyOn(window, 'focus').mockImplementation(() => {})
    const view = await mount()
    await view.hide()
    expect(parentDialog.focus).toHaveBeenCalledTimes(1)
    expect(mainFocus).not.toHaveBeenCalled()
  })
  it('keeps Restore state and normal bounds intact when a DPI-mismatched resize fires after maximize, and ignores stale IPC after close', async () => {
    vi.useFakeTimers()
    const host = document.createElement('div')
    document.body.append(host)
    const fake = fakeChild()
    Object.assign(fake.child, {
      screenX: 120, screenY: 80, innerWidth: 1060, innerHeight: 760,
      outerWidth: 1060, outerHeight: 760,
      screen: { availWidth: 1920, availHeight: 1040 }
    })
    const open = vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
    let resolveToggle!: (value: { ok: true; value: { maximized: boolean } }) => void
    const toggleDialogMaximize = vi.fn(() => new Promise<{ ok: true; value: { maximized: boolean } }>(resolve => { resolveToggle = resolve }))
    const previousVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia?: unknown }).varia = { toggleDialogMaximize }
    const workbench = { platform: 'win32', attachWindow: () => ({ dispose: vi.fn() }), dialogWindows: true } as unknown as Workbench
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia?: unknown }).varia = previousVaria
      vi.useRealTimers()
    })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, {
          kind: 'ssisEditor',
          onClose: vi.fn(),
          children: createElement('div', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dpi-t' },
            createElement(DialogHeading, { id: 'dpi-t', title: 'Execute SQL', closeLabel: 'Close', onClose: vi.fn() })
          )
        })
      }))
    })
    expect(open).toHaveBeenCalledTimes(1)
    const doc = fake.child.document

    // Queue a pending resize save, then click Maximize: normal bounds are saved first and pending timer is canceled.
    Object.assign(fake.child, { innerWidth: 1080, innerHeight: 770, outerWidth: 1080, outerHeight: 770 })
    await act(async () => { fake.emit('resize') })
    await act(async () => { doc.querySelector<HTMLButtonElement>('[aria-label="Maximize Window"]')!.click() })

    // OS fires a resize with DPI/multi-monitor mismatched outerWidth (< availWidth - 4) while IPC is in flight and after it resolves.
    Object.assign(fake.child, { innerWidth: 1536, innerHeight: 864, outerWidth: 1536, outerHeight: 864 })
    await act(async () => { fake.emit('resize') })
    await act(async () => { resolveToggle({ ok: true, value: { maximized: true } }); await Promise.resolve() })
    await act(async () => { fake.emit('resize'); vi.advanceTimersByTime(500) })

    // Button stays Restore window and saved normal bounds were NOT clobbered with 1536x864.
    expect(doc.querySelector('[aria-label="Restore Window"]')).not.toBeNull()
    expect(JSON.parse(localStorage.getItem('varia.dialogWindow.ssisEditor') ?? '{}')).toEqual({ x: 120, y: 80, width: 1080, height: 770 })

    // Unmounting while a maximize toggle is in flight (after DPI-mismatched OS resize) must not overwrite saved normal bounds.
    await act(async () => { doc.querySelector<HTMLButtonElement>('[aria-label="Restore Window"]')!.click() })
    Object.assign(fake.child, { innerWidth: 1080, innerHeight: 770, outerWidth: 1080, outerHeight: 770 })
    await act(async () => { resolveToggle({ ok: true, value: { maximized: false } }); await Promise.resolve() })
    await act(async () => { doc.querySelector<HTMLButtonElement>('[aria-label="Maximize Window"]')!.click() })
    Object.assign(fake.child, { innerWidth: 1600, innerHeight: 900, outerWidth: 1600, outerHeight: 900 })
    act(() => { root.unmount() })
    expect(JSON.parse(localStorage.getItem('varia.dialogWindow.ssisEditor') ?? '{}')).toEqual({ x: 120, y: 80, width: 1080, height: 770 })
    await act(async () => { resolveToggle({ ok: true, value: { maximized: true } }); await Promise.resolve() })
  })
  it('autofocuses the initial target element inside child OS dialog windows for SSIS modals when dialogWindows is true', async () => {
    const cases: Array<{ name: string; element: ReturnType<typeof createElement>; expectedSelector: string }> = [
      {
        name: 'ExpressionEditorModal',
        element: createElement(ExpressionEditorModal, {
          request: { projectId: 'p1', targetLabel: 'Task1', propertyName: 'SqlStatementSource', initialExpression: '1 + 1' },
          evaluate: vi.fn(async () => ({ valid: true, resultType: 'DT_I4', resultValue: '2', isNull: false, diagnostics: [], referencedVariables: [], tokens: [] })),
          onApply: vi.fn(),
          onCancel: vi.fn()
        }),
        expectedSelector: 'textarea.ssis-expr-textarea'
      },
      {
        name: 'UnlockModal',
        element: createElement(UnlockModal, {
          project: {
            id: 'p1', name: 'P1', projectKey: 'k1', relativePath: 'P1.dtproj', isExternal: false, trusted: true, state: 'locked',
            vaultUnlocked: false, startup: true, deploymentModel: 'Project', targetServerVersion: 'SQLServer2022',
            protectionLevel: 'EncryptAllWithPassword', requiresPassword: true, hasProjectParams: false, projectParamCount: 0,
            sensitiveParamCount: 0, packages: [], connectionManagers: [], externalScripts: [], variaLayouts: []
          },
          otherLockedCount: 0,
          vaultAvailable: true,
          onUnlock: vi.fn(async () => {}),
          onUnloadInstead: vi.fn(async () => {}),
          onClose: vi.fn()
        }),
        expectedSelector: '#ssis-unlock-password'
      },
      {
        name: 'NewProjectModal',
        element: createElement(NewProjectModal, {
          initialMode: 'newSolution',
          canAddToSolution: false,
          vaultAvailable: true,
          onPickFolder: vi.fn(async () => null),
          onCreate: vi.fn(async () => {}),
          onClose: vi.fn()
        }),
        expectedSelector: '#ssis-new-project-name'
      },
      {
        name: 'VaultModal',
        element: createElement(VaultModal, {
          vault: { available: true, entries: [] },
          busy: false,
          onForget: vi.fn(async () => {}),
          onForgetAll: vi.fn(async () => {}),
          onClose: vi.fn()
        }),
        expectedSelector: '.dialog-footer button:not(:disabled)'
      },
      {
        name: 'ConnectionManagerEditor',
        element: createElement(ConnectionManagerEditor, {
          mode: 'create',
          project: {
            id: 'p1', name: 'P1', projectKey: 'k1', relativePath: 'P1.dtproj', isExternal: false, trusted: true, state: 'loaded',
            vaultUnlocked: false, startup: true, deploymentModel: 'Project', targetServerVersion: 'SQLServer2022',
            protectionLevel: 'DontSaveSensitive', requiresPassword: false, hasProjectParams: false, projectParamCount: 0,
            sensitiveParamCount: 0, packages: [], connectionManagers: [], externalScripts: [], variaLayouts: []
          },
          trusted: true,
          onSave: vi.fn(async () => {}),
          onTest: vi.fn(async () => ({ ok: true, status: 'succeeded' as const, engine: 'sqlclient' as const, elapsedMs: 5, message: 'OK' })),
          onClose: vi.fn()
        }),
        expectedSelector: '#ssis-cm-name'
      },
      {
        name: 'SsisEditorModal',
        element: createElement(SsisEditorModal, {
          target: {
            kind: 'executable',
            executable: {
              id: 'e1', refId: 'Package\\Exec', dtsId: '{1}', objectName: 'Exec', creationName: 'Microsoft.ExecuteSQLTask',
              executableType: 'Microsoft.ExecuteSQLTask', kind: 'ExecuteSql', isContainer: false, disabled: false,
              delayValidation: false, hasDataFlow: false, dataFlowComponentCount: 0, propertyExpressions: [],
              executables: [], precedenceConstraints: [], eventHandlers: []
            },
            onApply: vi.fn()
          },
          packageId: 'pkg1',
          connections: [],
          onClose: vi.fn()
        }),
        expectedSelector: 'input[aria-label="Execute SQL Task Name"]'
      },
      {
        name: 'DeployModal',
        element: createElement(DeployModal, {
          projects: [{
            id: 'p1', name: 'RetailDW', projectKey: 'k1', relativePath: 'RetailDW.dtproj', isExternal: false, trusted: true, state: 'loaded',
            vaultUnlocked: false, startup: true, deploymentModel: 'Project', targetServerVersion: 'SQLServer2022',
            protectionLevel: 'DontSaveSensitive', requiresPassword: false, hasProjectParams: false, projectParamCount: 0,
            sensitiveParamCount: 0, packages: [], connectionManagers: [], externalScripts: [], variaLayouts: []
          }],
          connections: [],
          onTrustWorkspace: vi.fn(async () => {}),
          onBuild: vi.fn(async () => ({}) as never),
          onListCatalog: vi.fn(async () => ({}) as never),
          onDiff: vi.fn(async () => ({}) as never),
          onDeploy: vi.fn(async () => ({}) as never),
          onCancelRequest: vi.fn(async () => {}),
          onClose: vi.fn()
        }),
        expectedSelector: '#ssis-deploy-project'
      },
      {
        name: 'ImportSsisdbModal',
        element: createElement(ImportSsisdbModal, {
          connections: [],
          onListCatalog: vi.fn(async () => ({}) as never),
          onPickIspacFile: vi.fn(async () => null),
          onPickFolder: vi.fn(async () => null),
          onImport: vi.fn(async () => ({}) as never),
          onCancelRequest: vi.fn(async () => {}),
          onClose: vi.fn()
        }),
        expectedSelector: '.segmented-option[aria-checked="true"]'
      }
    ]

    for (const testCase of cases) {
      const host = document.createElement('div')
      document.body.append(host)
      const fake = fakeChild()
      const openSpy = vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
      const workbench = { platform: 'win32', attachWindow: () => ({ dispose: vi.fn() }), dialogWindows: true } as unknown as Workbench
      const root = createRoot(host)
      await act(async () => {
        root.render(createElement(WorkbenchProvider, { workbench, children: testCase.element }))
      })
      const expectedEl = fake.child.document.querySelector(testCase.expectedSelector)
      expect(expectedEl, testCase.name).not.toBeNull()
      expect(fake.child.document.activeElement, testCase.name).toBe(expectedEl)
      if (testCase.name === 'DeployModal') {
        expect(openSpy.mock.calls[0]?.[1]).toMatch(/^varia-dialog-ssisDeploy-/)
        expect(fake.child.document.querySelector('.dialog-titlebar [aria-label="Maximize Window"]')).not.toBeNull()
      } else if (testCase.name === 'ImportSsisdbModal') {
        expect(openSpy.mock.calls[0]?.[1]).toMatch(/^varia-dialog-ssisImport-/)
        expect(fake.child.document.querySelector('.dialog-titlebar [aria-label="Maximize Window"]')).not.toBeNull()
      }
      act(() => { root.unmount() })
      host.remove()
      vi.restoreAllMocks()
    }
  })
})

describe('preparePopoutDocument', () => {
  it('writes an HTML5 doctype when the child document opens in BackCompat mode and skips when already CSS1Compat', () => {
    const quirksDoc = document.implementation.createHTMLDocument('')
    Object.defineProperty(quirksDoc, 'compatMode', { value: 'BackCompat', configurable: true })
    const open = vi.fn(), write = vi.fn(), close = vi.fn()
    Object.assign(quirksDoc, { open, write, close })
    const quirksFrame = preparePopoutDocument({ document: quirksDoc, closed: false } as unknown as Window, document, 'Options')
    quirksFrame.dispose()
    expect(open).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith('<!doctype html><html><head><meta charset="UTF-8"></head><body></body></html>')
    expect(close).toHaveBeenCalledTimes(1)

    const standardsDoc = document.implementation.createHTMLDocument('')
    Object.defineProperty(standardsDoc, 'compatMode', { value: 'CSS1Compat', configurable: true })
    const sOpen = vi.fn(), sWrite = vi.fn(), sClose = vi.fn()
    Object.assign(standardsDoc, { open: sOpen, write: sWrite, close: sClose })
    const standardsFrame = preparePopoutDocument({ document: standardsDoc, closed: false } as unknown as Window, document, 'Options')
    standardsFrame.dispose()
    expect(sOpen).not.toHaveBeenCalled()
    expect(sWrite).not.toHaveBeenCalled()
    expect(sClose).not.toHaveBeenCalled()
  })

  it('clones non-Monaco stylesheets while excluding [data-monaco-style] initially and on mutations', async () => {
    const main = document.implementation.createHTMLDocument('Main')
    const appStyle = main.createElement('style')
    appStyle.textContent = '.app { color: red; }'
    const monacoStyle = main.createElement('style')
    monacoStyle.dataset.monacoStyle = '1'
    monacoStyle.textContent = '.monaco-editor { color: blue; }'
    main.head.append(appStyle, monacoStyle)

    const childDoc = document.implementation.createHTMLDocument('')
    Object.defineProperty(childDoc, 'compatMode', { value: 'CSS1Compat', configurable: true })
    const existingMonacoClone = childDoc.createElement('style')
    existingMonacoClone.dataset.monacoStyle = '1'
    existingMonacoClone.textContent = '.monaco-editor { color: blue; }'
    childDoc.head.append(existingMonacoClone)

    const frame = preparePopoutDocument({ document: childDoc, closed: false } as unknown as Window, main, 'Popout')
    try {
      expect([...childDoc.head.querySelectorAll('style:not([data-monaco-style])')].map(el => el.textContent)).toEqual(['.app { color: red; }'])
      // Existing Monaco clone in popout <head> stays untouched and is not duplicated.
      expect([...childDoc.head.querySelectorAll('style[data-monaco-style]')]).toEqual([existingMonacoClone])

      const dynamicMonacoStyle = main.createElement('style')
      dynamicMonacoStyle.dataset.monacoStyle = '1'
      dynamicMonacoStyle.textContent = '.monaco-dynamic { color: green; }'
      const dynamicAppStyle = main.createElement('style')
      dynamicAppStyle.textContent = '.app-2 { color: purple; }'
      main.head.append(dynamicMonacoStyle, dynamicAppStyle)
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 0))

      expect([...childDoc.head.querySelectorAll('style:not([data-monaco-style])')].map(el => el.textContent)).toEqual(['.app { color: red; }', '.app-2 { color: purple; }'])
      expect([...childDoc.head.querySelectorAll('style[data-monaco-style]')]).toEqual([existingMonacoClone])
    } finally {
      frame.dispose()
    }
  })

  it('anchors DialogWindow bounds to the active popout window on Monitor 2 and attaches with its workspace scope', async () => {
    const monitor2Popout = {
      closed: false,
      screenX: 1920,
      screenY: 40,
      outerWidth: 1200,
      outerHeight: 900,
      screen: { availWidth: 2560, availHeight: 1440 },
      focus: vi.fn()
    } as unknown as Window
    vi.spyOn(windows, 'active').mockReturnValue(monitor2Popout)
    vi.spyOn(windows, 'workspaceOf').mockImplementation(target => (target === monitor2Popout ? 'ssis' : 'sql'))

    const host = document.createElement('div')
    document.body.append(host)
    const fake = fakeChild()
    const attachWindow = vi.fn(() => ({ dispose: vi.fn() }))
    const open = vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
    const workbench = { platform: 'win32', attachWindow, dialogWindows: true } as unknown as Workbench
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, {
          kind: 'ssisEditor',
          title: 'Monitor 2 Task Editor',
          onClose: vi.fn(),
          children: createElement('div', { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'm2-t' },
            createElement(DialogHeading, { id: 'm2-t', title: 'Monitor 2 Task Editor', closeLabel: 'Close', onClose: vi.fn() })
          )
        })
      }))
    })

    const [, , features] = open.mock.calls[0] as [string, string, string]
    const match = /^left=(-?\d+),top=(-?\d+),width=(\d+),height=(\d+)$/.exec(features)
    expect(match).not.toBeNull()
    const left = Number(match![1])
    // Centred over Monitor 2 popout (screenX=1920, outerWidth=1200 -> left ~ 1990), never Monitor 1 Main!
    expect(left).toBeGreaterThanOrEqual(1920)
    expect(attachWindow).toHaveBeenCalledWith(fake.child, 'ssis')
  })

  it('uses pageZoomFactor() when centring and fitting a dialog window on open', async () => {
    const anchor = {
      closed: false,
      screenX: 2000,
      screenY: 100,
      outerWidth: 1440,
      outerHeight: 960,
      screen: { availWidth: 2560, availHeight: 1440 },
      focus: vi.fn()
    } as unknown as Window
    vi.spyOn(windows, 'active').mockReturnValue(anchor)
    const previousVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1.2 }

    const host = document.createElement('div')
    document.body.append(host)
    const fake = fakeChild()
    const open = vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
    const workbench = { platform: 'win32', attachWindow: () => ({ dispose: vi.fn() }), dialogWindows: true } as unknown as Workbench
    const root = createRoot(host)
    cleanups.push(() => {
      act(() => { root.unmount() })
      host.remove()
      ;(window as unknown as { varia?: unknown }).varia = previousVaria
    })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, {
          kind: 'options',
          onClose: vi.fn(),
          children: createElement('form', { role: 'dialog', 'aria-modal': 'true' })
        })
      }))
    })

    // 960x700 CSS px occupies 1152x840 DIPs at 120% zoom -> centred at (2144, 160) DIPs, size stays 960x700 CSS px.
    expect(open.mock.calls[0]?.[2]).toBe('left=2144,top=160,width=960,height=700')
  })

  it('clamps centred y to availTop for a maximized Windows anchor, handles negative left monitors, and respects minDip when zoomed out', () => {
    // Maximized Windows anchor reports screenY = -8 and outerHeight = availHeight + 16; tall zoomed dialog clamps y to availTop = 0.
    const maxWin = { screenX: -8, screenY: -8, outerWidth: 1382, outerHeight: 744, screen: { availTop: 0 } }
    expect(dialogWindowBounds('options', maxWin, { width: 1366, height: 728 }, null, 1.44)).toMatchObject({ y: 16, width: 926, height: 483, positioned: false })
    expect(dialogWindowBounds('options', { ...maxWin, outerHeight: 700 }, { width: 1366, height: 728 }, null, 1.44)).toMatchObject({ y: 0 })

    // Negative left monitor keeps negative DIP x without zoom scaling.
    const leftMonitor = { screenX: -1400, screenY: 120, outerWidth: 1280, outerHeight: 860, screen: { availTop: 0 } }
    expect(dialogWindowBounds('options', leftMonitor, { width: 1600, height: 1000 }, null, 1.2)).toEqual({ x: -1336, y: 130, width: 960, height: 700, positioned: false })

    // Saved positioned bounds under zoom: fitting ones restore directly; overflowing ones reset to default & re-centre.
    const savedFit = JSON.stringify({ x: -1200, y: 140, width: 960, height: 700 })
    expect(dialogWindowBounds('options', leftMonitor, { width: 1600, height: 1000 }, savedFit, 1.2)).toEqual({ x: -1200, y: 140, width: 960, height: 700, positioned: true })
    const savedOverflow = JSON.stringify({ x: -1200, y: 140, width: 1400, height: 900 })
    expect(dialogWindowBounds('options', leftMonitor, { width: 1600, height: 1000 }, savedOverflow, 1.2)).toEqual({ x: -1336, y: 130, width: 960, height: 700, positioned: false })

    // Zoomed out (level -2 -> 1 / 1.44): 960x700 CSS scales below 800x560 min DIPs, so centring uses the 800x560 min DIPs main creates.
    const zoomedOut = dialogWindowBounds('options', { screenX: 100, screenY: 50, outerWidth: 1440, outerHeight: 960, screen: { availTop: 0 } }, { width: 1920, height: 1040 }, null, 1 / 1.44)
    expect(zoomedOut).toEqual({ x: 420, y: 250, width: 960, height: 700, positioned: false })
  })

  it('guards fast close before zoom sync and zoom-out min-size clamping when saving dialog bounds', async () => {
    const previousVaria = (window as unknown as { varia?: unknown }).varia
    const anchor = {
      closed: false,
      screenX: 100,
      screenY: 50,
      outerWidth: 1440,
      outerHeight: 960,
      screen: { availWidth: 1920, availHeight: 1040, availTop: 0 },
      focus: vi.fn()
    } as unknown as Window
    vi.spyOn(windows, 'active').mockReturnValue(anchor)
    cleanups.push(() => { ;(window as unknown as { varia?: unknown }).varia = previousVaria })

    // 1. Fast close at 120% zoom while child still has stale 100% innerWidth/innerHeight (1152x840) matching outerWidth/outerHeight.
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1.2 }
    const host1 = document.createElement('div')
    document.body.append(host1)
    const fake1 = fakeChild()
    Object.assign(fake1.child, { screenX: 244, screenY: 110, innerWidth: 1152, innerHeight: 840, outerWidth: 1152, outerHeight: 840 })
    vi.spyOn(window, 'open').mockImplementation(() => fake1.child as unknown as Window)
    const workbench = { platform: 'win32', attachWindow: () => ({ dispose: vi.fn() }), dialogWindows: true } as unknown as Workbench
    const root1 = createRoot(host1)
    await act(async () => {
      root1.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, { kind: 'options', onClose: vi.fn(), children: createElement('form', { role: 'dialog' }) })
      }))
    })
    act(() => { root1.unmount() })
    host1.remove()
    expect(JSON.parse(localStorage.getItem('varia.dialogWindow.options') ?? '{}')).toEqual({ x: 244, y: 110, width: 960, height: 700, zoom: 1.2 })

    // 2. Reverse fast close at 100% zoom while child briefly has stale 120% innerWidth/innerHeight (800x583) with 960x700 outer DIPs.
    localStorage.clear()
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1 }
    const host2 = document.createElement('div')
    document.body.append(host2)
    const fake2 = fakeChild()
    Object.assign(fake2.child, { screenX: 244, screenY: 110, innerWidth: 800, innerHeight: 583, outerWidth: 960, outerHeight: 700 })
    vi.spyOn(window, 'open').mockImplementation(() => fake2.child as unknown as Window)
    const root2 = createRoot(host2)
    await act(async () => {
      root2.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, { kind: 'options', onClose: vi.fn(), children: createElement('form', { role: 'dialog' }) })
      }))
    })
    act(() => { root2.unmount() })
    host2.remove()
    expect(JSON.parse(localStorage.getItem('varia.dialogWindow.options') ?? '{}')).toEqual({ x: 244, y: 110, width: 960, height: 700 })

    // 3. Zoomed out (1/1.44): main clamps 960x700 CSS up to 800x560 min DIPs (innerWidth 1152x806); closing unresized keeps 960x700 CSS.
    localStorage.clear()
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1 / 1.44 }
    const host3 = document.createElement('div')
    document.body.append(host3)
    const fake3 = fakeChild()
    Object.assign(fake3.child, { screenX: 420, screenY: 250, innerWidth: 1152, innerHeight: 806, outerWidth: 800, outerHeight: 560 })
    vi.spyOn(window, 'open').mockImplementation(() => fake3.child as unknown as Window)
    const root3 = createRoot(host3)
    await act(async () => {
      root3.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, { kind: 'options', onClose: vi.fn(), children: createElement('form', { role: 'dialog' }) })
      }))
    })
    act(() => { root3.unmount() })
    host3.remove()
    expect(JSON.parse(localStorage.getItem('varia.dialogWindow.options') ?? '{}')).toEqual({ x: 420, y: 250, width: 960, height: 700, zoom: 1 / 1.44 })

    // 4. Explicitly resizing larger while zoomed out (outerWidth 900 > minWidth 800) persists the larger CSS size instead of reverting.
    localStorage.clear()
    const host4 = document.createElement('div')
    document.body.append(host4)
    const fake4 = fakeChild()
    Object.assign(fake4.child, { screenX: 420, screenY: 250, innerWidth: 1296, innerHeight: 893, outerWidth: 900, outerHeight: 620 })
    vi.spyOn(window, 'open').mockImplementation(() => fake4.child as unknown as Window)
    const root4 = createRoot(host4)
    await act(async () => {
      root4.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, { kind: 'options', onClose: vi.fn(), children: createElement('form', { role: 'dialog' }) })
      }))
    })
    act(() => { root4.unmount() })
    host4.remove()
    expect(JSON.parse(localStorage.getItem('varia.dialogWindow.options') ?? '{}')).toEqual({ x: 420, y: 250, width: 1296, height: 893, zoom: 1 / 1.44 })

    // 5. Single-axis innerWidth vs outerWidth mismatch (e.g. docked side DevTools) does not trigger the dual-axis stale-zoom override.
    localStorage.clear()
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1 }
    const host5 = document.createElement('div')
    document.body.append(host5)
    const fake5 = fakeChild()
    Object.assign(fake5.child, { screenX: 244, screenY: 110, innerWidth: 820, innerHeight: 700, outerWidth: 1100, outerHeight: 700 })
    vi.spyOn(window, 'open').mockImplementation(() => fake5.child as unknown as Window)
    const root5 = createRoot(host5)
    await act(async () => {
      root5.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, { kind: 'options', onClose: vi.fn(), children: createElement('form', { role: 'dialog' }) })
      }))
    })
    act(() => { root5.unmount() })
    host5.remove()
    expect(JSON.parse(localStorage.getItem('varia.dialogWindow.options') ?? '{}')).toEqual({ x: 244, y: 110, width: 820, height: 700 })
  })

  it('compensates for Windows frameless thickFrame TLBR(0, T, T, T) HWND outset when saving dialog bounds (electron#51679)', async () => {
    const previousVaria = (window as unknown as { varia?: unknown }).varia
    const anchor = {
      closed: false,
      screenX: 0,
      screenY: 0,
      outerWidth: 1024,
      outerHeight: 1000,
      screen: { availWidth: 1920, availHeight: 1040, availTop: 0 },
      focus: vi.fn()
    } as unknown as Window
    vi.spyOn(windows, 'active').mockReturnValue(anchor)
    cleanups.push(() => { ;(window as unknown as { varia?: unknown }).varia = previousVaria })
    const winWorkbench = { platform: 'win32', attachWindow: () => ({ dispose: vi.fn() }), dialogWindows: true } as unknown as Workbench
    const linuxWorkbench = { platform: 'linux', attachWindow: () => ({ dispose: vi.fn() }), dialogWindows: true } as unknown as Workbench
    const macWorkbench = { platform: 'darwin', attachWindow: () => ({ dispose: vi.fn() }), dialogWindows: true } as unknown as Workbench

    const mountAndClose = async (wb: Workbench, childProps: Partial<Window>) => {
      const host = document.createElement('div')
      document.body.append(host)
      const fake = fakeChild()
      Object.assign(fake.child, childProps)
      vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
      const root = createRoot(host)
      await act(async () => {
        root.render(createElement(WorkbenchProvider, {
          workbench: wb,
          children: createElement(DialogWindow, { kind: 'options', onClose: vi.fn(), children: createElement('form', { role: 'dialog' }) })
        }))
      })
      act(() => { root.unmount() })
      host.remove()
      return JSON.parse(localStorage.getItem('varia.dialogWindow.options') ?? '{}')
    }

    // 1. Windows at 120% zoom, resized to 991x688 DIPs at (17, 20): the raw HWND is 1007x696 at (9, 20).
    localStorage.clear()
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1.2 }
    expect(await mountAndClose(winWorkbench, { screenX: 9, screenY: 20, innerWidth: 826, innerHeight: 573, outerWidth: 1007, outerHeight: 696 })).toEqual({ x: 17, y: 20, width: 826, height: 573, zoom: 1.2 })

    // 2. Windows at 100% zoom and negative left-monitor screenX (-1208 -> -1200).
    localStorage.clear()
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1 }
    expect(await mountAndClose(winWorkbench, { screenX: -1208, screenY: 20, innerWidth: 826, innerHeight: 573, outerWidth: 842, outerHeight: 581 })).toEqual({ x: -1200, y: 20, width: 826, height: 573 })

    // 3. Windows fractional DPI odd-delta averaging: T≈7.27 (deltaW=15, deltaH=7) resolves to 7, not 8.
    localStorage.clear()
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1 }
    expect(await mountAndClose(winWorkbench, { screenX: 100, screenY: 20, innerWidth: 826, innerHeight: 573, outerWidth: 841, outerHeight: 580 })).toEqual({ x: 107, y: 20, width: 826, height: 573 })

    // 4. Windows with 0 inset (future Electron fix) + 1 px zoom rounding at 144% (800*1.44=1152 vs 1153, 560*1.44=806 vs 807): no false +1 shift.
    localStorage.clear()
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1.44 }
    expect(await mountAndClose(winWorkbench, { screenX: 17, screenY: 20, innerWidth: 800, innerHeight: 560, outerWidth: 1153, outerHeight: 807 })).toEqual({ x: 17, y: 20, width: 800, height: 560, zoom: 1.44 })

    // 5. Windows staleZoom fast close at 120% zoom with 8 px thickFrame outset restores x=17 and strips 16/8 inset before dividing by zoom.
    localStorage.setItem('varia.dialogWindow.options', JSON.stringify({ width: 826, height: 573 }))
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1.2 }
    expect(await mountAndClose(winWorkbench, { screenX: 9, screenY: 20, innerWidth: 991, innerHeight: 688, outerWidth: 1007, outerHeight: 696 })).toEqual({ x: 17, y: 20, width: 826, height: 573, zoom: 1.2 })

    // 6. Windows zoomed out (1/1.44): min-clamped 800x560 DIPs with 8 px inset preserves 960x700 CSS (both normal and staleZoom), while explicit larger resize persists.
    const largeAnchor = { ...anchor, screenX: 100, screenY: 50, outerWidth: 1440, outerHeight: 960, screen: { availWidth: 1920, availHeight: 1040, availTop: 0 } } as unknown as Window
    vi.spyOn(windows, 'active').mockReturnValue(largeAnchor)
    localStorage.clear()
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1 / 1.44 }
    expect(await mountAndClose(winWorkbench, { screenX: 412, screenY: 250, innerWidth: 1152, innerHeight: 806, outerWidth: 816, outerHeight: 568 })).toEqual({ x: 420, y: 250, width: 960, height: 700, zoom: 1 / 1.44 })
    localStorage.clear()
    expect(await mountAndClose(winWorkbench, { screenX: 412, screenY: 250, innerWidth: 800, innerHeight: 560, outerWidth: 816, outerHeight: 568 })).toEqual({ x: 420, y: 250, width: 960, height: 700, zoom: 1 / 1.44 })
    localStorage.clear()
    expect(await mountAndClose(winWorkbench, { screenX: 412, screenY: 250, innerWidth: 1296, innerHeight: 893, outerWidth: 916, outerHeight: 628 })).toEqual({ x: 420, y: 250, width: 1296, height: 893, zoom: 1 / 1.44 })

    // 7. Unmaximized Windows dialog near workArea edge (logical 1900x1030, raw HWND 1916x1038 on 1920x1040) is NOT misclassified as maximized, while a truly maximized dialog still skips saving.
    localStorage.clear()
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => 1 }
    expect(await mountAndClose(winWorkbench, { screenX: 2, screenY: 5, innerWidth: 1900, innerHeight: 1030, outerWidth: 1916, outerHeight: 1038, screen: { availWidth: 1920, availHeight: 1040 } as Screen })).toEqual({ x: 10, y: 5, width: 1900, height: 1030 })
    localStorage.clear()
    expect(await mountAndClose(winWorkbench, { screenX: -8, screenY: -8, innerWidth: 1920, innerHeight: 1040, outerWidth: 1936, outerHeight: 1056, screen: { availWidth: 1920, availHeight: 1040 } as Screen })).toEqual({})
    localStorage.clear()
    expect(await mountAndClose(winWorkbench, { screenX: -8, screenY: 0, innerWidth: 1920, innerHeight: 1040, outerWidth: 1936, outerHeight: 1048, screen: { availWidth: 1920, availHeight: 1040 } as Screen })).toEqual({})

    // 8. Non-Windows (Linux & macOS) never adjust screenX even if outerWidth/outerHeight differ.
    localStorage.clear()
    expect(await mountAndClose(linuxWorkbench, { screenX: 9, screenY: 20, innerWidth: 826, innerHeight: 573, outerWidth: 842, outerHeight: 581 })).toEqual({ x: 9, y: 20, width: 826, height: 573 })
    localStorage.clear()
    expect(await mountAndClose(macWorkbench, { screenX: 9, screenY: 20, innerWidth: 826, innerHeight: 573, outerWidth: 842, outerHeight: 581 })).toEqual({ x: 9, y: 20, width: 826, height: 573 })

    // 9. Windows with docked bottom or side DevTools does not misidentify DevTools as a thickFrame inset.
    localStorage.clear()
    expect(await mountAndClose(winWorkbench, { screenX: 100, screenY: 50, innerWidth: 960, innerHeight: 560, outerWidth: 976, outerHeight: 868 })).toEqual({ x: 100, y: 50, width: 960, height: 560 })
    localStorage.clear()
    expect(await mountAndClose(winWorkbench, { screenX: 100, screenY: 50, innerWidth: 820, innerHeight: 700, outerWidth: 1116, outerHeight: 708 })).toEqual({ x: 100, y: 50, width: 820, height: 700 })
  })
})

describe('a dialog window left open, zoomed, resized and reopened', () => {
  /** Opens child windows as main and the OS do: the requested CSS size times the zoom in screen DIPs, at least the kind's
   *  minimum, `grow` larger (display scaling), with the page's inner size following the zoom and its outer size not. */
  function desktop(options: { grow?: number; refuse?: number; screen?: object; nativeBounds?: object; platform?: 'win32' | 'linux' | 'darwin'; kind?: 'options' | 'connect'; thickFrame?: number } = {}) {
    const state = { zoom: 1 }
    let refuse = options.refuse ?? 0
    const kind = options.kind ?? 'options', inset = options.thickFrame ?? 0
    const previousVaria = (window as unknown as { varia?: unknown }).varia
    ;(window as unknown as { varia?: unknown }).varia = { zoomFactor: () => state.zoom }
    vi.useFakeTimers()
    cleanups.push(() => { ;(window as unknown as { varia?: unknown }).varia = previousVaria; vi.useRealTimers() })
    const anchor = { closed: false, screenX: 100, screenY: 50, outerWidth: 1440, outerHeight: 960, screen: { availWidth: 1920, availHeight: 1040, availTop: 0 }, focus: vi.fn() } as unknown as Window
    vi.spyOn(windows, 'active').mockReturnValue(anchor)
    const requests: string[] = [], { minWidth, minHeight } = dialogWindowKinds[kind]
    let current: { child: ReturnType<typeof fakeChild>['child']; dip: { x: number; y: number; width: number; height: number } }
    vi.spyOn(window, 'open').mockImplementation((_url, _name, features) => {
      requests.push(features!)
      if (refuse > 0) { refuse--; return null }
      const [x, y, width, height] = features!.match(/-?\d+/g)!.map(Number), fake = fakeChild(), grow = options.grow ?? 0
      const dip = { x, y, width: Math.max(minWidth, Math.round(width * state.zoom)) + grow, height: Math.max(minHeight, Math.round(height * state.zoom)) + grow }
      if (options.nativeBounds) Object.assign(dip, options.nativeBounds)
      Object.defineProperties(fake.child, {
        screenX: { get: () => dip.x - inset }, screenY: { get: () => dip.y }, outerWidth: { get: () => dip.width + inset * 2 }, outerHeight: { get: () => dip.height + inset },
        innerWidth: { get: () => Math.round(dip.width / state.zoom) }, innerHeight: { get: () => Math.round(dip.height / state.zoom) }
      })
      if (options.screen) Object.assign(fake.child, { screen: options.screen })
      current = { child: fake.child, dip }
      return fake.child as unknown as Window
    })
    const workbench = { platform: options.platform ?? 'linux', attachWindow: () => ({ dispose: vi.fn() }), dialogWindows: true } as unknown as Workbench
    /** Opens the dialog, runs `during` once it has settled, closes it, and returns the bounds it opened with in screen DIPs. */
    const session = async (zoom: number, during?: (dip: typeof current.dip, raise: (request: number) => Promise<void>, child: typeof current.child) => unknown) => {
      state.zoom = zoom
      const host = document.createElement('div'), root = createRoot(host)
      const render = (raise?: number) => act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: createElement(DialogWindow, { kind, raise, onClose: vi.fn(), children: createElement('form', { role: 'dialog' }) }) })) })
      await render()
      const opened = { ...current.dip }
      await act(async () => { vi.advanceTimersByTime(1100) })
      await during?.(current.dip, render, current.child)
      await act(async () => { vi.advanceTimersByTime(1100) })
      act(() => { root.unmount() })
      return opened
    }
    return { state, requests, session }
  }
  const saved = () => JSON.parse(localStorage.getItem('varia.dialogWindow.options') ?? 'null')

  it('keeps a size between the minimum in screen DIPs and that minimum times the zoom, and its place', async () => {
    const { session } = desktop()
    await session(1.2, dip => Object.assign(dip, { x: 700, y: 300, width: 900, height: 650 }))
    expect(saved()).toEqual({ x: 700, y: 300, width: 750, height: 542, zoom: 1.2 })
    expect(await session(1.2)).toEqual({ x: 700, y: 300, width: 900, height: 650 })
    // At 100 % the minimum raises it, in the same place, and leaving it alone keeps the smaller size for 120 %.
    expect(await session(1)).toEqual({ x: 700, y: 300, width: 800, height: 560 })
    expect(await session(1.2)).toEqual({ x: 700, y: 300, width: 900, height: 650 })
  })
  it('keeps the size it opened with when only the zoom changes, however often, and still notes a move', async () => {
    const { state, session } = desktop()
    for (let round = 0; round < 3; round++) expect(await session(1.2, () => { state.zoom = 1 })).toMatchObject({ width: 1152, height: 840 })
    localStorage.clear()
    for (let round = 0; round < 3; round++) expect(await session(1, () => { state.zoom = 1.2 })).toMatchObject({ width: 960, height: 700 })
    // Zoomed in while open, the page's own size is under the minimum: the move counts all the same.
    await session(1, dip => { state.zoom = 1.44; Object.assign(dip, { x: 300, y: 200 }) })
    expect(await session(1)).toEqual({ x: 300, y: 200, width: 960, height: 700 })
    // A resize after the zoom is the user's.
    await session(1, dip => { state.zoom = 1.2; Object.assign(dip, { width: 1200, height: 900 }) })
    expect(saved()).toEqual({ x: 300, y: 200, width: 1000, height: 750, zoom: 1.2 })
  })
  it('moves in at a zoom that would put its buttons off the screen, and is back in its place at 100 %', async () => {
    const area = { x: 0, y: 0, width: 1920, height: 1040 }
    const { session } = desktop({ screen: { availLeft: 0, availTop: 0, availWidth: area.width, availHeight: area.height } })
    const corner = { x: 960, y: 340, width: 960, height: 700 }
    await session(1, dip => Object.assign(dip, corner))
    expect(saved()).toEqual({ ...corner, area })
    for (let round = 0; round < 2; round++) expect(await session(1.2)).toEqual({ x: 768, y: 200, width: 1152, height: 840 })
    expect(await session(1)).toEqual(corner)
    // Moved while zoomed, it is remembered where it was left, with that zoom: also over an edge.
    await session(1.2, dip => Object.assign(dip, { x: 1200, y: 400 }))
    expect(saved()).toEqual({ x: 1200, y: 400, width: 960, height: 700, zoom: 1.2, area })
    expect(await session(1.2)).toMatchObject({ x: 768, y: 200 })
    // Left alone at 100 %, it still counts as left at 120 %.
    expect(await session(1)).toMatchObject({ x: 960, y: 340 })
    expect(saved()).toMatchObject({ zoom: 1.2 })
    expect(await session(1.2)).toMatchObject({ x: 768, y: 200 })
    // Moved after a zoom that left its size on the screen alone, it counts as left at the zoom it opened at.
    localStorage.clear()
    const other = desktop()
    await other.session(1, dip => { other.state.zoom = 1.2; Object.assign(dip, { x: 700, y: 300 }) })
    expect(saved()).toEqual({ x: 700, y: 300, width: 960, height: 700 })
    expect(await other.session(1.2)).toEqual({ x: 700, y: 200, width: 1152, height: 840 })
  })
  it('keeps its bounds when it is raised while open, at a zoom or after one', async () => {
    const { state, requests, session } = desktop()
    const placed = { x: 700, y: 150, width: 1200, height: 840 }
    await session(1.2, async (dip, raise, child) => {
      Object.assign(dip, placed)
      await raise(1)
      state.zoom = 1
      await raise(2)
      expect(child.focus).toHaveBeenCalledTimes(2)
      expect(dip).toEqual(placed)
      state.zoom = 1.2
    })
    expect(requests).toHaveLength(1)
    expect(saved()).toEqual({ x: 700, y: 150, width: 1000, height: 700, zoom: 1.2 })
    expect(await session(1.2)).toEqual(placed)
  })
  it('remembers a move to another monitor before the first save poll', async () => {
    const { session } = desktop({
      screen: { availLeft: 1920, availTop: 0, availWidth: 1600, availHeight: 900 },
      nativeBounds: { x: 2000, y: 80 }
    })
    await session(1)
    expect(saved()).toMatchObject({ x: 2000, y: 80, width: 960, height: 700 })
  })
  it('preserves a saved size when main fits a now shorter secondary display, until the user resizes', async () => {
    const original = { x: 2000, y: 80, width: 960, height: 700, area: { x: 1920, y: 0, width: 1600, height: 900 } }
    localStorage.setItem('varia.dialogWindow.options', JSON.stringify(original))
    const { session } = desktop({
      screen: { availLeft: 1920, availTop: 0, availWidth: 1600, availHeight: 620 },
      nativeBounds: { y: 0, height: 620 }
    })
    await session(1)
    expect(saved()).toEqual(original)
    await session(1, dip => { dip.height = 570 })
    expect(saved()).toMatchObject({ x: 2000, y: 0, width: 960, height: 570 })
  })
  it('remembers the work area of the display it is on', async () => {
    const { session } = desktop({ screen: { availLeft: 1920, availTop: 0, availWidth: 2560, availHeight: 1400 } })
    await session(1, dip => Object.assign(dip, { x: 3520, y: 700 }))
    expect(saved()).toEqual({ x: 3520, y: 700, width: 960, height: 700, area: { x: 1920, y: 0, width: 2560, height: 1400 } })
    expect(await session(1.2)).toMatchObject({ x: 3328, y: 560 })
  })
  it('reopens at the same size when only one side was resized after a zoom', async () => {
    for (const [side, length] of [['width', 1100], ['height', 800]] as const) {
      localStorage.clear()
      const { state, session } = desktop()
      const closed = { width: 960, height: 700, [side]: length }
      await session(1, dip => { state.zoom = 1.2; dip[side] = length })
      expect(await session(1.2), side).toMatchObject(closed)
      expect(await session(1.2), side).toMatchObject(closed)
      vi.restoreAllMocks()
    }
  })
  it('leaves the remembered place alone when main refuses it, until the user moves or resizes the window', async () => {
    const away = { x: 5000, y: 80, width: 1100, height: 720 }
    localStorage.setItem('varia.dialogWindow.options', JSON.stringify(away))
    await desktop({ refuse: 1 }).session(1)
    expect(saved()).toEqual(away)
    vi.restoreAllMocks()
    await desktop({ refuse: 1 }).session(1, dip => { dip.x = 400 })
    expect(saved()).toEqual({ x: 400, y: 170, width: 1100, height: 720 })
  })
  it('does not add up the pixels display scaling gives a new window', async () => {
    const { session, requests } = desktop({ grow: 6 })
    for (const zoom of [1, 1, 1, 1.2, 1.2, 1.2]) await session(zoom)
    expect(new Set(requests.map(features => features.replace(/^.*(?=width)/, '')))).toEqual(new Set(['width=960,height=700']))
    expect(saved()).toMatchObject({ width: 960, height: 700 })
  })
  it.each(['options', 'connect'] as const)('keeps %s stable across repeated openings on Windows at 100%% zoom with an 8 px resize border (UI-128)', async kind => {
    const { session, requests } = desktop({ platform: 'win32', kind, thickFrame: 8 })
    const opened = []
    for (let round = 0; round < 6; round++) opened.push(await session(1))
    expect(new Set(opened.map(box => `${box.x},${box.y},${box.width},${box.height}`)).size).toBe(1)
    expect(new Set(requests).size).toBe(1)
    // Moving the dialog saves the exact logical x without an 8 px leftward shift, and subsequent openings stay there.
    await session(1, dip => { dip.x = 500; dip.y = 140 })
    expect(await session(1)).toMatchObject({ x: 500, y: 140 })
    expect(await session(1)).toMatchObject({ x: 500, y: 140 })
  })
  it.each(['options', 'connect'] as const)('keeps %s from growing across repeated openings on Windows with 125%%/150%% display-scale growth and thickFrame border (UI-129)', async kind => {
    const { width, height } = dialogWindowKinds[kind]
    const { session, requests } = desktop({ platform: 'win32', kind, grow: 4, thickFrame: 8 })
    for (let round = 0; round < 6; round++) await session(1)
    expect(new Set(requests)).toEqual(new Set([requests[0]]))
    expect(requests[0]).toContain(`width=${width},height=${height}`)
    // Moving without resizing keeps the requested size rather than persisting the display-scaled +4 px dimensions.
    await session(1, dip => { dip.x = 460; dip.y = 120 })
    expect(JSON.parse(localStorage.getItem(`varia.dialogWindow.${kind}`) ?? '{}')).toEqual({ x: 460, y: 120, width, height })
    expect(await session(1)).toEqual({ x: 460, y: 120, width: width + 4, height: height + 4 })
  })
  it('leaves the remembered bounds alone when a zoom does not let them fit, until the user moves or resizes the window', async () => {
    const { session } = desktop()
    const large = { x: 200, y: 50, width: 1500, height: 900 }
    localStorage.setItem('varia.dialogWindow.options', JSON.stringify(large))
    expect(await session(1.44)).toMatchObject({ width: 1382, height: 1008 })
    expect(saved()).toEqual(large)
    expect(await session(1)).toEqual(large)
    // A default cut to fit is not remembered either.
    localStorage.clear()
    await session(1.5)
    expect(saved()).toBeNull()
    localStorage.setItem('varia.dialogWindow.options', JSON.stringify(large))
    await session(1.44, dip => { dip.x = 400 })
    expect(saved()).toMatchObject({ x: 400, width: 960, height: 700 })
  })
  it('never remembers a minimized window or one on its way out', async () => {
    const { session } = desktop()
    const kept = { x: 200, y: 50, width: 1000, height: 720 }
    localStorage.setItem('varia.dialogWindow.options', JSON.stringify(kept))
    await session(1, dip => Object.assign(dip, { x: -32_000, y: -32_000, width: 160, height: 28 }))
    expect(saved()).toEqual(kept)
    await session(1, dip => Object.assign(dip, { width: 300, height: 200 }))
    expect(saved()).toEqual(kept)
  })
  it('centres at the zoom when main refuses the remembered place, then the remembered size', async () => {
    const away = JSON.stringify({ x: 5000, y: 80, width: 1100, height: 720 })
    localStorage.setItem('varia.dialogWindow.options', away)
    const first = desktop({ refuse: 1 })
    await first.session(1.2)
    // 1100x720 CSS is 1320x864 DIPs, centred over the 1440x960 main window at (100, 50).
    expect(first.requests).toEqual(['left=5000,top=80,width=1100,height=720', 'left=160,top=98,width=1100,height=720'])
    vi.restoreAllMocks()
    localStorage.setItem('varia.dialogWindow.options', away)
    const second = desktop({ refuse: 2 })
    await second.session(1.2)
    // The default 960x700 is 1152x840 DIPs.
    expect(second.requests.slice(1)).toEqual(['left=160,top=98,width=1100,height=720', 'left=244,top=110,width=960,height=700'])
    // Zoomed out, both centre the minimum main raises the window to: 800x560 DIPs.
    vi.restoreAllMocks()
    localStorage.setItem('varia.dialogWindow.options', JSON.stringify({ x: 5000, y: 80, width: 900, height: 600 }))
    const out = desktop({ refuse: 2 })
    await out.session(1 / 1.44)
    expect(out.requests.slice(1)).toEqual(['left=420,top=250,width=900,height=600', 'left=420,top=250,width=960,height=700'])
  })

  it('reparents the existing dialog subtree into main on refused OS close without unmounting children (UI-533)', async () => {
    const { useEffect, useState } = await import('react')
    const host = document.createElement('div')
    document.body.append(host)
    const fake = fakeChild()
    let sawDialogRootDuringAttach = false
    const attachWindow = vi.fn((target: Window) => {
      sawDialogRootDuringAttach = !!target.document.querySelector('.dialog-window-root')
      return { dispose: vi.fn() }
    })
    vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
    const workbench = { platform: 'win32', attachWindow, dialogWindows: true } as unknown as Workbench
    const adopted = vi.fn()
    const stopAdopt = windows.onDidAdopt(adopted)
    const onBackdropMouseDown = vi.fn()
    let mounts = 0, unmounts = 0
    let setDraftExternal!: (value: string) => void

    function StatefulDialog() {
      const [draft, setDraft] = useState('initial')
      setDraftExternal = setDraft
      useEffect(() => {
        mounts++
        return () => { unmounts++ }
      }, [])
      return createElement('form', { role: 'dialog', 'aria-modal': 'true', tabIndex: -1, 'data-draft': draft },
        createElement('input', { value: draft, onChange: event => setDraft(event.target.value) })
      )
    }

    const onClose = vi.fn()
    const root = createRoot(host)
    cleanups.push(() => {
      stopAdopt.dispose()
      act(() => { root.unmount() })
      host.remove()
    })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, { kind: 'options', onClose, onBackdropMouseDown, children: createElement(StatefulDialog) })
      }))
    })

    expect(sawDialogRootDuringAttach).toBe(true)
    const childDialog = fake.child.document.querySelector<HTMLFormElement>('.dialog-window-root > [role="dialog"]')
    expect(childDialog).not.toBeNull()
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)

    await act(async () => { setDraftExternal('unsaved-edit') })
    expect(childDialog!.dataset.draft).toBe('unsaved-edit')

    // Refuse OS close: onClose does not unmount DialogWindow.
    await act(async () => { fake.emit('pagehide') })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)

    const fallbackBackdrop = host.querySelector<HTMLDivElement>('.modal-backdrop')
    expect(fallbackBackdrop).not.toBeNull()
    const fallbackDialog = host.querySelector<HTMLFormElement>('.modal-backdrop > [role="dialog"]')
    expect(fallbackDialog).toBe(childDialog)
    expect(fallbackDialog!.ownerDocument).toBe(document)
    expect(fallbackDialog!.dataset.draft).toBe('unsaved-edit')
    expect(adopted).toHaveBeenCalledTimes(1)
    // Fallback dialog takes focus rather than stranding document.activeElement on body.
    expect(document.activeElement).toBe(fallbackDialog)

    // Backdrop clicks work after reparenting to fallback mode.
    act(() => { fallbackBackdrop!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(onBackdropMouseDown).toHaveBeenCalledTimes(1)

    // Unmounting removes the persistent container cleanly.
    await act(async () => { root.render(createElement(WorkbenchProvider, { workbench, children: null })) })
    expect(unmounts).toBe(1)
    expect(host.querySelector('.modal-backdrop')).toBeNull()
  })

  it('rescues persistent container cleanly into main fallback when attachWindow throws during open (UI-533)', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const fake = fakeChild()
    vi.spyOn(window, 'open').mockImplementation(() => fake.child as unknown as Window)
    const workbench = {
      platform: 'win32',
      attachWindow: () => { throw new Error('attach failed') },
      dialogWindows: true
    } as unknown as Workbench
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    await act(async () => {
      root.render(createElement(WorkbenchProvider, {
        workbench,
        children: createElement(DialogWindow, { kind: 'options', onClose: vi.fn(), children: createElement('form', { role: 'dialog', 'aria-modal': 'true' }) })
      }))
    })

    expect(fake.child.close).toHaveBeenCalled()
    const fallbackDialog = host.querySelector<HTMLFormElement>('.modal-backdrop > [role="dialog"]')
    expect(fallbackDialog).not.toBeNull()
    expect(fallbackDialog!.ownerDocument).toBe(document)
  })

  it('renders fallback markup cleanly under renderToStaticMarkup when dialogWindows is disabled', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server')
    const html = renderToStaticMarkup(createElement(DialogWindow, {
      kind: 'options',
      onClose: vi.fn(),
      children: createElement('form', { role: 'dialog', 'aria-modal': 'true' }, 'SSR body')
    }))
    expect(html).toContain('class="modal-backdrop"')
    expect(html).toContain('SSR body')
    expect(html).not.toContain('<span')
  })
})
