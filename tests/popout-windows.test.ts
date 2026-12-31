import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { dialogRequest, editorPopoutRequest, onDisplay, popoutRequest, PopoutWindows, scaleBounds, settledNativeTheme, zoomFactor, type OpenDetails, type PopoutWindow, restoreFocusMs } from '../src/main/popout-windows'
import { anyPopoutWindowName, dialogLimits, dialogWindowKind, dialogWindowKinds, dialogWindowName, editorPopoutLimits, editorPopoutWindowName, popoutLimits, popoutWindowName } from '../src/shared/popouts'
import { windowControls } from '../src/shared/theme/metrics'
import { nextActivationSequence, UserActivation } from '../src/main/window-roles'

const name = 'varia-popout-' + crypto.randomUUID()
const request = (overrides: Partial<OpenDetails> = {}): OpenDetails => ({ url: 'about:blank', frameName: name, features: 'left=100,top=80,width=640,height=420', disposition: 'new-window', ...overrides })
const primary = { x: 0, y: 0, width: 1920, height: 1040 }, left = { x: -1600, y: 120, width: 1600, height: 860 }

/** A popout window as main sees it, recording what the registry does to it. */
function fakeWindow(id: number) {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const on = (event: string, listener: (...args: unknown[]) => void) => { listeners.set(event, [...listeners.get(event) ?? [], listener]) }
  const emit = (event: string, ...args: unknown[]) => { for (const listener of [...listeners.get(event) ?? []]) listener(...args) }
  // The window's events and its webContents' are apart, as on a BrowserWindow (which has no 'destroyed' of its own).
  const contentsListeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const onContents = (event: string, listener: (...args: unknown[]) => void) => { contentsListeners.set(event, [...contentsListeners.get(event) ?? [], listener]) }
  const emitContents = (event: string, ...args: unknown[]) => { for (const listener of [...contentsListeners.get(event) ?? []]) listener(...args) }
  const off = (event: string, listener: (...args: unknown[]) => void) => { listeners.set(event, (listeners.get(event) ?? []).filter(item => item !== listener && (item as { original?: unknown }).original !== listener)) }
  let destroyed = false, focused = false, zoom = 0, minimized = false, stubborn = false
  let openHandler: (() => { action: string }) | undefined
  const window = {
    id, isDestroyed: () => destroyed, isFocused: () => focused, destroy: vi.fn(() => { destroyed = true; emit('closed') }),
    isMinimized: () => minimized, showInactive: vi.fn(() => { if (!stubborn) minimized = false }), restore: vi.fn(() => { minimized = false }), moveTop: vi.fn(),
    setMenuBarVisibility: vi.fn(), setAutoHideMenuBar: vi.fn(), on,
    once: (event: string, listener: () => void) => { const wrapped = () => { off(event, wrapped); listener() }; (wrapped as { original?: () => void }).original = listener; on(event, wrapped) },
    removeListener: (event: string, listener: () => void) => off(event, listener),
    webContents: { setWindowOpenHandler: (handler: () => { action: 'deny' }) => { openHandler = handler }, on: onContents, setZoomLevel: (level: number) => { zoom = level }, getZoomLevel: () => zoom }
  }
  return { window: window as unknown as PopoutWindow, emit, emitContents, listening: (event: string) => listeners.get(event)?.length ?? 0, focus: (value: boolean) => { focused = value }, minimize: () => { minimized = true }, stubborn: () => { stubborn = true }, zoom: () => zoom, setZoom: (level: number) => { zoom = level }, openHandler: () => openHandler?.() }
}
function registry(options: { workAreas?: { x: number; y: number; width: number; height: number }[]; zoom?: number; platform?: NodeJS.Platform } = {}) {
  const changed = vi.fn(), setZoomLevel = vi.fn()
  const popouts = new PopoutWindows<PopoutWindow>({ platform: options.platform ?? 'win32', workAreas: () => options.workAreas ?? [primary, left], zoomLevel: () => options.zoom ?? 0, setZoomLevel, changed })
  return { popouts, changed, setZoomLevel }
}
const base = { backgroundColor: '#1e1e1e', show: false }

describe('popout window requests', () => {
  it('are only the page\'s about:blank children with Varia\'s name and exact bounds', () => {
    expect(popoutRequest(request())).toEqual({ x: 100, y: 80, width: 640, height: 420 })
    expect(popoutRequest(request({ features: 'left=-1500,top=200,width=640,height=420' }))).toEqual({ x: -1500, y: 200, width: 640, height: 420 })
    for (const refused of [
      request({ url: 'https://example.com/' }), request({ url: 'file:///C:/varia/out/renderer/index.html' }), request({ url: 'about:blank#x' }), request({ url: 'javascript:alert(1)' }),
      request({ frameName: '' }), request({ frameName: 'varia-popout-1' }), request({ frameName: name + 'x' }), request({ frameName: '_blank' }),
      request({ disposition: 'foreground-tab' }), request({ disposition: 'background-tab' }),
      request({ features: '' }), request({ features: 'left=100,top=80,width=640,height=420,noopener' }), request({ features: 'width=640,height=420,left=100,top=80' }),
      request({ features: 'left=100,top=80,width=100,height=420' }), request({ features: 'left=100,top=80,width=640,height=99999' })
    ]) expect(popoutRequest(refused)).toBeUndefined()
    expect(popoutWindowName.test(name)).toBe(true)
  })
  it('land on a display, with the top edge on it to grab', () => {
    expect(onDisplay({ x: 100, y: 80, width: 640, height: 420 }, [primary])).toBe(true)
    expect(onDisplay({ x: -1500, y: 200, width: 640, height: 420 }, [primary, left])).toBe(true)
    // The monitor it was on is gone.
    expect(onDisplay({ x: -1500, y: 200, width: 640, height: 420 }, [primary])).toBe(false)
    expect(onDisplay({ x: 1900, y: 80, width: 640, height: 420 }, [primary])).toBe(false)
    expect(onDisplay({ x: 100, y: -300, width: 640, height: 420 }, [primary])).toBe(false)
    expect(onDisplay({ x: 100, y: 1030, width: 640, height: 420 }, [primary])).toBe(false)
  })
})

describe('PopoutWindows', () => {
  it('allows a popout with explicit secure preferences: no preload, sandboxed, isolated, no Node', () => {
    const { popouts } = registry()
    const answer = popouts.open(request(), base)
    expect(answer.action).toBe('allow')
    const options = (answer as { overrideBrowserWindowOptions: Record<string, unknown> }).overrideBrowserWindowOptions
    expect(options).toMatchObject({ x: 100, y: 80, width: 640, height: 420, useContentSize: true, show: false, backgroundColor: '#1e1e1e' })
    expect(options.webPreferences).toEqual({ preload: undefined, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, additionalArguments: [], devTools: true })
    expect(Object.hasOwn(options.webPreferences as object, 'preload')).toBe(true)
  })
  it('scales CSS-pixel size to screen DIPs at the zoom while keeping screen-DIP position, and checks the display there', () => {
    expect(scaleBounds({ x: 100, y: 80, width: 640, height: 420 }, zoomFactor(1))).toEqual({ x: 100, y: 80, width: 768, height: 504 })
    expect(scaleBounds({ x: 2488, y: 120, width: 960, height: 700 }, zoomFactor(1))).toEqual({ x: 2488, y: 120, width: 1152, height: 840 })
    expect(scaleBounds({ x: 10, y: 10, width: 300, height: 200 }, Number.NaN)).toEqual({ x: 10, y: 10, width: 300, height: 200 })
    const zoomed = registry({ zoom: 1 }).popouts.open(request(), base) as { overrideBrowserWindowOptions: Record<string, unknown> }
    expect(zoomed.overrideBrowserWindowOptions).toMatchObject({ x: 100, y: 80, width: 768, height: 504 })
    // Position is already in screen DIPs: staying at x=1500 remains on the primary display at high zoom.
    expect(registry({ workAreas: [primary], zoom: 3 }).popouts.open(request({ features: 'left=1500,top=80,width=640,height=420' }), base).action).toBe('allow')
    // Width scales with zoom: overlapping the left edge at 100 % can shrink off the display when zoomed out.
    expect(registry({ workAreas: [primary], zoom: 0 }).popouts.open(request({ features: 'left=-500,top=80,width=640,height=420' }), base).action).toBe('allow')
    expect(registry({ workAreas: [primary], zoom: -3 }).popouts.open(request({ features: 'left=-500,top=80,width=640,height=420' }), base)).toEqual({ action: 'deny' })
  })
  it('denies everything else, windows off every display, and more than the limit', () => {
    const { popouts } = registry({ workAreas: [primary] })
    expect(popouts.open(request({ url: 'https://example.com/' }), base)).toEqual({ action: 'deny' })
    expect(popouts.open(request({ features: 'left=-1500,top=200,width=640,height=420' }), base)).toEqual({ action: 'deny' })
    for (let id = 1; id <= 16; id++) popouts.adopt(fakeWindow(id).window)
    expect(popouts.open(request(), base)).toEqual({ action: 'deny' })
  })
  it('counts windows it allowed that Electron has not created yet, until they arrive or a while has passed', () => {
    let now = 0
    const popouts = new PopoutWindows<PopoutWindow>({ platform: 'win32', workAreas: () => [primary], zoomLevel: () => 0, setZoomLevel: vi.fn(), changed: vi.fn(), now: () => now })
    for (let id = 1; id <= 16; id++) expect(popouts.open(request(), base).action).toBe('allow')
    expect(popouts.open(request(), base)).toEqual({ action: 'deny' })
    // Created: still 16.
    for (let id = 1; id <= 16; id++) popouts.adopt(fakeWindow(id).window)
    expect(popouts.open(request(), base)).toEqual({ action: 'deny' })
    popouts.closeAll()
    for (let id = 1; id <= 16; id++) popouts.open(request(), base)
    expect(popouts.open(request(), base)).toEqual({ action: 'deny' })
    // Never created: they stop counting.
    now = 10_000
    expect(popouts.open(request(), base).action).toBe('allow')
  })
  it('adopts a popout: no popups, no navigation, its own input for Paste, the main window\'s zoom, and a hidden menu bar', () => {
    const { popouts, changed } = registry({ zoom: 1.5 })
    const child = fakeWindow(7)
    popouts.adopt(child.window)
    expect(child.openHandler()).toEqual({ action: 'deny' })
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
      const navigation = { preventDefault: vi.fn() }
      child.emitContents(event, navigation)
      expect(navigation.preventDefault).toHaveBeenCalled()
    }
    expect(child.zoom()).toBe(1.5)
    expect(child.window.setMenuBarVisibility).toHaveBeenCalledWith(false)
    expect(changed).toHaveBeenLastCalledWith(1)
    // Focus and input belong to the window the user is in.
    expect(popouts.focused()).toBeUndefined()
    child.focus(true)
    const focused = popouts.focused()!
    expect(focused.window).toBe(child.window)
    expect(focused.activation.recent()).toBe(false)
    child.emitContents('input-event', {}, { type: 'mouseMove' })
    expect(focused.activation.recent()).toBe(false)
    child.emitContents('input-event', {}, { type: 'mouseDown' })
    expect(focused.activation.recent()).toBe(true)
    popouts.zoom(-1)
    expect(child.zoom()).toBe(-1)
  })
  it('re-applies main\'s live zoom on did-navigate, dom-ready, and did-finish-load, and skips destroyed windows', async () => {
    let mainZoom = 1
    const setMainZoom = vi.fn()
    const popouts = new PopoutWindows<PopoutWindow>({ platform: 'win32', workAreas: () => [primary], zoomLevel: () => mainZoom, setZoomLevel: setMainZoom, changed: vi.fn() })
    const child = fakeWindow(8)
    popouts.adopt(child.window)
    expect(child.zoom()).toBe(1)

    // Chromium drops zoom to 0 (or whatever about:blank last had) when about:blank commits or document.write closes.
    for (const event of ['did-navigate', 'dom-ready', 'did-finish-load'] as const) {
      child.setZoom(0)
      child.emitContents(event)
      expect(child.zoom(), event).toBe(1)
    }

    // Reverse case: main zoom resets to 0 before dom-ready while about:blank inherited 120 % (level 1).
    mainZoom = 0
    child.setZoom(1)
    child.emitContents('dom-ready')
    expect(child.zoom()).toBe(0)

    // Destroyed window or destroyed webContents must not invoke setZoomLevel or read zoom in zoom-changed.
    const setZoomSpy = vi.fn()
    const getZoomSpy = vi.fn(() => 2)
    let contentsDestroyed = false
    const doomed = fakeWindow(9)
    Object.assign(doomed.window.webContents, { setZoomLevel: setZoomSpy, getZoomLevel: getZoomSpy, isDestroyed: () => contentsDestroyed })
    mainZoom = 1
    popouts.adopt(doomed.window)
    expect(setZoomSpy).toHaveBeenCalledTimes(1)
    contentsDestroyed = true
    doomed.emitContents('dom-ready')
    popouts.zoom(2)
    doomed.emitContents('zoom-changed')
    await new Promise(resolve => setImmediate(resolve))
    expect(setZoomSpy).toHaveBeenCalledTimes(1)
    expect(getZoomSpy).not.toHaveBeenCalled()
    expect(setMainZoom).not.toHaveBeenCalled()
    contentsDestroyed = false
    doomed.window.destroy()
    doomed.emitContents('did-finish-load')
    expect(setZoomSpy).toHaveBeenCalledTimes(1)
  })
  it('restores requested outer (x, y) in adopt() when useContentSize shifts bounds by Windows DWM borders or OS title bars', () => {
    let now = 1000
    const popouts = new PopoutWindows<PopoutWindow>({ platform: 'win32', workAreas: () => [primary], zoomLevel: () => 1, setZoomLevel: vi.fn(), changed: vi.fn(), now: () => now })

    // Dialog window: Electron's useContentSize shifts outer x left by 8 px Windows DWM resize border.
    const dialogName = 'varia-dialog-options-' + crypto.randomUUID()
    expect(popouts.open({ url: 'about:blank', frameName: dialogName, features: 'left=120,top=80,width=826,height=580', disposition: 'new-window' }, base).action).toBe('allow')
    const dialogWin = fakeWindow(20)
    const dialogSetPosition = vi.fn()
    Object.assign(dialogWin.window, { getBounds: () => ({ x: 112, y: 80, width: 1007, height: 704 }), setPosition: dialogSetPosition })
    popouts.adopt(dialogWin.window, dialogName)
    expect(dialogSetPosition).toHaveBeenCalledExactlyOnceWith(120, 80)

    // Panel popout: framed window shifted by 8 px left border and 31 px top title bar.
    const panelName = 'varia-popout-' + crypto.randomUUID()
    expect(popouts.open(request({ frameName: panelName, features: 'left=200,top=90,width=640,height=420' }), base).action).toBe('allow')
    const panelWin = fakeWindow(21)
    const panelSetPosition = vi.fn()
    Object.assign(panelWin.window, { getBounds: () => ({ x: 192, y: 59, width: 784, height: 543 }), setPosition: panelSetPosition })
    popouts.adopt(panelWin.window, panelName)
    expect(panelSetPosition).toHaveBeenCalledExactlyOnceWith(200, 90)

    // Editor popout: shifted framed window restores requested outer position, while an aligned one skips setPosition.
    const shiftedEditorName = 'varia-editor-' + crypto.randomUUID()
    expect(popouts.open({ url: 'about:blank', frameName: shiftedEditorName, features: 'left=260,top=95,width=700,height=500', disposition: 'new-window' }, base).action).toBe('allow')
    const shiftedEditorWin = fakeWindow(22)
    const shiftedEditorSetPosition = vi.fn()
    Object.assign(shiftedEditorWin.window, { getBounds: () => ({ x: 252, y: 64, width: 856, height: 639 }), setPosition: shiftedEditorSetPosition })
    popouts.adopt(shiftedEditorWin.window, shiftedEditorName)
    expect(shiftedEditorSetPosition).toHaveBeenCalledExactlyOnceWith(260, 95)

    const editorName = 'varia-editor-' + crypto.randomUUID()
    expect(popouts.open({ url: 'about:blank', frameName: editorName, features: 'left=300,top=100,width=700,height=500', disposition: 'new-window' }, base).action).toBe('allow')
    const editorWin = fakeWindow(23)
    const editorSetPosition = vi.fn()
    Object.assign(editorWin.window, { getBounds: () => ({ x: 300, y: 100, width: 840, height: 600 }), setPosition: editorSetPosition })
    popouts.adopt(editorWin.window, editorName)
    expect(editorSetPosition).not.toHaveBeenCalled()

    // Denied open() (off-display) never records a pending position for that frameName.
    const deniedName = 'varia-editor-' + crypto.randomUUID()
    expect(popouts.open({ url: 'about:blank', frameName: deniedName, features: 'left=-1500,top=100,width=700,height=500', disposition: 'new-window' }, base)).toEqual({ action: 'deny' })
    const deniedWin = fakeWindow(24)
    const deniedSetPosition = vi.fn()
    Object.assign(deniedWin.window, { getBounds: () => ({ x: 100, y: 100, width: 840, height: 600 }), setPosition: deniedSetPosition })
    popouts.adopt(deniedWin.window, deniedName)
    expect(deniedSetPosition).not.toHaveBeenCalled()

    // Consumed on adopt: re-adopting with the same name does not replay a stale position.
    const replayWin = fakeWindow(25)
    const replaySetPosition = vi.fn()
    Object.assign(replayWin.window, { getBounds: () => ({ x: 50, y: 50, width: 800, height: 600 }), setPosition: replaySetPosition })
    popouts.adopt(replayWin.window, dialogName)
    expect(replaySetPosition).not.toHaveBeenCalled()
    replayWin.window.destroy()

    // Destroyed window skips setPosition even when a pending position was recorded.
    const destroyedName = 'varia-dialog-options-' + crypto.randomUUID()
    expect(popouts.open({ url: 'about:blank', frameName: destroyedName, features: 'left=140,top=80,width=826,height=580', disposition: 'new-window' }, base).action).toBe('allow')
    const destroyedWin = fakeWindow(26)
    const destroyedSetPosition = vi.fn()
    Object.assign(destroyedWin.window, { getBounds: () => ({ x: 132, y: 80, width: 1007, height: 704 }), setPosition: destroyedSetPosition })
    destroyedWin.window.destroy()
    popouts.adopt(destroyedWin.window, destroyedName)
    expect(destroyedSetPosition).not.toHaveBeenCalled()

    // Expired pending position is ignored.
    const expiredName = 'varia-popout-' + crypto.randomUUID()
    expect(popouts.open(request({ frameName: expiredName, features: 'left=150,top=60,width=640,height=420' }), base).action).toBe('allow')
    now += 10_000
    const expiredWin = fakeWindow(27)
    const expiredSetPosition = vi.fn()
    Object.assign(expiredWin.window, { getBounds: () => ({ x: 142, y: 60, width: 784, height: 512 }), setPosition: expiredSetPosition })
    popouts.adopt(expiredWin.window, expiredName)
    expect(expiredSetPosition).not.toHaveBeenCalled()

    // closeAll() clears any pending requested positions.
    const clearedName = 'varia-dialog-connect-' + crypto.randomUUID()
    expect(popouts.open({ url: 'about:blank', frameName: clearedName, features: 'left=160,top=70,width=640,height=480', disposition: 'new-window' }, base).action).toBe('allow')
    popouts.closeAll()
    const afterCloseWin = fakeWindow(28)
    const afterCloseSetPosition = vi.fn()
    Object.assign(afterCloseWin.window, { getBounds: () => ({ x: 152, y: 70, width: 784, height: 584 }), setPosition: afterCloseSetPosition })
    popouts.adopt(afterCloseWin.window, clearedName)
    expect(afterCloseSetPosition).not.toHaveBeenCalled()
  })
  it('gives a window back the content size asked for, which hiding the menu bar or display scaling made larger, before its place', () => {
    const { popouts } = registry()
    const create = (frameName: string, id: number, created: { width: number; height: number }, menuBar: number, features?: string) => {
      const child = fakeWindow(id), content = { x: 100, y: 111, ...created }, calls: string[] = []
      let pending = 0
      Object.assign(child.window, {
        getBounds: () => ({ x: 92, y: 80, width: content.width + 16, height: content.height + 39 }), getContentBounds: () => ({ ...content }),
        // As Electron does, the content takes the menu bar's height only at the next layout, unless the window is sized first.
        setMenuBarVisibility: () => { pending = menuBar },
        setContentSize: (width: number, height: number) => { calls.push('size'); pending = 0; Object.assign(content, { width, height }) },
        setPosition: () => { calls.push('place') }
      })
      expect(popouts.open(request({ frameName, ...features ? { features } : {} }), base).action).toBe('allow')
      popouts.adopt(child.window, frameName)
      content.height += pending
      return { content, calls }
    }
    // Object Explorer in its own window grew by its menu bar at every restart.
    const panel = create('varia-popout-' + crypto.randomUUID(), 40, { width: 640, height: 420 }, 26)
    expect(panel).toEqual({ content: { x: 100, y: 111, width: 640, height: 420 }, calls: ['size', 'place'] })
    const scaled = create('varia-editor-' + crypto.randomUUID(), 41, { width: 645, height: 424 }, 0)
    expect(scaled.content).toMatchObject({ width: 640, height: 420 })
    // A dialog window has no menu bar.
    const dialog = (id: number, width: number) => create('varia-dialog-connect-' + crypto.randomUUID(), id, { width, height: 480 }, 0, 'left=100,top=80,width=640,height=480')
    expect(dialog(42, 640).calls).toEqual(['place'])
    expect(dialog(43, 645)).toMatchObject({ content: { width: 640, height: 480 }, calls: ['size', 'place'] })
  })
  it('allows a window at its minimum in screen DIPs at any zoom, and nothing smaller', () => {
    const zoom = 1, factor = zoomFactor(zoom)
    const cases = [['varia-popout-', popoutLimits], ['varia-editor-', editorPopoutLimits], ['varia-dialog-options-', dialogWindowKinds.options]] as const
    for (const [prefix, limits] of cases) {
      const ask = (level: number, width: number, height: number) =>
        registry({ zoom: level }).popouts.open(request({ frameName: prefix + crypto.randomUUID(), features: `left=100,top=80,width=${width},height=${height}` }), base)
      const width = Math.floor(limits.minWidth / factor + 1e-6), height = Math.floor(limits.minHeight / factor + 1e-6)
      expect(ask(zoom, width, height), prefix).toMatchObject({ action: 'allow', overrideBrowserWindowOptions: { width: limits.minWidth, height: limits.minHeight } })
      expect(ask(zoom, width - 1, height), prefix).toEqual({ action: 'deny' })
      expect(ask(0, limits.minWidth - 1, limits.minHeight), prefix).toEqual({ action: 'deny' })
    }
  })
  it('tracks the popout that most recently received trusted input and forgets it once expired or closed', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1000)
      const { popouts } = registry()
      const first = fakeWindow(10), second = fakeWindow(11)
      popouts.adopt(first.window); popouts.adopt(second.window)
      expect(popouts.recent()).toBeUndefined()
      first.emitContents('input-event', {}, { type: 'mouseMove' })
      expect(popouts.recent()).toBeUndefined()
      first.emitContents('input-event', {}, { type: 'mouseDown' })
      expect(popouts.recent()?.window).toBe(first.window)
      second.emitContents('input-event', {}, { type: 'keyDown' })
      expect(popouts.recent()?.window).toBe(second.window)
      second.emit('closed')
      expect(popouts.recent()?.window).toBe(first.window)
      vi.advanceTimersByTime(1001)
      expect(popouts.recent()).toBeUndefined()
    } finally { vi.useRealTimers() }
  })
  it('restores and activates only an explicitly named, tracked editor for a query reveal', () => {
    const { popouts } = registry()
    const editorName = 'varia-editor-' + crypto.randomUUID()
    const child = fakeWindow(3), panel = fakeWindow(4), focus = vi.fn()
    const focusContents = vi.fn()
    Object.assign(child.window, { isVisible: () => false, focus })
    Object.assign(child.window.webContents, { focus: focusContents })
    popouts.adopt(child.window, editorName)
    popouts.adopt(panel.window, name)
    expect(popouts.activateEditor(name)).toBe(false)
    expect(popouts.activateEditor('varia-editor-' + crypto.randomUUID())).toBe(false)
    child.minimize()
    expect(popouts.activateEditor(editorName)).toBe(true)
    expect(child.window.restore).toHaveBeenCalledOnce()
    expect(child.window.showInactive).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledOnce()
    expect(focusContents).toHaveBeenCalledOnce()
    child.window.destroy()
    expect(popouts.activateEditor(editorName)).toBe(false)
    expect(focus).toHaveBeenCalledOnce()
  })
  it('raises a popout by the name the page opened it with, restoring it if minimized, without activating it', () => {
    const { popouts } = registry()
    const child = fakeWindow(3), other = fakeWindow(4), unnamed = fakeWindow(5)
    const otherName = 'varia-popout-' + crypto.randomUUID()
    popouts.adopt(child.window, name); popouts.adopt(other.window, otherName); popouts.adopt(unnamed.window, '_blank')
    expect(popouts.raise(name)).toBe(true)
    expect(child.window.moveTop).toHaveBeenCalledOnce()
    expect(child.window.showInactive).not.toHaveBeenCalled()
    expect(other.window.moveTop).not.toHaveBeenCalled()
    child.minimize()
    expect(popouts.raise(name)).toBe(true)
    expect(child.window.showInactive).toHaveBeenCalledOnce()
    expect(child.window.moveTop).toHaveBeenCalledTimes(2)
    expect(child.window.restore).not.toHaveBeenCalled()
    // Where showInactive leaves it minimized (macOS), it is restored, focus goes back to the window the user was in, and then
    // it goes on top.
    child.stubborn(); child.minimize()
    const order: string[] = []
    vi.mocked(child.window.moveTop).mockImplementation(() => { order.push('top') })
    vi.mocked(child.window.restore).mockImplementation(() => { order.push('restore') })
    vi.useFakeTimers()
    try {
      expect(popouts.raise(name, () => order.push('refocus'))).toBe(true)
      expect(order).toEqual(['restore', 'refocus', 'top'])
      // The restore activates it later (macOS animates it up): focus goes back then, once, and it stays on top.
      child.emit('focus')
      expect(order).toEqual(['restore', 'refocus', 'top', 'refocus', 'top'])
      child.emit('focus')
      expect(order).toHaveLength(5)
      // A popout that never takes focus stops listening after restoreFocusMs, so a later click into it keeps its focus
      // (only adopt()'s own focus-sequence tracker remains attached).
      child.minimize()
      const baseline = child.listening('focus')
      popouts.raise(name, () => order.push('refocus'))
      expect(child.listening('focus')).toBe(baseline + 1)
      vi.advanceTimersByTime(restoreFocusMs)
      expect(child.listening('focus')).toBe(baseline)
    } finally { vi.useRealTimers() }
    // A name it does not hold (one that is not a popout's is never stored), or a window that is gone, raises nothing.
    expect(popouts.raise('_blank')).toBe(false)
    expect(popouts.raise('varia-popout-' + crypto.randomUUID())).toBe(false)
    child.window.destroy()
    expect(popouts.raise(name)).toBe(false)
  })
  it('keeps the size a window was asked for when hiding its menu bar gives the page the bar\'s height', () => {
    /** The page's size after the next layout, as a BrowserWindow has it: until then it reads as before the bar went. */
    const adopt = (platform: NodeJS.Platform, frameName: string) => {
      const child = fakeWindow(1), size = { width: 760, height: 560 }
      let freed = 0
      Object.assign(child.window, {
        getContentBounds: () => ({ x: 100, y: 80, ...size }),
        setMenuBarVisibility: vi.fn(() => { freed = 26 }),
        setContentSize: vi.fn((width: number, height: number) => { freed = 0; Object.assign(size, { width, height }) })
      })
      const { popouts } = registry({ platform })
      popouts.open(request({ frameName, features: 'left=100,top=80,width=760,height=560' }), base)
      popouts.adopt(child.window, frameName)
      return [size.width, size.height + freed, vi.mocked(child.window.setContentSize!).mock.calls.length]
    }
    for (const platform of ['win32', 'linux'] as const) for (const frameName of ['varia-editor-' + crypto.randomUUID(), name]) expect(adopt(platform, frameName), platform).toEqual([760, 560, 1])
    // A dialog window is frameless, without a bar, and macOS keeps its own at the top of the screen.
    expect(adopt('win32', 'varia-dialog-options-' + crypto.randomUUID())[2]).toBe(0)
    expect(adopt('darwin', name)).toEqual([760, 560, 0])
  })
  it('gives a window the size it was asked for where the display scale has rounded it up', () => {
    // As at 125 %: the window has grown before it is adopted, and each content size set comes out two pixels higher.
    const child = fakeWindow(1), other = fakeWindow(2), editor = 'varia-editor-' + crypto.randomUUID()
    const size = { width: 746, height: 533 }
    Object.assign(child.window, { getContentBounds: () => ({ x: 100, y: 80, ...size }), setContentSize: vi.fn((width: number, height: number) => { Object.assign(size, { width, height: height + 2 }) }) })
    Object.assign(other.window, { getContentBounds: () => ({ x: 0, y: 0, width: 900, height: 900 }), setContentSize: vi.fn() })
    const { popouts } = registry(), second = 'varia-editor-' + crypto.randomUUID()
    const rounded = fakeWindow(3), options = 'varia-dialog-options-' + crypto.randomUUID(), dialogSize = { width: 966, height: 706 }
    Object.assign(rounded.window, { getContentBounds: () => ({ x: 100, y: 80, ...dialogSize }), setContentSize: (width: number, height: number) => { Object.assign(dialogSize, { width: width + 1, height: height + 2 }) } })
    popouts.open(request({ frameName: options, features: 'left=100,top=80,width=960,height=700' }), base)
    popouts.adopt(rounded.window, options)
    expect(dialogSize).toEqual({ width: 960, height: 700 })
    popouts.open(request({ frameName: editor, features: 'left=100,top=80,width=740,height=526' }), base)
    popouts.open(request({ frameName: second, features: 'left=100,top=80,width=600,height=400' }), base)
    // Each by its own name, in whichever order they arrive. One whose size reads as before, late, is not set by that.
    popouts.adopt(other.window, second)
    popouts.adopt(child.window, editor)
    expect(vi.mocked(other.window.setContentSize!).mock.calls).toEqual([[600, 400]])
    expect(size).toEqual({ width: 740, height: 526 })
  })
  it('gives every window the zoom Chromium set on one (Ctrl+wheel, a pinch)', async () => {
    const { popouts, setZoomLevel } = registry()
    const first = fakeWindow(1), second = fakeWindow(2)
    popouts.adopt(first.window); popouts.adopt(second.window)
    first.setZoom(2)
    first.emitContents('zoom-changed')
    await new Promise(resolve => setImmediate(resolve))
    expect(setZoomLevel).toHaveBeenCalledWith(2)
    expect(second.zoom()).toBe(2)
  })
  it('closes every popout with the page that opened them, and reports when none is left', () => {
    const { popouts, changed } = registry({ platform: 'darwin' })
    const first = fakeWindow(1), second = fakeWindow(2)
    popouts.adopt(first.window); popouts.adopt(second.window)
    expect(first.window.setMenuBarVisibility).not.toHaveBeenCalled()
    first.emit('closed')
    expect([popouts.size, changed.mock.lastCall]).toEqual([1, [1]])
    popouts.closeAll()
    expect(second.window.destroy).toHaveBeenCalled()
    expect([popouts.size, changed.mock.lastCall]).toEqual([0, [0]])
  })
})

describe('main process wiring', () => {
  const source = readFileSync('src/main/index.ts', 'utf8')
  it('lets the page open only popouts, never navigates, and ends popouts with the page', () => {
    expect(source).toContain('contents.setWindowOpenHandler(details => popouts.open(details,')
    expect(source).toContain("contents.on('did-create-window', (child, details) => popouts.adopt(child, details.frameName))")
    // The page raises only its own popouts (panel or query editor), by a name that must be a popout's, through the trusted handler.
    expect(source).toContain("const name = z.string().refine(anyPopoutWindowName, 'Invalid popout window name.').parse(value)")
    expect(source).toContain('z.object({ activateEditor: z.string().regex(editorPopoutWindowName) }).strict().parse(value)')
    expect(source).toContain("popouts.raise(name, () => { if (previous && !previous.isDestroyed() && !previous.isFocused()) previous.focus() })")
    expect(source).not.toMatch(/setWindowOpenHandler\([^)]*action: 'allow'/)
    expect(source).toMatch(/function resetRendererState[\s\S]*?popouts\.closeAll\(\)/)
    expect(source).toMatch(/contents\.on\('zoom-changed', \(\) => setImmediate\(\(\) => \{\s*if \(!contents\.isDestroyed\(\)\) \{\s*popouts\.zoom\(contents\.getZoomLevel\(\)\)\s*applyWindowChrome\(\)\s*\}\s*\}\)\)/)

    // Popouts turn background throttling off, so the page hears from main when its window is minimized or hidden.
    expect(source).toContain("contents.send('varia:window-hidden', window.isMinimized() || !window.isVisible())")
    expect(source).toContain("window.on('minimize', sendHidden); window.on('restore', sendHidden); window.on('hide', sendHidden); window.on('show', sendHidden)")
  })
  it('keeps trusting only the main window\'s main frame: popouts have no preload and send no IPC', () => {
    expect(source).toContain('if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) return false')
  })
})

describe('dialog windows', () => {
  const source = readFileSync('src/main/index.ts', 'utf8')
  const dialogName = (kind = 'options') => `varia-dialog-${kind}-${crypto.randomUUID()}`
  const dialog = (overrides: Partial<OpenDetails> = {}): OpenDetails => request({ frameName: dialogName(), features: 'left=200,top=100,width=940,height=680', ...overrides })
  const allowed = (answer: ReturnType<PopoutWindows<PopoutWindow>['open']>) => {
    expect(answer.action).toBe('allow')
    return (answer as { overrideBrowserWindowOptions: Record<string, unknown> }).overrideBrowserWindowOptions
  }
  it('are only about:blank children named for a dialog kind, with exact bounds at least the kind\'s minimum', () => {
    expect(dialogRequest(dialog())).toEqual({ kind: 'options', bounds: { x: 200, y: 100, width: 940, height: 680 } })
    expect(dialogRequest(dialog({ frameName: dialogName('connect'), features: 'left=100,top=80,width=900,height=730' }))).toEqual({ kind: 'connect', bounds: { x: 100, y: 80, width: 900, height: 730 } })
    expect(dialogRequest(dialog({ frameName: dialogName('about'), features: 'left=0,top=0,width=520,height=460' }))?.kind).toBe('about')
    for (const refused of [
      dialog({ frameName: dialogName('unknown') }), dialog({ frameName: 'varia-dialog-options-1' }), dialog({ frameName: name }), dialog({ url: 'https://example.com/' }),
      dialog({ disposition: 'foreground-tab' }), dialog({ features: 'left=200,top=100,width=300,height=680' }), dialog({ features: 'left=200,top=100,width=940,height=99999' }),
      dialog({ features: 'width=940,height=680,left=200,top=100' })
    ]) expect(dialogRequest(refused)).toBeUndefined()
    expect(dialogWindowKind(dialogName('about'))).toBe('about')
    expect(dialogWindowName.test(name)).toBe(false)
    // A popout request is never a dialog, and a dialog never a popout.
    expect(popoutRequest(dialog())).toBeUndefined()
  })
  it('open frameless (the traffic lights on macOS), with no minimize or maximize, and the popouts\' secure preferences', () => {
    const windows = allowed(registry().popouts.open(dialog(), base))
    expect(windows).toMatchObject({ x: 200, y: 100, width: 940, height: 680, useContentSize: true, minWidth: dialogWindowKinds.options.minWidth, minHeight: dialogWindowKinds.options.minHeight,
      title: 'Options', resizable: true, minimizable: false, maximizable: false, fullscreenable: false, frame: false })
    // No window-controls overlay: the page draws the close button in the theme's colours.
    expect(windows.titleBarOverlay).toBeUndefined()
    expect(windows.titleBarStyle).toBeUndefined()
    expect(windows.webPreferences).toEqual({ preload: undefined, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, additionalArguments: [], devTools: true })
    const mac = allowed(registry({ platform: 'darwin' }).popouts.open(dialog({ frameName: dialogName('about'), features: 'left=0,top=0,width=520,height=460' }), base))
    expect(mac).toMatchObject({ title: 'About Varia SQL Manager', resizable: false, titleBarStyle: 'hidden', trafficLightPosition: windowControls().trafficLights })
    expect(mac.titleBarOverlay).toBeUndefined()
    expect(mac.frame).toBeUndefined()
    // Off every display: denied, as a popout is.
    expect(registry({ workAreas: [primary] }).popouts.open(dialog({ features: 'left=-1500,top=200,width=940,height=680' }), base)).toEqual({ action: 'deny' })
  })
  it('fits dialog positions after zoom and applies the fitted position again on adoption', () => {
    const { popouts } = registry({ zoom: 1 })
    const details = dialog({ features: 'left=960,top=340,width=960,height=700' })
    expect(allowed(popouts.open(details, base))).toMatchObject({ x: 768, y: 200, width: 1152, height: 840 })
    const child = fakeWindow(41), setPosition = vi.fn()
    Object.assign(child.window, { getBounds: () => ({ x: 960, y: 340, width: 1152, height: 840 }), setPosition })
    popouts.adopt(child.window, details.frameName)
    expect(setPosition).toHaveBeenCalledExactlyOnceWith(768, 200)
  })
  it('fits a straddling dialog on the display containing most of it, leaving editors and panels where requested', () => {
    const features = 'left=-700,top=400,width=960,height=700'
    const { popouts } = registry()
    expect(allowed(popouts.open(dialog({ features }), base))).toMatchObject({ x: -960, y: 280, width: 960, height: 700 })
    for (const frameName of [name, 'varia-editor-' + crypto.randomUUID()]) {
      expect(allowed(popouts.open(request({ frameName, features }), base))).toMatchObject({ x: -700, y: 400, width: 960, height: 700 })
    }
  })
  it('caps native dialog size and minimums on a tiny work area without admitting unsafe requests', () => {
    const tiny = { x: -640, y: 24, width: 640, height: 480 }
    const { popouts } = registry({ workAreas: [tiny] })
    for (const features of [
      'left=4000,top=24,width=960,height=700', // off the display
      'left=-60,top=24,width=960,height=700', // too little title bar to grab
      'left=-640,top=24,width=640,height=480' // below the minimum request size
    ]) expect(popouts.open(dialog({ features }), base)).toEqual({ action: 'deny' })
    const opened = allowed(popouts.open(dialog({ features: 'left=-540,top=60,width=960,height=700' }), base))
    expect(opened).toMatchObject({ ...tiny, minWidth: 640, minHeight: 480 })
  })
  it('hand activation back before an active one goes, so the OS cannot pick another app', () => {
    const setup = (platform: NodeJS.Platform = 'win32') => {
      const main = fakeWindow(1), mainFocus = vi.fn()
      let mainSeq = 0
      Object.assign(main.window, { focus: mainFocus })
      const popouts = new PopoutWindows<PopoutWindow>({ platform, workAreas: () => [primary], zoomLevel: () => 0, setZoomLevel: vi.fn(), changed: vi.fn(), parent: () => main.window, parentFocusSeq: () => mainSeq })
      return { main, mainFocus, popouts, mainFocused: (seq: number) => { mainSeq = seq } }
    }
    const { main, mainFocus, popouts, mainFocused } = setup()
    const child = fakeWindow(2), panel = fakeWindow(3), panelFocus = vi.fn()
    Object.assign(panel.window, { focus: panelFocus })
    popouts.adopt(panel.window, name)
    popouts.adopt(child.window, dialogName())
    mainFocused(nextActivationSequence())
    // A panel popout closing leaves activation alone; so does a dialog closing while it is not the active window.
    panel.focus(true); panel.emitContents('destroyed'); panel.focus(false)
    child.emitContents('destroyed')
    expect(mainFocus).not.toHaveBeenCalled()
    // The page closes the dialog (Connect succeeded) or the OS does (Alt+F4) while it is active: its contents go first, and
    // the main window is activated then.
    child.focus(true)
    child.emitContents('destroyed')
    expect(mainFocus).toHaveBeenCalledTimes(1)
    expect(panelFocus).not.toHaveBeenCalled()
    // Already active: nothing to do.
    main.focus(true)
    child.emitContents('destroyed')
    expect(mainFocus).toHaveBeenCalledTimes(1)
    // Opened from a popout the user was in after the main window: that popout takes activation, not the main window.
    main.focus(false)
    panel.emit('focus')
    child.emitContents('destroyed')
    expect(panelFocus).toHaveBeenCalledTimes(1)
    expect(mainFocus).toHaveBeenCalledTimes(1)
    // ...unless it is minimized or gone.
    panel.minimize()
    child.emitContents('destroyed')
    expect(mainFocus).toHaveBeenCalledTimes(2)
    expect(panelFocus).toHaveBeenCalledTimes(1)
    // A hidden popout is passed over; a newer-focused dialog takes activation like a popout.
    const other = fakeWindow(5), otherFocus = vi.fn()
    Object.assign(other.window, { focus: otherFocus, isVisible: () => false })
    popouts.adopt(other.window, dialogName())
    other.emit('focus')
    child.emitContents('destroyed')
    expect(otherFocus).not.toHaveBeenCalled()
    expect(mainFocus).toHaveBeenCalledTimes(3)
    Object.assign(other.window, { isVisible: () => true })
    child.emitContents('destroyed')
    expect(otherFocus).toHaveBeenCalledTimes(1)
    // Torn down with the page (closeAll destroys the window before its contents go): nothing is activated.
    other.window.destroy(); main.focus(false)
    popouts.closeAll()
    child.emitContents('destroyed')
    expect(mainFocus).toHaveBeenCalledTimes(3)
    // No main window and no other window to go back to: nothing to activate.
    const orphan = new PopoutWindows<PopoutWindow>({ platform: 'win32', workAreas: () => [primary], zoomLevel: () => 0, setZoomLevel: vi.fn(), changed: vi.fn() })
    const lone = fakeWindow(6)
    orphan.adopt(lone.window, dialogName())
    lone.focus(true)
    expect(() => lone.emitContents('destroyed')).not.toThrow()
    // macOS gives activation back to the owner itself.
    const mac = setup('darwin'), macChild = fakeWindow(4)
    mac.popouts.adopt(macChild.window, dialogName())
    macChild.focus(true); macChild.emitContents('destroyed')
    expect(mac.mainFocus).not.toHaveBeenCalled()
  })
  it('are kept above the main window and leave the popout limit alone', () => {
    const parent = fakeWindow(1).window, setParentWindow = vi.fn()
    const popouts = new PopoutWindows<PopoutWindow>({ platform: 'win32', workAreas: () => [primary], zoomLevel: () => 0, setZoomLevel: vi.fn(), changed: vi.fn(), parent: () => parent })
    const child = fakeWindow(2), panel = fakeWindow(3)
    Object.assign(child.window, { setParentWindow }); Object.assign(panel.window, { setParentWindow: vi.fn() })
    popouts.adopt(child.window, dialogName())
    popouts.adopt(panel.window, name)
    expect(setParentWindow).toHaveBeenCalledWith(parent)
    expect(panel.window.setParentWindow).not.toHaveBeenCalled()
    // Dialog windows deny popups and navigation like every child.
    expect(child.openHandler()).toEqual({ action: 'deny' })
    for (let id = 10; id < 25; id++) popouts.adopt(fakeWindow(id).window)
    // 16 popouts with the dialog open: the dialog does not take a popout's place.
    expect(popouts.open(request(), base)).toEqual({ action: 'deny' })
    expect(popouts.size).toBe(17)
    popouts.closeAll()
    expect(child.window.destroy).toHaveBeenCalled()
  })
  it('hold theme source changes until a closed child window has been torn down, then apply the newest', () => {
    vi.useFakeTimers()
    try {
      let now = 1000
      const popouts = new PopoutWindows<PopoutWindow>({ platform: 'win32', workAreas: () => [primary], zoomLevel: () => 0, setZoomLevel: vi.fn(), changed: vi.fn(), now: () => now })
      const native = { themeSource: 'dark' as 'dark' | 'light' | 'system', shouldUseDarkColors: true }
      const theme = settledNativeTheme(native, popouts)
      // No window has closed: the change lands at once.
      theme.themeSource = 'light'
      expect(native.themeSource).toBe('light')
      const child = fakeWindow(60)
      popouts.adopt(child.window, dialogName())
      child.emit('closed')
      theme.themeSource = 'dark'
      theme.themeSource = 'system'
      // Reads see the newest mode; Electron's waits until the window is gone.
      expect(theme.themeSource).toBe('system')
      expect(native.themeSource).toBe('light')
      expect(theme.shouldUseDarkColors).toBe(true)
      now += 499
      vi.advanceTimersByTime(499)
      expect(native.themeSource).toBe('light')
      now += 1
      vi.advanceTimersByTime(1)
      expect(native.themeSource).toBe('system')
      expect(theme.themeSource).toBe('system')
    } finally { vi.useRealTimers() }
  })
  it('are bounded: one may open while the last of its kind is still closing, but no more than the limit', () => {
    const popouts = registry().popouts
    const kinds = Object.keys(dialogWindowKinds) as (keyof typeof dialogWindowKinds)[]
    for (let id = 0; id < dialogLimits.maxWindows; id++) {
      const kind = kinds[id % kinds.length]
      allowed(popouts.open(dialog({ frameName: dialogName(kind) }), base))
      popouts.adopt(fakeWindow(40 + id).window, dialogName(kind))
    }
    expect(dialogLimits.maxWindows).toBe(kinds.length * 2)
    expect(popouts.open(dialog(), base)).toEqual({ action: 'deny' })
  })
  it('count dialog windows still being created against the limit, and apart from the popouts\'', () => {
    const popouts = registry().popouts
    const kinds = Object.keys(dialogWindowKinds) as (keyof typeof dialogWindowKinds)[]
    // A page that asks again and again before any window arrives gets no more than the limit.
    for (let id = 0; id < dialogLimits.maxWindows; id++) allowed(popouts.open(dialog({ frameName: dialogName(kinds[id % kinds.length]) }), base))
    expect(popouts.open(dialog(), base)).toEqual({ action: 'deny' })
    // Popouts still have every slot of their own.
    allowed(popouts.open(request(), base))
  })
  it('allow two of a kind at once, one opening while the last closes', () => {
    const popouts = registry().popouts
    allowed(popouts.open(dialog(), base))
    allowed(popouts.open(dialog(), base))
    expect(popouts.open(dialog(), base)).toEqual({ action: 'deny' })
    // About has its own two.
    allowed(popouts.open(dialog({ frameName: dialogName('about'), features: 'left=0,top=0,width=520,height=460' }), base))
    // Adopting an Options window takes an Options request off the pending list, not About's.
    popouts.adopt(fakeWindow(70).window, dialogName())
    expect(popouts.open(dialog(), base)).toEqual({ action: 'deny' })
    allowed(popouts.open(dialog({ frameName: dialogName('about'), features: 'left=0,top=0,width=520,height=460' }), base))
  })
  it('are wired in main: the page\'s window-open handler and the main window as parent', () => {
    expect(source).toContain("contents.setWindowOpenHandler(details => popouts.open(details, { ...appearance.windowChrome(), show: !testSeams }))")
    expect(source).toContain('parent: () => mainWindow ?? undefined')
    expect(source).not.toContain('popouts.chrome(')
    expect(source).toContain('nativeTheme: settledNativeTheme(nativeTheme, popouts)')
    expect(source).toContain("handle('varia:dialog-toggle-maximize'")
    expect(source).toContain("dialogWindowName.test(text)")
  })
  it('support SSIS Studio dialog kinds with per-kind maximizable flags, bounds checks, and unchanged security preferences', () => {
    const maximizableKinds = ['ssisEditor', 'ssisExpression', 'ssisConnection', 'ssisDeploy', 'ssisImport', 'ssisRemoteHosts', 'ssisRemoteExtEditor', 'ssisRemoteWinForms', 'ssisPlugins'] as const
    const nonMaximizableKinds = ['options', 'about', 'connect', 'ssisNewProject', 'ssisVault', 'ssisUnlock'] as const

    for (const kind of maximizableKinds) {
      const limits = dialogWindowKinds[kind]
      const frameName = dialogName(kind)
      expect(dialogWindowName.test(frameName), kind).toBe(true)
      expect(dialogWindowKind(frameName), kind).toBe(kind)
      // Sub-minimum bounds are refused.
      expect(dialogRequest(dialog({ frameName, features: `left=100,top=80,width=${limits.minWidth - 1},height=${limits.minHeight}` }))).toBeUndefined()
      const opts = allowed(registry().popouts.open(dialog({ frameName, features: `left=100,top=80,width=${limits.width},height=${limits.height}` }), base))
      expect(opts).toMatchObject({
        title: limits.title,
        resizable: true,
        minimizable: false,
        maximizable: true,
        fullscreenable: false,
        frame: false
      })
      expect(opts.webPreferences).toEqual({ preload: undefined, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, additionalArguments: [], devTools: true })
    }

    for (const kind of nonMaximizableKinds) {
      const limits = dialogWindowKinds[kind]
      const frameName = dialogName(kind)
      const opts = allowed(registry().popouts.open(dialog({ frameName, features: `left=100,top=80,width=${limits.width},height=${limits.height}` }), base))
      expect(opts).toMatchObject({
        title: limits.title,
        resizable: limits.resizable,
        minimizable: false,
        maximizable: false,
        fullscreenable: false
      })
    }

    // toggleDialogMaximize toggles maximize/unmaximize only on maximizable dialog windows.
    const { popouts } = registry()
    const ssisDlg = fakeWindow(90)
    let isMax = false
    const maximize = vi.fn(() => { isMax = true })
    const unmaximize = vi.fn(() => { isMax = false })
    Object.assign(ssisDlg.window, { isMaximized: () => isMax, maximize, unmaximize })
    const ssisName = dialogName('ssisEditor')
    popouts.adopt(ssisDlg.window, ssisName)

    expect(popouts.toggleDialogMaximize(ssisName)).toEqual({ maximized: true })
    expect(maximize).toHaveBeenCalledTimes(1)
    expect(popouts.toggleDialogMaximize(ssisName)).toEqual({ maximized: false })
    expect(unmaximize).toHaveBeenCalledTimes(1)

    // Reads real post-call isMaximized() when the WM refuses maximize.
    const stubbornDlg = fakeWindow(93), stubbornName = dialogName('ssisExpression')
    const stubbornMaximize = vi.fn()
    Object.assign(stubbornDlg.window, { isMaximized: () => false, maximize: stubbornMaximize, unmaximize: vi.fn() })
    popouts.adopt(stubbornDlg.window, stubbornName)
    expect(popouts.toggleDialogMaximize(stubbornName)).toEqual({ maximized: false })
    expect(stubbornMaximize).toHaveBeenCalledTimes(1)

    // Non-maximizable dialogs and panel popouts are refused.
    const optionsDlg = fakeWindow(91), optionsName = dialogName('options')
    popouts.adopt(optionsDlg.window, optionsName)
    expect(popouts.toggleDialogMaximize(optionsName)).toBeUndefined()
    const panel = fakeWindow(92)
    popouts.adopt(panel.window, name)
    expect(popouts.toggleDialogMaximize(name)).toBeUndefined()

    // Destroyed dialog returns undefined.
    ssisDlg.window.destroy()
    expect(popouts.toggleDialogMaximize(ssisName)).toBeUndefined()
  })
})

describe('editor popout windows', () => {
  const editorName = () => `varia-editor-${crypto.randomUUID()}`
  const editorReq = (overrides: Partial<OpenDetails> = {}): OpenDetails => request({ frameName: editorName(), features: 'left=120,top=90,width=900,height=640', ...overrides })
  const allowed = (answer: ReturnType<PopoutWindows<PopoutWindow>['open']>) => {
    expect(answer.action).toBe('allow')
    return (answer as { overrideBrowserWindowOptions: Record<string, unknown> }).overrideBrowserWindowOptions
  }

  it('validate varia-editor-<uuid> names and bounds separately from panel popouts and dialogs', () => {
    const id = editorName()
    expect(editorPopoutRequest(editorReq({ frameName: id }))).toEqual({ x: 120, y: 90, width: 900, height: 640 })
    expect(editorPopoutWindowName.test(id)).toBe(true)
    expect(anyPopoutWindowName(id)).toBe(true)
    expect(anyPopoutWindowName(name)).toBe(true)
    expect(anyPopoutWindowName(`varia-dialog-options-${crypto.randomUUID()}`)).toBe(false)
    expect(anyPopoutWindowName('other')).toBe(false)
    expect(popoutRequest(editorReq({ frameName: id }))).toBeUndefined()
    expect(dialogRequest(editorReq({ frameName: id }))).toBeUndefined()
    for (const refused of [
      editorReq({ url: 'https://example.com/' }),
      editorReq({ disposition: 'foreground-tab' }),
      editorReq({ frameName: 'varia-editor-1' }),
      editorReq({ features: `left=120,top=90,width=${editorPopoutLimits.minWidth - 1},height=640` }),
      editorReq({ features: `left=120,top=90,width=900,height=${editorPopoutLimits.minHeight - 1}` }),
      editorReq({ features: 'left=120,top=90,width=900,height=99999' }),
      editorReq({ features: 'width=900,height=640,left=120,top=90' })
    ]) expect(editorPopoutRequest(refused)).toBeUndefined()
  })

  it('open with secure preferences, no parent window, and can be raised by varia-editor-<uuid>', () => {
    const parent = fakeWindow(1).window
    const popouts = new PopoutWindows<PopoutWindow>({ platform: 'win32', workAreas: () => [primary], zoomLevel: () => 0, setZoomLevel: vi.fn(), changed: vi.fn(), parent: () => parent })
    const id = editorName()
    const options = allowed(popouts.open(editorReq({ frameName: id }), base))
    expect(options).toMatchObject({ x: 120, y: 90, width: 900, height: 640, useContentSize: true, minWidth: editorPopoutLimits.minWidth, minHeight: editorPopoutLimits.minHeight, title: 'Varia SQL Manager', autoHideMenuBar: false, show: false })
    expect(options.webPreferences).toEqual({ preload: undefined, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, additionalArguments: [], devTools: true })
    expect(popouts.open(editorReq({ features: 'left=-1500,top=90,width=900,height=640' }), base)).toEqual({ action: 'deny' })

    const child = fakeWindow(2)
    Object.assign(child.window, { setParentWindow: vi.fn() })
    popouts.adopt(child.window, id)
    expect(child.window.setParentWindow).not.toHaveBeenCalled()
    expect(child.window.setMenuBarVisibility).toHaveBeenCalledWith(false)
    expect(child.openHandler()).toEqual({ action: 'deny' })
    popouts.raise(id)
    expect(child.window.moveTop).toHaveBeenCalled()
    child.minimize()
    popouts.raise(id)
    expect(child.window.showInactive).toHaveBeenCalled()
    popouts.closeAll()
    expect(child.window.destroy).toHaveBeenCalled()
  })

  it('enforce the 16-window editor cap independently of panel popouts, including pending opens', () => {
    let now = 1000
    const popouts = new PopoutWindows<PopoutWindow>({ platform: 'win32', workAreas: () => [primary], zoomLevel: () => 0, setZoomLevel: vi.fn(), changed: vi.fn(), now: () => now })
    for (let i = 0; i < editorPopoutLimits.maxWindows; i++) allowed(popouts.open(editorReq(), base))
    expect(popouts.open(editorReq(), base)).toEqual({ action: 'deny' })
    // Panel popouts keep their own independent 16-window pool.
    allowed(popouts.open(request(), base))
    // Adopting one editor popout consumes one pending entry without freeing a slot until it closes.
    const adopted = fakeWindow(50)
    popouts.adopt(adopted.window, editorName())
    expect(popouts.open(editorReq(), base)).toEqual({ action: 'deny' })
    adopted.emit('closed')
    allowed(popouts.open(editorReq(), base))
    // Stale pending entries expire after 10 s.
    now += 10_001
    allowed(popouts.open(editorReq(), base))
  })

  it('enforce post-scale maxSize and minWidth/minHeight bounds under zoom and notify changed(0) on closeAll', () => {
    const { popouts: zoomedIn } = registry({ zoom: 3 })
    // 12000 * 1.2^3 = 20736 > maxSize (16000) -> denied.
    expect(zoomedIn.open(editorReq({ features: 'left=100,top=80,width=12000,height=640' }), base)).toEqual({ action: 'deny' })
    const { popouts: zoomedOut } = registry({ zoom: -3 })
    // 420 * 1.2^-3 = 243 -> clamped up to editorPopoutLimits.minWidth / minHeight.
    const floored = allowed(zoomedOut.open(editorReq({ features: 'left=100,top=80,width=420,height=280' }), base))
    expect(floored.width).toBe(editorPopoutLimits.minWidth)
    expect(floored.height).toBe(editorPopoutLimits.minHeight)
    const { popouts, changed } = registry()
    const child = fakeWindow(91)
    popouts.adopt(child.window, editorName())
    changed.mockClear()
    popouts.closeAll()
    expect(changed).toHaveBeenCalledWith(0)
  })

  it('reports visible non-minimized windowRects in top-to-bottom MRU z-order with zoom factors', () => {
    const { popouts } = registry({ zoom: 1 })
    const attachBounds = (win: PopoutWindow, content: { x: number; y: number; width: number; height: number }, outer = content, visible = true) => {
      Object.assign(win, { getContentBounds: () => content, getBounds: () => outer, isVisible: () => visible })
    }
    const main = fakeWindow(1)
    attachBounds(main.window, { x: 0, y: 0, width: 1200, height: 800 })
    const first = fakeWindow(2), second = fakeWindow(3), hidden = fakeWindow(4), minimized = fakeWindow(5)
    const firstName = editorName(), secondName = editorName(), hiddenName = editorName(), minName = editorName()
    attachBounds(first.window, { x: 100, y: 80, width: 700, height: 500 }, { x: 100, y: 50, width: 700, height: 530 })
    attachBounds(second.window, { x: 900, y: 80, width: 700, height: 500 })
    attachBounds(hidden.window, { x: 200, y: 200, width: 600, height: 400 }, undefined, false)
    attachBounds(minimized.window, { x: 300, y: 200, width: 600, height: 400 })
    minimized.minimize()
    popouts.adopt(first.window, firstName)
    popouts.adopt(second.window, secondName)
    popouts.adopt(hidden.window, hiddenName)
    popouts.adopt(minimized.window, minName)

    // Newly adopted windows rank in MRU creation order above main (zSeq 1).
    const initial = popouts.windowRects({ window: main.window, zSeq: 1 })
    expect(initial.map(r => r.name)).toEqual([secondName, firstName, 'main'])
    expect(initial[1]).toEqual({
      name: firstName,
      contentBounds: { x: 100, y: 80, width: 700, height: 500 },
      bounds: { x: 100, y: 50, width: 700, height: 530 },
      zoomFactor: 1.2
    })

    // Focusing first moves it above second; raising second moves second back to the top.
    first.emit('focus')
    expect(popouts.windowRects({ window: main.window, zSeq: 1 }).map(r => r.name)).toEqual([firstName, secondName, 'main'])
    popouts.raise(secondName)
    expect(popouts.windowRects({ window: main.window, zSeq: 1 }).map(r => r.name)).toEqual([secondName, firstName, 'main'])

    // A dialog window (setParentWindow(main)) always ranks above main even when main has a higher zSeq,
    // and win32 DWM invisible left/right/bottom borders are clamped to contentBounds while preserving the top title bar.
    const dlg = fakeWindow(6), dlgName = `varia-dialog-options-${crypto.randomUUID()}`
    attachBounds(dlg.window, { x: 200, y: 120, width: 500, height: 400 }, { x: 193, y: 90, width: 514, height: 437 })
    popouts.adopt(dlg.window, dlgName)
    const stacked = popouts.windowRects({ window: main.window, zSeq: 999_999 })
    expect(stacked.indexOf(stacked.find(r => r.name === dlgName)!)).toBeLessThan(stacked.indexOf(stacked.find(r => r.name === 'main')!))
    expect(stacked.find(r => r.name === dlgName)?.bounds).toEqual({ x: 200, y: 90, width: 500, height: 430 })

    // A second newer dialog preserves relative MRU order above the older dialog when both are promoted above main,
    // and maximized win32 windows strip the -8 px top DWM overhang.
    const dlg2 = fakeWindow(7), dlg2Name = `varia-dialog-about-${crypto.randomUUID()}`
    attachBounds(dlg2.window, { x: 0, y: 0, width: 1920, height: 1040 }, { x: -8, y: -8, width: 1936, height: 1056 })
    Object.assign(dlg2.window, { isMaximized: () => true })
    popouts.adopt(dlg2.window, dlg2Name)
    const stacked2 = popouts.windowRects({ window: main.window, zSeq: 999_999 })
    expect(stacked2.findIndex(r => r.name === dlg2Name)).toBeLessThan(stacked2.findIndex(r => r.name === dlgName))
    expect(stacked2.find(r => r.name === dlg2Name)?.bounds).toEqual({ x: 0, y: 0, width: 1920, height: 1040 })

    // includeHidden includes show:false smoke windows, while still excluding minimized windows.
    expect(popouts.windowRects({ window: main.window, zSeq: 1 }, { includeHidden: true }).map(r => r.name)).toContain(hiddenName)
    expect(popouts.windowRects({ window: main.window, zSeq: 1 }, { includeHidden: true }).map(r => r.name)).not.toContain(minName)
    expect(readFileSync('src/main/index.ts', 'utf8')).toContain("handle('varia:window-rects'")
  })

  it('keeps the main-window raise behind the trusted sender check', () => {
    const main = readFileSync('src/main/index.ts', 'utf8')
    // handle() refuses any sender but the main window's own page (trusted()).
    expect(main).toContain("handle('varia:main-raise'")
    expect(main).not.toMatch(/ipcMain\.(handle|on)\('varia:main-raise'/)
  })

  it('holds OS close on adopted panel and query editor popouts while holdClose is true, without blocking dialogs', () => {
    let holding = true
    const popouts = new PopoutWindows<PopoutWindow>({
      platform: 'win32',
      workAreas: () => [primary],
      zoomLevel: () => 0,
      setZoomLevel: vi.fn(),
      changed: vi.fn(),
      holdClose: () => holding
    })
    const editor = fakeWindow(10), panel = fakeWindow(11), dlg = fakeWindow(12)
    const editorName = `varia-editor-${crypto.randomUUID()}`, dlgName = `varia-dialog-options-${crypto.randomUUID()}`
    popouts.adopt(editor.window, editorName)
    popouts.adopt(panel.window, name)
    popouts.adopt(dlg.window, dlgName)
    const editorEvent = { preventDefault: vi.fn() }, panelEvent = { preventDefault: vi.fn() }, dlgEvent = { preventDefault: vi.fn() }
    editor.emit('close', editorEvent)
    panel.emit('close', panelEvent)
    dlg.emit('close', dlgEvent)
    expect(editorEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(panelEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(dlgEvent.preventDefault).not.toHaveBeenCalled()
    // Programmatic closeByName and closeAll bypass holdClose (never blocking dialogs via closeByName).
    expect(popouts.closeByName(dlgName)).toBe(false)
    expect(popouts.closeByName(editorName)).toBe(true)
    expect(editor.window.destroy).toHaveBeenCalledTimes(1)
    popouts.closeAll()
    expect(panel.window.destroy).toHaveBeenCalledTimes(1)
    expect(dlg.window.destroy).toHaveBeenCalledTimes(1)
    // Once holdClose clears, normal close events proceed unobstructed.
    holding = false
    const editor2 = fakeWindow(13)
    popouts.adopt(editor2.window, `varia-editor-${crypto.randomUUID()}`)
    const allowedEvent = { preventDefault: vi.fn() }
    editor2.emit('close', allowedEvent)
    expect(allowedEvent.preventDefault).not.toHaveBeenCalled()
  })

  it('passes the configured window icon to panel popouts, editor popouts, and dialog windows', () => {
    for (const [platform, icon] of [['linux', '/opt/varia/resources/icons/256x256.png'], ['win32', 'C:\\Program Files\\Varia SQL Manager\\resources\\icons\\256x256.png']] as const) {
      const popouts = new PopoutWindows<PopoutWindow>({ platform, workAreas: () => [primary], zoomLevel: () => 0, setZoomLevel: vi.fn(), changed: vi.fn(), icon })
      expect(allowed(popouts.open(request(), base)).icon, platform).toBe(icon)
      expect(allowed(popouts.open(editorReq(), base)).icon, platform).toBe(icon)
      expect(allowed(popouts.open(request({ frameName: `varia-dialog-options-${crypto.randomUUID()}`, features: 'left=100,top=80,width=900,height=680' }), base)).icon, platform).toBe(icon)
    }
  })

  it('resolves native dialog parent to the active editor/panel popout, never a dialog window, and guards popout close while attached', () => {
    const main = fakeWindow(1), mainActivation = new UserActivation()
    let mainFocusSeq = 0
    const popouts = new PopoutWindows<PopoutWindow>({ platform: 'win32', workAreas: () => [primary], zoomLevel: () => 0, setZoomLevel: vi.fn(), changed: vi.fn(), parent: () => main.window })
    const editor = fakeWindow(2), panel = fakeWindow(3), dlg = fakeWindow(4)
    const editorId = editorName(), panelId = name, dlgId = `varia-dialog-connect-${crypto.randomUUID()}`
    popouts.adopt(editor.window, editorId)
    popouts.adopt(panel.window, panelId)
    popouts.adopt(dlg.window, dlgId)
    const mainRef = () => ({ window: main.window, activation: mainActivation, focusSeq: mainFocusSeq })

    // Focused editor popout is chosen as the native dialog parent.
    editor.focus(true)
    editor.emit('focus')
    expect(popouts.dialogParent(mainRef())).toBe(editor.window)

    // Focused panel popout is chosen as well.
    editor.focus(false)
    panel.focus(true)
    panel.emit('focus')
    expect(popouts.dialogParent(mainRef())).toBe(panel.window)

    // A transient frameless dialog window (Connect/Options/About) is NEVER chosen as parent; falls back to main.
    panel.focus(false)
    dlg.focus(true)
    dlg.emit('focus')
    expect(popouts.dialogParent(mainRef())).toBe(main.window)

    // When main is focused (and no popout has newer input), main is chosen.
    dlg.focus(false)
    main.focus(true)
    mainFocusSeq = nextActivationSequence()
    expect(popouts.dialogParent(mainRef())).toBe(main.window)

    // If an editor popout received newer trusted input (e.g. background right-click) while unfocused, it is chosen; once destroyed, falls back to main.
    main.focus(false)
    editor.emitContents('input-event', {}, { type: 'mouseDown' })
    expect(popouts.dialogParent(mainRef())).toBe(editor.window)
    editor.window.destroy()
    expect(popouts.dialogParent(mainRef())).toBe(main.window)

    // While a native dialog is attached to a popout, both OS close and programmatic closeByName are held until released.
    const release = popouts.attachDialog(panel.window)
    expect(popouts.hasAttachedDialog(panel.window)).toBe(true)
    const blocked = { preventDefault: vi.fn() }
    panel.emit('close', blocked)
    expect(blocked.preventDefault).toHaveBeenCalledTimes(1)
    expect(popouts.closeByName(panelId)).toBe(false)
    expect(panel.window.destroy).not.toHaveBeenCalled()
    release()
    expect(popouts.hasAttachedDialog(panel.window)).toBe(false)
    const allowedClose = { preventDefault: vi.fn() }
    panel.emit('close', allowedClose)
    expect(allowedClose.preventDefault).not.toHaveBeenCalled()
    expect(popouts.closeByName(panelId)).toBe(true)
    expect(panel.window.destroy).toHaveBeenCalledTimes(1)
  })

  it('closes context menus and aborts dialogs before closing popouts, defers destroying dialog-parenting popouts, and races pageDialog against parent close (H6)', () => {
    const source = readFileSync('src/main/index.ts', 'utf8')
    const resetFn = source.slice(source.indexOf('function resetRendererState'), source.indexOf('function pageDialog'))
    expect(resetFn.indexOf('contextMenus.close()')).toBeGreaterThan(-1)
    expect(resetFn.indexOf('oneDialog.reset()')).toBeGreaterThan(-1)
    expect(resetFn.indexOf('popouts.closeAll()')).toBeGreaterThan(resetFn.indexOf('contextMenus.close()'))
    expect(resetFn.indexOf('popouts.closeAll()')).toBeGreaterThan(resetFn.indexOf('oneDialog.reset()'))
    const dialogFn = source.slice(source.indexOf('function pageDialog'), source.indexOf('async function askReadOnly'))
    expect(dialogFn).toContain('popouts.dialogParent(')
    expect(dialogFn).toContain('if (parent.isMinimized()) parent.restore()')
    expect(dialogFn).toContain('popouts.attachDialog(parent)')
    expect(dialogFn).toContain("parent.once('closed', onClosed)")

    // Popout parenting an open native modal dialog is detached by closeAll() and destroyed once its dialog releases.
    const { popouts, changed } = registry()
    const plain = fakeWindow(10), busy = fakeWindow(11)
    const busyName = `varia-editor-${crypto.randomUUID()}`
    popouts.adopt(plain.window)
    popouts.adopt(busy.window, busyName)
    const release = popouts.attachDialog(busy.window)
    popouts.closeAll()
    expect(plain.window.destroy).toHaveBeenCalledTimes(1)
    expect(busy.window.destroy).not.toHaveBeenCalled()
    expect(popouts.size).toBe(0)
    expect(popouts.byName(busyName)).toBeUndefined()
    expect(changed).toHaveBeenLastCalledWith(0)
    // Once the native modal dialog settles, the detached popout is destroyed cleanly.
    release()
    expect(busy.window.destroy).toHaveBeenCalledTimes(1)
    expect(popouts.hasAttachedDialog(busy.window)).toBe(false)

    // Electron throws TypeError('Object has been destroyed') if `.id` is read on a destroyed BrowserWindow.
    // closeAll(), 'closed', and hasAttachedDialog() must never read `.id` on a destroyed window.
    const throwingWindow = (numericId: number) => {
      const fake = fakeWindow(numericId)
      const strict = Object.create(fake.window) as PopoutWindow
      Object.defineProperty(strict, 'id', {
        get: () => {
          if (fake.window.isDestroyed()) throw new TypeError('Object has been destroyed')
          return numericId
        }
      })
      return { ...fake, window: strict }
    }
    const alreadyGone = throwingWindow(20), stillLive = throwingWindow(21)
    popouts.adopt(alreadyGone.window)
    popouts.adopt(stillLive.window)
    alreadyGone.window.destroy()
    expect(popouts.hasAttachedDialog(alreadyGone.window)).toBe(false)
    expect(() => alreadyGone.emit('closed')).not.toThrow()
    // Re-adopt a window that becomes destroyed without emitting 'closed' before closeAll().
    const silentGone = throwingWindow(22)
    popouts.adopt(silentGone.window)
    silentGone.window.destroy()
    expect(() => popouts.closeAll()).not.toThrow()
    expect(stillLive.window.destroy).toHaveBeenCalledTimes(1)
    expect(popouts.size).toBe(0)
  })

  it('tracks dialog parentId for popouts & nested dialogs, resolves dialogParent & windowRects order-independently, detaches on parent close, and destroys dialogs first in closeAll()', () => {
    const main = fakeWindow(1)
    let mainFocusSeq = 1
    const popouts = new PopoutWindows<PopoutWindow>({
      platform: 'win32',
      workAreas: () => [primary],
      zoomLevel: () => 0,
      setZoomLevel: vi.fn(),
      changed: vi.fn(),
      parent: () => main.window,
      parentFocusSeq: () => mainFocusSeq
    })
    const attachBounds = (win: PopoutWindow, content: { x: number; y: number; width: number; height: number }) => {
      Object.assign(win, { getContentBounds: () => content, getBounds: () => content, isVisible: () => true })
    }
    attachBounds(main.window, { x: 0, y: 0, width: 1200, height: 800 })

    // Open an SSIS editor popout on Monitor 2 and focus it.
    const ssisPopout = fakeWindow(2)
    const ssisPopoutName = `varia-editor-${crypto.randomUUID()}`
    attachBounds(ssisPopout.window, { x: 1920, y: 60, width: 1000, height: 700 })
    popouts.adopt(ssisPopout.window, ssisPopoutName)
    ssisPopout.focus(true)
    ssisPopout.emit('focus')

    // Open a DialogWindow (e.g. SsisEditorModal) from that focused popout -> parented on ssisPopout!
    const editorDlg = fakeWindow(3)
    const editorDlgName = `varia-dialog-ssisEditor-${crypto.randomUUID()}`
    attachBounds(editorDlg.window, { x: 2020, y: 120, width: 800, height: 600 })
    Object.assign(editorDlg.window, { setParentWindow: vi.fn() })
    popouts.adopt(editorDlg.window, editorDlgName)
    expect(editorDlg.window.setParentWindow).toHaveBeenCalledWith(ssisPopout.window)

    // Native OS dialogParent() while editorDlg is focused resolves to ssisPopout (Monitor 2), NOT Main Window!
    ssisPopout.focus(false)
    editorDlg.focus(true)
    editorDlg.emit('focus')
    expect(popouts.dialogParent({ window: main.window, activation: new UserActivation(), focusSeq: mainFocusSeq })).toBe(ssisPopout.window)

    // Nested dialog (e.g. ExpressionEditorModal opened from SsisEditorModal) inherits ssisPopout as parentId.
    const exprDlg = fakeWindow(4)
    const exprDlgName = `varia-dialog-ssisExpression-${crypto.randomUUID()}`
    attachBounds(exprDlg.window, { x: 2080, y: 160, width: 700, height: 500 })
    Object.assign(exprDlg.window, { setParentWindow: vi.fn() })
    popouts.adopt(exprDlg.window, exprDlgName)
    expect(exprDlg.window.setParentWindow).toHaveBeenCalledWith(ssisPopout.window)

    // windowRects ranks dialogs above their parent popout order-independently (even after parent raises).
    popouts.raise(ssisPopoutName)
    const rects = popouts.windowRects({ window: main.window, zSeq: 1 })
    expect(rects.findIndex(r => r.name === editorDlgName)).toBeLessThan(rects.findIndex(r => r.name === ssisPopoutName))
    expect(rects.findIndex(r => r.name === exprDlgName)).toBeLessThan(rects.findIndex(r => r.name === ssisPopoutName))

    // The page holds the popout's close to ask about the editor's changes: the dialogs go back above it.
    ssisPopout.emit('close', { preventDefault: vi.fn() })
    expect(editorDlg.window.setParentWindow).toHaveBeenLastCalledWith(null)
    ssisPopout.emitContents('will-prevent-unload')
    expect(editorDlg.window.setParentWindow).toHaveBeenLastCalledWith(ssisPopout.window)
    expect(exprDlg.window.setParentWindow).toHaveBeenLastCalledWith(ssisPopout.window)

    // Closing parent popout via closeByName detaches child dialogs cleanly BEFORE destroying the parent!
    expect(popouts.closeByName(ssisPopoutName)).toBe(true)
    expect(editorDlg.window.setParentWindow).toHaveBeenLastCalledWith(null)
    expect(exprDlg.window.setParentWindow).toHaveBeenLastCalledWith(null)

    // Verify closeAll() destroys kind === 'dialog' windows strictly BEFORE panel/editor popouts.
    const destroyOrder: string[] = []
    const parentPopout = fakeWindow(10)
    const childDialog = fakeWindow(11)
    Object.assign(parentPopout.window, { destroy: vi.fn(() => { destroyOrder.push('popout') }) })
    Object.assign(childDialog.window, {
      setParentWindow: vi.fn(),
      destroy: vi.fn(() => { destroyOrder.push('dialog') })
    })
    popouts.adopt(parentPopout.window, `varia-editor-${crypto.randomUUID()}`)
    parentPopout.focus(true)
    parentPopout.emit('focus')
    popouts.adopt(childDialog.window, `varia-dialog-ssisEditor-${crypto.randomUUID()}`)
    popouts.closeAll()
    expect(destroyOrder).toEqual(['dialog', 'popout'])

    // Regression: nested dialog D2 opened from a Main-owned dialog D1 (focusSeq > background popout P1 > mainSeq)
    // stays parented on Main Window rather than being mis-parented onto stale background popout P1.
    mainFocusSeq = 1
    const bgPopout = fakeWindow(20)
    attachBounds(bgPopout.window, { x: 1920, y: 60, width: 900, height: 600 })
    popouts.adopt(bgPopout.window, `varia-editor-${crypto.randomUUID()}`)
    bgPopout.focus(true)
    bgPopout.emit('focus')
    bgPopout.focus(false)

    // Main-owned dialog D1 opens while Main is active (parentId === undefined), then takes higher focusSeq than bgPopout.
    mainFocusSeq = 100
    const mainOwnedD1 = fakeWindow(21)
    attachBounds(mainOwnedD1.window, { x: 100, y: 100, width: 700, height: 500 })
    Object.assign(mainOwnedD1.window, { setParentWindow: vi.fn() })
    popouts.adopt(mainOwnedD1.window, `varia-dialog-ssisEditor-${crypto.randomUUID()}`)
    expect(mainOwnedD1.window.setParentWindow).toHaveBeenCalledWith(main.window)
    mainOwnedD1.focus(true)
    mainOwnedD1.emit('focus')
    // Simulate bgPopout having an earlier focusSeq > mainSeq=1 while D1 has the highest focusSeq when D2 is already focused on adopt.
    mainFocusSeq = 1
    mainOwnedD1.focus(false)
    const nestedD2 = fakeWindow(22)
    attachBounds(nestedD2.window, { x: 140, y: 140, width: 640, height: 420 })
    Object.assign(nestedD2.window, { setParentWindow: vi.fn() })
    nestedD2.focus(true)
    popouts.adopt(nestedD2.window, `varia-dialog-ssisExpression-${crypto.randomUUID()}`)
    expect(nestedD2.window.setParentWindow).toHaveBeenCalledWith(main.window)
  })
})
