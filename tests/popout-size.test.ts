// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DockPopoutManager, type DockPopoutManagerConfig } from '../src/renderer/src/dock/DockPopoutManager'
import { measureWindowBounds } from '../src/renderer/src/editor-groups/popout-window-host'
import { KeptLength } from '../src/renderer/src/popouts/kept-length'
import type { EditorPopoutRecord } from '../src/renderer/src/editor-groups/tab-document-host'

const asked = { x: 100, y: 80, width: 700, height: 480 }
let zoom = 1

/** A window as its page sees it: a zoom changes its inner size only. */
function child() {
  const dip = { x: 100, y: 80, width: 700, height: 480 }
  return Object.defineProperties({ dip, closed: false, document: document.implementation.createHTMLDocument(''), screen: { availTop: 0 }, addEventListener: () => {}, removeEventListener: () => {}, close: () => {} }, {
    screenX: { get: () => dip.x }, screenY: { get: () => dip.y }, outerWidth: { get: () => dip.width + 16 }, outerHeight: { get: () => dip.height + 39 },
    innerWidth: { get: () => Math.round(dip.width / zoom) }, innerHeight: { get: () => Math.round(dip.height / zoom) }
  }) as unknown as Window & { readonly dip: typeof dip }
}
const kinds = {
  query: (window: Window) => {
    const record = { window, bounds: asked, keptSize: { width: new KeptLength(700, 700, 16, 80), height: new KeptLength(480, 480, 16, 80) } } as unknown as EditorPopoutRecord
    return () => measureWindowBounds(record)
  },
  panel: (target: Window) => {
    vi.spyOn(window, 'open').mockReturnValue(target)
    const manager = new DockPopoutManager({
      workspace: 'sql', paneTitles: {}, windowTitle: () => '', attachWindow: () => ({ dispose: () => {} }),
      onWindowRestored: () => ({ dispose: () => {} }), onRecordsChanged: () => {}, onChanged: () => {}, onVisibilityChanged: () => {}
    } as unknown as DockPopoutManagerConfig<string, string>)
    expect(manager.openWindow({ id: 'w', panes: ['p'], active: 'p', bounds: asked }, true)).toBe(true)
    return () => manager.snapshot()[0].bounds
  }
}

describe('the size remembered for a window of its own', () => {
  const previous = Object.getOwnPropertyDescriptor(window, 'varia')
  beforeEach(() => { zoom = 1; vi.useFakeTimers(); Object.defineProperty(window, 'varia', { value: { zoomFactor: () => zoom }, configurable: true }) })
  afterEach(() => {
    vi.useRealTimers(); vi.restoreAllMocks()
    if (previous) Object.defineProperty(window, 'varia', previous)
    else delete (window as { varia?: unknown }).varia
  })
  it.each(Object.entries(kinds))('is the one it was opened at until the user resizes it, so it does not grow at each start (%s)', (_kind, open) => {
    const view = child(), measure = open(view)
    // 125 % display scaling opens it two pixels higher.
    view.dip.height = 482
    expect(measure()).toEqual(asked)
    vi.advanceTimersByTime(1100)
    expect(measure()).toEqual(asked)
    // Moved, and resized by the user in one direction.
    Object.assign(view.dip, { x: 300, y: 200, width: 840 })
    expect(measure()).toEqual({ x: 300, y: 200, width: 840, height: 480 })
    view.dip.height = 520
    expect(measure()).toEqual({ x: 300, y: 200, width: 840, height: 520 })
  })
  it('stays the same on the screen when only the zoom changes while the window is open', () => {
    const query = kinds.query(child()), panel = kinds.panel(child())
    expect([query(), panel()]).toEqual([asked, asked])
    vi.advanceTimersByTime(1100)
    zoom = 1.2
    // A query window's size is saved in screen DIPs, a panel window's in CSS pixels at the zoom.
    expect(query()).toEqual(asked)
    expect(panel()).toEqual({ ...asked, width: 583, height: 400 })
    zoom = 1
    expect([query(), panel()]).toEqual([asked, asked])
  })
})
