// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DockviewApi, DockviewGroupPanel, IDockviewPanel, PositionResolverArgs } from 'dockview-react'
import { DockingGuides, clientFromPointerDip, contains, findTargetWindow, isDegenerateWaylandRects, pointerDipFromClient, type CrossWindowDragHost, type DropSizes } from '../src/renderer/src/docking-guides'
import type { WindowRect, WindowRectsSnapshot } from '../src/shared/contracts'

const cleanups: (() => void)[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(() => { cleanups.splice(0).forEach(cleanup => cleanup()); vi.useRealTimers() })

function fixture(sizes?: DropSizes, workspace?: 'sql' | 'ssis') {
  const root = document.createElement('div'), element = document.createElement('div')
  const workspaceLayer = document.createElement('div')
  if (workspace) {
    workspaceLayer.className = 'workspace-layer'
    workspaceLayer.dataset.workspace = workspace
  }
  root.append(element); workspaceLayer.append(root); document.body.append(workspaceLayer)
  const rect = { x: 0, y: 0, width: 800, height: 600 }
  root.getBoundingClientRect = element.getBoundingClientRect = () => DOMRect.fromRect(rect)
  const moveTo = vi.fn(), source = { id: 'query-1', api: { moveTo } } as unknown as IDockviewPanel
  const group = { element, panels: [source, { id: 'query-2' }], api: { location: { type: 'grid' }, isVisible: true } } as unknown as DockviewGroupPanel
  let dragPanel: Parameters<DockviewApi['onWillDragPanel']>[0] = () => {}
  let willDrop: Parameters<DockviewApi['onWillDrop']>[0] = () => {}
  let willShow: Parameters<DockviewApi['onWillShowOverlay']>[0] = () => {}
  const disposable = () => ({ dispose() {} })
  const api = {
    groups: [group], getPanel: () => source, addGroup: vi.fn(() => group), updateOptions: vi.fn(),
    onWillDragPanel: (listener: typeof dragPanel) => { dragPanel = listener; return disposable() },
    onWillDragGroup: disposable, onWillShowOverlay: (listener: typeof willShow) => { willShow = listener; return disposable() },
    onWillDrop: (listener: typeof willDrop) => { willDrop = listener; return disposable() }
  }
  const failed = vi.fn(), popOut = vi.fn(() => false), ended = vi.fn()
  const guides = new DockingGuides(api as unknown as DockviewApi, root, failed, popOut, ended, undefined, undefined, sizes)
  cleanups.push(() => { guides.dispose(); workspaceLayer.remove() })
  const layer = document.querySelector<HTMLElement>('.docking-guides')!
  const preview = layer.querySelector<HTMLElement>('.docking-preview')!
  const pointer = (type: string, buttons = 1, clientX = 400, clientY = 300) => new PointerEvent(type, { bubbles: true, pointerId: 1, clientX, clientY, buttons })
  const start = (x = 400, y = 300) => dragPanel({ panel: source, nativeEvent: pointer('pointerdown', 1, x, y) } as Parameters<typeof dragPanel>[0])
  const drop = (destination = group, kind = 'content', position = 'center', x = 400, y = 300) => {
    const preventDefault = vi.fn()
    willDrop({ nativeEvent: pointer('pointerup', 0, x, y), group: destination, kind, position, preventDefault } as unknown as Parameters<typeof willDrop>[0])
    return preventDefault
  }
  const overlay = (destination = group, kind = 'content') => {
    const preventDefault = vi.fn()
    willShow({ nativeEvent: pointer('pointermove'), group: destination, kind, position: 'center', preventDefault } as unknown as Parameters<typeof willShow>[0])
    return preventDefault
  }
  const resolve = () => guides.resolve({ event: pointer('pointerup', 0), zones: new Set(['center']), x: 400, y: 276, width: 800, height: 576 } as PositionResolverArgs)
  return { workspaceLayer, root, group, source, moveTo, guides, api, failed, popOut, ended, layer, preview, pointer, start, drop, overlay, resolve }
}

describe('docking guide drag cleanup', () => {
  it('keeps the compass hidden when pointermove arrives between release and the deferred drop cleanup', () => {
    const f = fixture()
    f.start()
    expect(f.layer.hidden).toBe(false)
    expect(f.preview.hidden).toBe(false)
    f.root.dispatchEvent(f.pointer('pointerup', 0))
    // Dockview still needs the resolver until its window-level release handler commits the drop.
    expect(f.resolve()).toEqual({ position: 'center', edge: false })
    f.root.dispatchEvent(f.pointer('pointermove', 0))
    expect(f.layer.hidden).toBe(true)
    expect(f.preview.hidden).toBe(true)
    f.drop()
    vi.runAllTimers()
    expect(f.layer.hidden).toBe(true)
    expect(f.preview.hidden).toBe(true)
    expect(f.resolve()).toBeNull()
    expect(f.popOut).not.toHaveBeenCalled()
  })

  it('hears a release targeted at the window, as Dockview does', () => {
    const f = fixture()
    f.start()
    window.dispatchEvent(f.pointer('pointerup', 0))
    f.drop()
    vi.runAllTimers()
    expect(f.layer.hidden).toBe(true)
    f.root.dispatchEvent(f.pointer('pointermove'))
    expect(f.layer.hidden).toBe(true)
    expect(f.popOut).not.toHaveBeenCalled()
  })

  it('clears an abandoned drag when the next pointer move has no button held', () => {
    const f = fixture()
    f.start()
    f.root.dispatchEvent(f.pointer('pointermove', 0))
    expect(f.layer.hidden).toBe(true)
    expect(f.resolve()).toBeNull()
    expect(f.preview.hidden).toBe(true)
    vi.runAllTimers()
    expect(f.popOut).not.toHaveBeenCalled()
    expect(f.moveTo).not.toHaveBeenCalled()
  })

  it.each(['pointercancel', 'blur', 'Escape'])('cancels on %s without popping out or moving the tab or showing the compass again', signal => {
    const f = fixture()
    f.start()
    if (signal === 'Escape') document.dispatchEvent(new KeyboardEvent('keydown', { key: signal, bubbles: true }))
    else window.dispatchEvent(signal === 'pointercancel' ? f.pointer(signal, 0) : new Event(signal))
    f.root.dispatchEvent(f.pointer('pointermove'))
    vi.runAllTimers()
    expect(f.layer.hidden).toBe(true)
    expect(f.resolve()).toBeNull()
    expect(f.popOut).not.toHaveBeenCalled()
    expect(f.moveTo).not.toHaveBeenCalled()
    expect(f.ended).toHaveBeenCalledOnce()
    expect(f.ended).toHaveBeenCalledWith('query-1')
    // Dockview can still deliver a queued native drop after our drag was cancelled.
    expect(f.overlay()).toHaveBeenCalledOnce()
    expect(f.drop()).toHaveBeenCalledOnce()
  })

  it.each(['blur', 'Escape', 'lost release'])('ends Dockview\'s own drag on %s, which its pointer listeners would keep until the release', signal => {
    const f = fixture(), cancelled: number[] = [], hear = (event: Event) => cancelled.push((event as PointerEvent).pointerId)
    window.addEventListener('pointercancel', hear)
    cleanups.push(() => window.removeEventListener('pointercancel', hear))
    const end = () => {
      if (signal === 'Escape') document.dispatchEvent(new KeyboardEvent('keydown', { key: signal, bubbles: true }))
      else if (signal === 'blur') window.dispatchEvent(new Event(signal))
      else f.root.dispatchEvent(f.pointer('pointermove', 0))
    }
    f.start()
    end()
    expect(cancelled).toEqual([1])
    expect(f.ended).toHaveBeenCalledOnce()
    // Without a drag, and once it was released (Dockview is dropping it), there is nothing to end.
    end()
    f.start()
    f.root.dispatchEvent(f.pointer('pointerup', 0))
    end()
    vi.runAllTimers()
    expect(cancelled).toEqual([1])
  })

  it.each(['sql', 'ssis'] as const)('ends a held tab drag when switching away from %s (UI-659)', async workspace => {
    const f = fixture(undefined, workspace)
    const cancelled = vi.fn()
    window.addEventListener('pointercancel', cancelled)
    cleanups.push(() => window.removeEventListener('pointercancel', cancelled))
    f.start()
    expect(f.layer.hidden).toBe(false)
    f.root.dispatchEvent(f.pointer('pointermove'))
    f.workspaceLayer.dataset.workspaceHidden = 'true'
    await vi.runAllTimersAsync()
    expect(f.layer.hidden).toBe(true)
    expect(f.preview.hidden).toBe(true)
    expect(cancelled).toHaveBeenCalledWith(expect.objectContaining({ pointerId: 1 }))
    expect(f.ended).toHaveBeenCalledOnce()
    window.dispatchEvent(f.pointer('pointerup', 0))
    expect(f.drop()).toHaveBeenCalledOnce()
    await vi.runAllTimersAsync()
    expect(f.moveTo).not.toHaveBeenCalled()
    expect(f.api.addGroup).not.toHaveBeenCalled()
    expect(f.popOut).not.toHaveBeenCalled()
    delete f.workspaceLayer.dataset.workspaceHidden
    await vi.runAllTimersAsync()
    expect(f.resolve()).toBeNull()
    f.start()
    expect(f.layer.hidden).toBe(false)
  })

  it('does not let a previous release clear a new drag of the same tab', () => {
    const f = fixture()
    f.start()
    f.root.dispatchEvent(f.pointer('pointerup', 0))
    f.start()
    vi.runAllTimers()
    expect(f.layer.hidden).toBe(false)
    expect(f.resolve()).toEqual({ position: 'center', edge: false })
    expect(f.popOut).not.toHaveBeenCalled()
  })

  it('leaves an undocked tab in place when released inside the window and clears the overlay', () => {
    const f = fixture()
    f.start(200, 200)
    f.root.dispatchEvent(f.pointer('pointerup', 0, 200, 200))
    vi.runAllTimers()
    expect(f.moveTo).not.toHaveBeenCalled()
    expect(f.popOut).not.toHaveBeenCalled()
    expect(f.layer.hidden).toBe(true)
    expect(f.failed).not.toHaveBeenCalled()
  })

  it('pops out an undocked tab once after release outside the window and clears the overlay', () => {
    const f = fixture()
    f.start(200, 200)
    f.root.dispatchEvent(f.pointer('pointerup', 0, -20, -20))
    expect(f.popOut).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(f.popOut).toHaveBeenCalledOnce()
    expect(f.layer.hidden).toBe(true)
    expect(f.failed).not.toHaveBeenCalled()
  })

  it('clears the overlay even when the fallback move fails', () => {
    const f = fixture(), error = new Error('Cannot pop out')
    f.popOut.mockImplementation(() => { throw error })
    f.start(200, 200)
    f.root.dispatchEvent(f.pointer('pointerup', 0, -20, -20))
    vi.runAllTimers()
    expect(f.failed).toHaveBeenCalledWith(error)
    expect(f.layer.hidden).toBe(true)
    expect(f.resolve()).toBeNull()
  })

  it('disposes a pending release without running a fallback move', () => {
    const f = fixture()
    f.start()
    f.root.dispatchEvent(f.pointer('pointerup', 0, -20, -20))
    f.guides.dispose()
    vi.runAllTimers()
    expect(document.querySelector('.docking-guides')).toBeNull()
    expect(f.popOut).not.toHaveBeenCalled()
    expect(f.moveTo).not.toHaveBeenCalled()
  })

  it.each(['content', 'tab'])('rejects an overlapping source’s %s target and docks into the group shown by the compass', kind => {
    const f = fixture()
    const covering = { element: f.root, panels: [f.source], api: { location: { type: 'grid' }, isVisible: true } } as unknown as DockviewGroupPanel
    f.group.panels.splice(0, 1)
    f.api.groups.push(covering)
    f.start()
    expect(f.overlay(covering, kind)).toHaveBeenCalledOnce()
    f.root.dispatchEvent(f.pointer('pointerup', 0))
    expect(f.drop(covering, kind)).toHaveBeenCalledOnce()
    vi.runAllTimers()
    expect(f.moveTo).toHaveBeenCalledExactlyOnceWith({ group: f.group, position: 'center' })
    expect(f.popOut).not.toHaveBeenCalled()
    expect(f.layer.hidden).toBe(true)
    expect(f.preview.hidden).toBe(true)
  })

  it('leaves a native drop into the compass’s destination to Dockview', () => {
    const f = fixture()
    f.start()
    expect(f.overlay()).not.toHaveBeenCalled()
    f.root.dispatchEvent(f.pointer('pointerup', 0))
    expect(f.drop()).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(f.moveTo).not.toHaveBeenCalled()
    expect(f.popOut).not.toHaveBeenCalled()
  })

  it('docks at the workspace edge when an overlap prevents Dockview from receiving the guide drop', () => {
    const f = fixture()
    f.start(472, 300)
    f.root.dispatchEvent(f.pointer('pointerup', 0, 472, 300))
    vi.runAllTimers()
    expect(f.api.addGroup).toHaveBeenCalledExactlyOnceWith({ direction: 'right' })
    expect(f.moveTo).toHaveBeenCalledExactlyOnceWith({ group: f.group, position: 'center' })
    expect(f.popOut).not.toHaveBeenCalled()
  })

  it('shows and drops a panel at the size it keeps, whichever of Dockview and the compass commits the drop', async () => {
    const landing = vi.fn(() => ({ x: 522, y: 0, width: 278, height: 600 })), settled = vi.fn(), hold = vi.fn(() => settled), f = fixture({ landing, hold })
    f.start(472, 300)
    expect([f.preview.style.left, f.preview.style.width]).toEqual(['522px', '278px'])
    f.root.dispatchEvent(f.pointer('pointerup', 0, 472, 300))
    vi.runAllTimers()
    expect(f.api.addGroup).toHaveBeenCalledOnce()
    expect(hold).toHaveBeenCalledExactlyOnceWith(['query-1'], 'right')
    expect(settled).toHaveBeenCalledOnce()
    expect(hold.mock.invocationCallOrder[0]).toBeLessThan(f.api.addGroup.mock.invocationCallOrder[0]!)
    expect(settled.mock.invocationCallOrder[0]).toBeGreaterThan(f.moveTo.mock.invocationCallOrder[0]!)
    // Dockview's own drop: the sizes are set once it has moved the panel.
    f.start()
    f.root.dispatchEvent(f.pointer('pointerup', 0))
    expect(f.drop()).not.toHaveBeenCalled()
    expect(hold).toHaveBeenLastCalledWith(['query-1'], 'center')
    expect(settled).toHaveBeenCalledOnce()
    await Promise.resolve()
    expect(settled).toHaveBeenCalledTimes(2)
    vi.runAllTimers()
    expect(settled).toHaveBeenCalledTimes(2)
  })

  it('hides Dockview\'s half-size highlight while a cell of the compass shows where a panel that keeps its size lands', () => {
    const f = fixture({ landing: () => ({ x: 0, y: 0, width: 278, height: 600 }), hold: () => () => {} }), hidden = () => f.root.hasAttribute('data-dock-landing')
    const move = (x: number, y: number) => { f.root.dispatchEvent(f.pointer('pointermove', 1, x, y)); vi.advanceTimersByTime(50) }
    f.start(436, 300)
    expect([hidden(), f.preview.style.width]).toEqual([true, '278px'])
    move(200, 200)
    expect(hidden()).toBe(false)
    move(364, 300)
    expect(hidden()).toBe(true)
    f.root.dispatchEvent(f.pointer('pointerup', 0, 364, 300))
    vi.runAllTimers()
    expect(hidden()).toBe(false)
  })

  it('hides Dockview\'s duplicate highlight for document tabs too while a compass cell is showing the landing area', () => {
    const f = fixture(), hidden = () => f.root.hasAttribute('data-dock-landing')
    const move = (x: number, y: number) => { f.root.dispatchEvent(f.pointer('pointermove', 1, x, y)); vi.advanceTimersByTime(50) }
    f.start(436, 300)
    expect([hidden(), f.preview.style.width]).toEqual([true, '400px'])
    move(200, 200)
    expect(hidden()).toBe(false)
    f.root.dispatchEvent(f.pointer('pointerup', 0, 200, 200))
    vi.runAllTimers()
    expect(hidden()).toBe(false)
  })

  it.each(['pointermove', 'pointerup', 'pointercancel'])('ignores %s from a different pointer while a tab is held', type => {
    const f = fixture()
    f.start()
    window.dispatchEvent(new PointerEvent(type, { pointerId: 2, clientX: 400, clientY: 300, buttons: 0 }))
    vi.runAllTimers()
    expect(f.layer.hidden).toBe(false)
    expect(f.moveTo).not.toHaveBeenCalled()
    expect(f.popOut).not.toHaveBeenCalled()
  })

  it('uses the release point instead of a stale guide hit when no final move was delivered', () => {
    const f = fixture()
    f.start()
    f.root.dispatchEvent(f.pointer('pointerup', 0, 200, 200))
    expect(f.drop(f.group, 'content', 'center', 200, 200)).toHaveBeenCalledOnce()
    vi.runAllTimers()
    expect(f.moveTo).not.toHaveBeenCalled()
    expect(f.popOut).not.toHaveBeenCalled()
  })

  it('rejects Dockview’s stale side when the release lands on a different guide', () => {
    const f = fixture()
    f.start(436, 300)
    f.root.dispatchEvent(f.pointer('pointerup', 0))
    expect(f.drop(f.group, 'content', 'right')).toHaveBeenCalledOnce()
    vi.runAllTimers()
    expect(f.moveTo).toHaveBeenCalledExactlyOnceWith({ group: f.group, position: 'center' })
    expect(f.popOut).not.toHaveBeenCalled()
  })

  it('notifies the workspace after Dockview handles the release, and on a missed-release recovery', () => {
    const f = fixture()
    f.start()
    expect(f.ended).not.toHaveBeenCalled()
    f.root.dispatchEvent(f.pointer('pointerup', 0))
    f.drop()
    expect(f.ended).not.toHaveBeenCalled()
    vi.runAllTimers()
    expect(f.ended).toHaveBeenCalledOnce()
    f.start()
    f.root.dispatchEvent(f.pointer('pointermove', 0))
    expect(f.ended).toHaveBeenCalledTimes(2)
  })

  it('picks the frontmost destination reported by elementsFromPoint', () => {
    const f = fixture()
    const upperElement = document.createElement('div'), lowerElement = document.createElement('div')
    f.root.append(upperElement, lowerElement)
    upperElement.getBoundingClientRect = lowerElement.getBoundingClientRect = f.root.getBoundingClientRect
    const upper = { element: upperElement, panels: [{ id: 'upper' }], api: { location: { type: 'grid' }, isVisible: true } } as unknown as DockviewGroupPanel
    const lower = { element: lowerElement, panels: [{ id: 'lower' }], api: { location: { type: 'grid' }, isVisible: true } } as unknown as DockviewGroupPanel
    f.api.groups.push(upper, lower)
    const original = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint')
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [upperElement, lowerElement, f.root] })
    cleanups.push(() => { if (original) Object.defineProperty(document, 'elementsFromPoint', original); else Reflect.deleteProperty(document, 'elementsFromPoint') })
    f.start()
    expect(f.overlay(upper)).not.toHaveBeenCalled()
    f.root.dispatchEvent(f.pointer('pointerup', 0))
    vi.runAllTimers()
    expect(f.moveTo).toHaveBeenCalledExactlyOnceWith({ group: upper, position: 'center' })
  })

  it('reuses the 9 guide cells across pointermove bursts and rAF-coalesces moves while flushing synchronously on resolve', () => {
    const f = fixture()
    fixture()
    // Idle DockingGuides instances keep pooled cells detached so multiple instances never duplicate guide DOM nodes.
    expect(document.querySelectorAll('.docking-guides')).toHaveLength(2)
    expect(document.querySelectorAll('.docking-guide-cell')).toHaveLength(0)
    f.start(400, 300)
    const initialCells = [...f.layer.querySelectorAll<HTMLElement>('.docking-guide-cell')]
    expect(initialCells).toHaveLength(9)
    expect(document.querySelectorAll('.docking-guide-cell')).toHaveLength(9)
    expect(document.querySelectorAll('[data-guide-position="right"][data-guide-scope="panel"]')).toHaveLength(1)
    const createSpy = vi.spyOn(document, 'createElement')
    const replaceSpy = vi.spyOn(f.layer.querySelector('.docking-compass')!, 'replaceChildren')
    const rectSpy = vi.spyOn(f.root, 'getBoundingClientRect')
    // 50 rapid pointermove events within a single animation frame coalesce into one rAF flush.
    for (let i = 0; i < 50; i++) {
      f.root.dispatchEvent(f.pointer('pointermove', 1, 380 + i, 300))
    }
    expect(rectSpy).not.toHaveBeenCalled()
    vi.advanceTimersToNextFrame()
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(createSpy).not.toHaveBeenCalled()
    expect(replaceSpy).not.toHaveBeenCalled()
    expect([...f.layer.querySelectorAll<HTMLElement>('.docking-guide-cell')]).toEqual(initialCells)
    // A pointermove followed immediately by resolve() flushes before hit-testing so Dockview never sees stale state.
    f.root.dispatchEvent(f.pointer('pointermove', 1, 436, 300))
    expect(f.guides.resolve({ event: f.pointer('pointermove', 1, 436, 300), zones: new Set(['right', 'center']), x: 436, y: 276, width: 800, height: 576 } as PositionResolverArgs)).toEqual({ position: 'right', edge: false })
    expect(initialCells.find(el => el.dataset.guidePosition === 'right' && el.dataset.guideScope === 'panel')?.classList.contains('active')).toBe(true)
    // Cancelling detaches the cells, and a subsequent drag re-attaches the exact same 9 pooled nodes with zero createElement calls.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(document.querySelectorAll('.docking-guide-cell')).toHaveLength(0)
    f.start(400, 300)
    expect(createSpy).not.toHaveBeenCalled()
    expect([...f.layer.querySelectorAll<HTMLElement>('.docking-guide-cell')]).toEqual(initialCells)
    createSpy.mockRestore()
    replaceSpy.mockRestore()
    rectSpy.mockRestore()
  })
})

describe('cross-window docking guides', () => {
  const winRect = (name: string, x: number, y: number, width: number, height: number, zoomFactor = 1, outerTop = y): WindowRect => ({
    name,
    contentBounds: { x, y, width, height },
    bounds: { x, y: outerTop, width, height: height + (y - outerTop) },
    zoomFactor
  })

  const snapOf = (windows: readonly WindowRect[], extra: Partial<WindowRectsSnapshot> = {}): WindowRectsSnapshot => ({
    windows, wayland: false, mixedDpi: false, ...extra
  })

  it('converts client <-> screen DIP coordinates accurately across zoom factors and multi-monitor negative origins', () => {
    const src = winRect('main', -1920, 100, 1000, 700, 1.25)
    const dst = winRect('varia-editor-1', 200, 150, 800, 600, 1.25)
    const dip = pointerDipFromClient(src, 1800, 200)
    expect(dip).toEqual({ x: -1920 + 1800 * 1.25, y: 100 + 200 * 1.25 })
    expect(clientFromPointerDip(dst, dip.x, dip.y)).toEqual({ x: (dip.x - 200) / 1.25, y: (dip.y - 150) / 1.25 })
    expect(findTargetWindow([dst, src], 'main', dip.x, dip.y)?.name).toBe('varia-editor-1')
    // Zero-size hidden/parked rects never match (0, 0).
    expect(contains({ x: 0, y: 0, width: 0, height: 0 }, 0, 0)).toBe(false)
  })

  it('detects degenerate Linux Wayland (0, 0) only when all windows report (0, 0), avoiding X11 multi-monitor false positives', () => {
    const a = winRect('main', 0, 0, 1000, 700)
    const b = winRect('varia-editor-1', 0, 0, 800, 600)
    const c = winRect('varia-editor-2', 1920, 0, 800, 600)
    expect(isDegenerateWaylandRects([a, b], 'linux')).toBe(true)
    // X11 with 2 maximized/tiled windows at (0,0) and a 3rd window on Monitor 2 is NOT Wayland.
    expect(isDegenerateWaylandRects([a, b, c], 'linux')).toBe(false)
    expect(isDegenerateWaylandRects([a, c], 'linux')).toBe(false)
    expect(isDegenerateWaylandRects([a], 'linux')).toBe(false)
    expect(isDegenerateWaylandRects([a, b], 'win32')).toBe(false)
    expect(isDegenerateWaylandRects([a, b], 'darwin')).toBe(false)
  })

  it('shows full-area preview and resolves center drop on an empty external target and does not leak external state outside root', () => {
    const f = fixture()
    f.api.groups.splice(0, f.api.groups.length)
    expect(f.guides.dragOver(['q-popout'], 300, 200)).toBe(true)
    expect(f.layer.hidden).toBe(false)
    expect(f.preview.hidden).toBe(false)
    // Moving outside root clears external state cleanly so dragDrop does not fire spuriously.
    expect(f.guides.dragOver(['q-popout'], 950, 200)).toBe(false)
    expect(f.layer.hidden).toBe(true)
    expect(f.guides.dragDrop(300, 200)).toBeUndefined()
    // Re-entering and dropping resolves center.
    expect(f.guides.dragOver(['q-popout'], 300, 200)).toBe(true)
    expect(f.guides.dragDrop(300, 200)).toEqual({ position: 'center' })
    expect(f.layer.hidden).toBe(true)
    const ext = f.guides.externalDrop(['q-popout'], 300, 200)
    expect(ext).toEqual({ hit: { position: 'center' }, inRoot: true, hoveredGroup: undefined })
    expect(f.guides.externalDrop(['q-popout'], 950, 200)).toEqual({ hit: undefined, inRoot: false, hoveredGroup: undefined })
  })

  function crossFixture(rectsFactory: () => Promise<WindowRectsSnapshot | undefined>, platform = 'win32') {
    const root = document.createElement('div'), element = document.createElement('div')
    root.append(element); document.body.append(root)
    root.getBoundingClientRect = element.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 800, height: 600 })
    const source = { id: 'q1', api: { moveTo: vi.fn() } } as unknown as IDockviewPanel
    const group = { element, panels: [source, { id: 'q2' }], activePanel: source, api: { location: { type: 'grid' }, isVisible: true } } as unknown as DockviewGroupPanel
    let dragPanel: Parameters<DockviewApi['onWillDragPanel']>[0] = () => {}
    const disposable = () => ({ dispose() {} })
    const api = {
      groups: [group], getPanel: (id: string) => id === 'q1' ? source : undefined, addGroup: vi.fn(() => group), updateOptions: vi.fn(),
      onWillDragPanel: (listener: typeof dragPanel) => { dragPanel = listener; return disposable() },
      onWillDragGroup: disposable, onWillShowOverlay: disposable, onWillDrop: disposable
    }
    const host: CrossWindowDragHost = {
      windowName: 'main',
      platform,
      fetchWindowRects: vi.fn(rectsFactory),
      dragOverWindow: vi.fn(() => true),
      dragLeaveWindow: vi.fn(),
      dropOnWindow: vi.fn(),
      tearOff: vi.fn()
    }
    const failed = vi.fn()
    const ended = vi.fn()
    const guides = new DockingGuides(api as unknown as DockviewApi, root, failed, () => false, ended, host)
    cleanups.push(() => { guides.dispose(); root.remove() })
    const pointer = (type: string, buttons = 1, clientX = 400, clientY = 300) => new PointerEvent(type, { bubbles: true, pointerId: 1, clientX, clientY, buttons })
    const start = (x = 400, y = 300) => dragPanel({ panel: source, nativeEvent: pointer('pointerdown', 1, x, y) } as Parameters<typeof dragPanel>[0])
    return { root, guides, host, failed, pointer, start, ended }
  }

  const flushMicrotasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }

  it('lights up remote window guides on move outside viewport and resolves dropOnWindow on release', async () => {
    const rects = [winRect('varia-editor-b', 1100, 100, 700, 500, 1.25), winRect('main', 100, 100, 800, 600, 1.25)]
    const f = crossFixture(() => Promise.resolve(snapOf(rects)))
    f.start(400, 300)
    await flushMicrotasks()
    // Move outside main (innerWidth ~ 1024 in happy-dom) into varia-editor-b: 100 + 1100 * 1.25 = 1475 DIPs (inside [1100, 1800]).
    f.root.dispatchEvent(f.pointer('pointermove', 1, 1100, 200))
    vi.advanceTimersToNextFrame()
    expect(f.host.dragOverWindow).toHaveBeenCalledWith('varia-editor-b', ['q1'], (100 + 1100 * 1.25 - 1100) / 1.25, (100 + 200 * 1.25 - 100) / 1.25)
    f.root.dispatchEvent(f.pointer('pointerup', 0, 1100, 200))
    vi.runAllTimers()
    await flushMicrotasks()
    expect(f.host.dropOnWindow).toHaveBeenCalledWith('varia-editor-b', ['q1'], 'q1', (100 + 1100 * 1.25 - 1100) / 1.25, (100 + 200 * 1.25 - 100) / 1.25)
    expect(f.host.tearOff).not.toHaveBeenCalled()
  })

  it('awaits in-flight windowRects on a fast flick drag and tears off on empty desktop with screen-DIP coords', async () => {
    let resolveRects!: (value: WindowRectsSnapshot | undefined) => void
    const rectsPromise = new Promise<WindowRectsSnapshot | undefined>(resolve => { resolveRects = resolve })
    const f = crossFixture(() => rectsPromise)
    f.start(400, 300)
    // Immediate flick outside viewport to empty desktop (negative clientX -> dipX = 100 + (-200)*1.25 = -150).
    f.root.dispatchEvent(f.pointer('pointerup', 0, -200, 100))
    vi.advanceTimersByTime(0)
    expect(f.host.tearOff).not.toHaveBeenCalled()
    resolveRects(snapOf([winRect('main', 100, 100, 800, 600, 1.25)]))
    await flushMicrotasks()
    expect(f.host.tearOff).toHaveBeenCalledWith(['q1'], 'q1', { x: Math.round(100 - 200 * 1.25), y: Math.round(100 + 100 * 1.25) })
  })

  it('invalidates an in-flight flick drop when Escape is pressed or a new drag starts before windowRects resolves', async () => {
    let resolveEscape!: (value: WindowRectsSnapshot | undefined) => void
    const escapePromise = new Promise<WindowRectsSnapshot | undefined>(resolve => { resolveEscape = resolve })
    const f1 = crossFixture(() => escapePromise)
    f1.start(400, 300)
    f1.root.dispatchEvent(f1.pointer('pointerup', 0, -200, 100))
    vi.advanceTimersByTime(0)
    // Pressing Escape during the in-flight await cancels the pending drop.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(f1.ended).toHaveBeenCalledWith('q1')
    resolveEscape(snapOf([winRect('main', 100, 100, 800, 600, 1)]))
    await flushMicrotasks()
    expect(f1.host.tearOff).not.toHaveBeenCalled()
    expect(f1.host.dropOnWindow).not.toHaveBeenCalled()

    let resolveRestart!: (value: WindowRectsSnapshot | undefined) => void
    const restartPromise = new Promise<WindowRectsSnapshot | undefined>(resolve => { resolveRestart = resolve })
    const f2 = crossFixture(() => restartPromise)
    f2.start(400, 300)
    f2.root.dispatchEvent(f2.pointer('pointerup', 0, -200, 100))
    vi.advanceTimersByTime(0)
    f2.start(400, 300)
    resolveRestart(snapOf([winRect('main', 100, 100, 800, 600, 1)]))
    await flushMicrotasks()
    expect(f2.host.tearOff).not.toHaveBeenCalled()
    expect(f2.host.dropOnWindow).not.toHaveBeenCalled()
  })

  it('uses authoritative OS cursor DIPs on mixed-DPI multi-monitor drags when the OS cursor tracks drag start', async () => {
    const rects = [winRect('varia-editor-b', 1500, 100, 800, 600, 1), winRect('main', 0, 100, 1280, 720, 1)]
    let call = 0
    const f = crossFixture(() => {
      call++
      // Start cursor matches startPoint (400, 300) -> (400, 400); drop cursor is at exact DIP (2000, 300) on Monitor 2
      // even though Win32 clientX drifted to 1760 (240 DIPs short).
      const cursor = call === 1 ? { x: 400, y: 400 } : { x: 2000, y: 300 }
      return Promise.resolve(snapOf(rects, { mixedDpi: true, cursor }))
    })
    f.start(400, 300)
    await flushMicrotasks()
    f.root.dispatchEvent(f.pointer('pointerup', 0, 1760, 200))
    vi.advanceTimersByTime(0)
    await flushMicrotasks()
    // Target client coords are computed from exact cursor (2000, 300) -> (500, 200), not drifted (260, 200).
    expect(f.host.dropOnWindow).toHaveBeenCalledWith('varia-editor-b', ['q1'], 'q1', 500, 200)
  })

  it('uses fresh release cursor on fast-flick mixed-DPI drops and does not let post-release blur cancel the drop', async () => {
    const rects = [winRect('varia-editor-b', 1500, 100, 800, 600, 1), winRect('main', 0, 100, 1280, 720, 1)]
    let resolveStart!: (value: WindowRectsSnapshot | undefined) => void
    let resolveFresh!: (value: WindowRectsSnapshot | undefined) => void
    let calls = 0
    const f = crossFixture(() => {
      calls++
      if (calls === 1) return new Promise(resolve => { resolveStart = resolve })
      return new Promise(resolve => { resolveFresh = resolve })
    })
    f.start(400, 300)
    // Immediate flick release BEFORE start's snapshot resolved.
    f.root.dispatchEvent(f.pointer('pointerup', 0, 1760, 200))
    // Focus-follows-mouse blur right after pointerup (both BEFORE setTimeout(0) and during async IPC await) must NOT cancel the released drop.
    window.dispatchEvent(new Event('blur'))
    vi.advanceTimersByTime(0)
    window.dispatchEvent(new Event('blur'))
    resolveStart(snapOf(rects, { mixedDpi: true, cursor: { x: 400, y: 400 } }))
    resolveFresh(snapOf(rects, { mixedDpi: true, cursor: { x: 2000, y: 300 } }))
    await flushMicrotasks()
    expect(f.host.dropOnWindow).toHaveBeenCalledWith('varia-editor-b', ['q1'], 'q1', 500, 200)
  })

  it('refreshes window rects on drop so a window closed mid-drag falls through to tearOff', async () => {
    const both = [winRect('varia-editor-b', 1100, 100, 700, 500), winRect('main', 100, 100, 800, 600)]
    const onlyMain = [winRect('main', 100, 100, 800, 600)]
    let call = 0
    const f = crossFixture(() => Promise.resolve(snapOf(++call === 1 ? both : onlyMain)))
    f.start(400, 300)
    await flushMicrotasks()
    f.root.dispatchEvent(f.pointer('pointerup', 0, 1100, 200))
    vi.advanceTimersByTime(0)
    await flushMicrotasks()
    expect(f.host.dropOnWindow).not.toHaveBeenCalled()
    expect(f.host.tearOff).toHaveBeenCalledWith(['q1'], 'q1', { x: 1200, y: 300 })
  })

  it('cancels cleanly when released over the source window own OS titlebar/frame instead of tearing off', async () => {
    const rects = [winRect('main', 100, 130, 800, 600, 1, 100)] // 30px OS titlebar above contentBounds
    const f = crossFixture(() => Promise.resolve(snapOf(rects)))
    f.start(400, 300)
    await flushMicrotasks()
    // clientY = -10 is outside viewport, but dipY = 120 is inside main.bounds [100..730].
    f.root.dispatchEvent(f.pointer('pointerup', 0, 200, -10))
    vi.runAllTimers()
    await flushMicrotasks()
    expect(f.ended).toHaveBeenCalledExactlyOnceWith('q1')
    expect(f.host.dropOnWindow).not.toHaveBeenCalled()
    expect(f.host.tearOff).not.toHaveBeenCalled()
  })

  it('skips cross-window coordinate hit-testing on Wayland (both single-window authoritative flag and degenerate rects)', async () => {
    const single = [winRect('main', 0, 0, 800, 600)]
    const f = crossFixture(() => Promise.resolve(snapOf(single, { wayland: true })), 'linux')
    f.start(400, 300)
    await flushMicrotasks()
    f.root.dispatchEvent(f.pointer('pointermove', 1, -50, 200))
    expect(f.host.dragOverWindow).not.toHaveBeenCalled()
    f.root.dispatchEvent(f.pointer('pointerup', 0, -50, 200))
    vi.runAllTimers()
    await flushMicrotasks()
    expect(f.host.dropOnWindow).not.toHaveBeenCalled()
    expect(f.host.tearOff).toHaveBeenCalledWith(['q1'], 'q1', undefined)
  })
})
