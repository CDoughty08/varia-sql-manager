// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, createElement, createRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import ResizableDock, { type ResizableDockProps } from '../src/renderer/src/kit/ResizableDock'
import { SplitSash } from '../src/renderer/src/kit/ResizableSplit'
import {
  allocateFlexPanes, clampSplitSize, dynamicSplitSizeMax, loadSplitSize, normalizeSplitBounds,
  paneDragMax, saveSplitSize, splitOrientation, splitSizeKey,
  type FlexPaneSpec, type SplitBounds, type SplitSizeBounds
} from '../src/renderer/src/kit/resizable-split'
import { minPrimaryBesidePanes } from '../src/renderer/src/ssis-studio/layout/useFlexPanes'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  cleanups.splice(0).forEach(cleanup => cleanup())
})

function mountWithRender(element: ReturnType<typeof createElement>, parent: HTMLElement = document.body): {
  host: HTMLElement
  rerender: (next: ReturnType<typeof createElement>) => void
  unmount: () => void
} {
  const host = parent.ownerDocument.createElement('div')
  parent.append(host)
  const root: Root = createRoot(host)
  act(() => { root.render(element) })
  let unmounted = false
  const unmount = () => {
    if (unmounted) return
    unmounted = true
    act(() => root.unmount())
    host.remove()
  }
  cleanups.unshift(unmount)
  return {
    host,
    rerender: next => { act(() => { root.render(next) }) },
    unmount
  }
}

function makeFakeChildWindow() {
  const childDoc = document.implementation.createHTMLDocument('Popout')
  const resizeObservers: { observed: Element[]; disconnected: boolean; trigger: () => void }[] = []
  class ChildResizeObserver {
    observed: Element[] = []
    disconnected = false
    constructor(private readonly cb: ResizeObserverCallback) {
      resizeObservers.push(this as unknown as { observed: Element[]; disconnected: boolean; trigger: () => void })
    }
    observe(el: Element) { this.observed.push(el) }
    unobserve() {}
    disconnect() { this.disconnected = true }
    trigger() { this.cb([], this as unknown as ResizeObserver) }
  }
  const queuedFrames = new Map<number, FrameRequestCallback>()
  let nextFrameId = 1
  const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = nextFrameId++
    queuedFrames.set(id, cb)
    return id
  })
  const cancelAnimationFrame = vi.fn((id: number) => {
    queuedFrames.delete(id)
  })
  const childWin: Record<string, unknown> = {
    document: childDoc,
    closed: false,
    ResizeObserver: ChildResizeObserver,
    HTMLElement: window.HTMLElement,
    HTMLIFrameElement: window.HTMLIFrameElement,
    Element: window.Element,
    Node: window.Node,
    Document: window.Document,
    ShadowRoot: window.ShadowRoot ?? class ShadowRoot {},
    Window: window.Window,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    requestAnimationFrame,
    cancelAnimationFrame
  }
  Object.defineProperty(childDoc, 'defaultView', { value: childWin, configurable: true })
  return { childDoc, childWin, resizeObservers, queuedFrames, requestAnimationFrame, cancelAnimationFrame }
}

const dockBounds: SplitSizeBounds = {
  defaultSize: 286,
  minSize: 140,
  maxSize: 720,
  minOtherSize: 160,
  maxShare: 0.72
}

function makeDockProps(overrides: Partial<ResizableDockProps> = {}): ResizableDockProps {
  return {
    side: 'bottom',
    label: 'Resize output dock',
    defaultSize: dockBounds.defaultSize,
    minSize: dockBounds.minSize,
    maxSize: dockBounds.maxSize,
    minOtherSize: dockBounds.minOtherSize,
    maxShare: dockBounds.maxShare,
    children: createElement('div', { className: 'test-dock-body' }, 'Dock Body'),
    ...overrides
  }
}

describe('axis-agnostic resizable-split helpers', () => {
  it('derives orientation from edge and normalizes legacy SplitBounds', () => {
    expect(splitOrientation('left')).toBe('vertical')
    expect(splitOrientation('right')).toBe('vertical')
    expect(splitOrientation('top')).toBe('horizontal')
    expect(splitOrientation('bottom')).toBe('horizontal')

    const legacy: SplitBounds = { defaultWidth: 224, minWidth: 168, maxWidth: 420, minOtherWidth: 280, maxShare: 0.4 }
    expect(normalizeSplitBounds(legacy)).toEqual({
      defaultSize: 224, minSize: 168, maxSize: 420, minOtherSize: 280, maxShare: 0.4
    })
    expect(normalizeSplitBounds(dockBounds)).toBe(dockBounds)
  })

  it('computes dynamicSplitSizeMax and clampSplitSize with maxShare and min/max overrides', () => {
    expect(dynamicSplitSizeMax(dockBounds)).toBe(720)
    expect(dynamicSplitSizeMax(dockBounds, 1000)).toBe(720)
    expect(dynamicSplitSizeMax(dockBounds, 800)).toBe(576) // 800 * 0.72 = 576 < 800 - 160 = 640
    expect(dynamicSplitSizeMax(dockBounds, 500)).toBe(340) // 500 - 160 = 340 < 500 * 0.72 = 360
    expect(dynamicSplitSizeMax(dockBounds, 200)).toBe(140) // floored at minSize

    expect(clampSplitSize(300, dockBounds, 1000)).toBe(300)
    expect(clampSplitSize(Number.NaN, dockBounds, 1000)).toBe(286)
    expect(clampSplitSize(900, dockBounds, 800)).toBe(576)
    // Compressed override allows clamping below bounds.minSize without jumping up.
    expect(clampSplitSize(60, dockBounds, 200, { minOverride: 34, maxOverride: 80 })).toBe(60)
    expect(clampSplitSize(20, dockBounds, 200, { minOverride: 34, maxOverride: 34 })).toBe(34)
    expect(clampSplitSize(120, dockBounds, 200, { minOverride: 34, maxOverride: 34 })).toBe(34)
  })

  it('persists and loads sizes safely with corrupt/missing/throwing storage fallback', () => {
    expect(loadSplitSize('ssis.pkg.outputDock', dockBounds)).toBe(286)
    localStorage.setItem('varia.split.ssis.pkg.outputDock', 'corrupt')
    expect(loadSplitSize('ssis.pkg.outputDock', dockBounds)).toBe(286)
    localStorage.setItem('varia.split.ssis.pkg.outputDock', '  ')
    expect(loadSplitSize('ssis.pkg.outputDock', dockBounds)).toBe(286)
    localStorage.setItem('varia.split.ssis.pkg.outputDock', '9999')
    expect(loadSplitSize('ssis.pkg.outputDock', dockBounds)).toBe(720)

    saveSplitSize('ssis.pkg.outputDock', 345.4, dockBounds)
    expect(localStorage.getItem('varia.split.ssis.pkg.outputDock')).toBe('345')
    saveSplitSize('ssis.pkg.outputDock', Number.POSITIVE_INFINITY, dockBounds)
    expect(localStorage.getItem('varia.split.ssis.pkg.outputDock')).toBe('345')

    const getSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('SecurityError') })
    const setSpy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError') })
    try {
      expect(loadSplitSize('ssis.pkg.outputDock', dockBounds)).toBe(286)
      expect(() => saveSplitSize('ssis.pkg.outputDock', 300, dockBounds)).not.toThrow()
    } finally {
      getSpy.mockRestore()
      setSpy.mockRestore()
    }
  })

  it('steps horizontal and vertical keys with edge polarity, Shift, Home, End, and overrides', () => {
    // Bottom dock: ArrowUp grows, ArrowDown shrinks; ArrowLeft/ArrowRight ignored.
    expect(splitSizeKey(286, 'ArrowUp', 'bottom', dockBounds, 1000)).toBe(298)
    expect(splitSizeKey(286, 'ArrowDown', 'bottom', dockBounds, 1000)).toBe(274)
    expect(splitSizeKey(286, 'ArrowUp', 'bottom', dockBounds, 1000, true)).toBe(310)
    expect(splitSizeKey(286, 'ArrowDown', 'bottom', dockBounds, 1000, true)).toBe(262)
    expect(splitSizeKey(286, 'ArrowLeft', 'bottom', dockBounds, 1000)).toBeUndefined()
    expect(splitSizeKey(286, 'ArrowRight', 'bottom', dockBounds, 1000)).toBeUndefined()

    // Top dock: ArrowDown grows, ArrowUp shrinks.
    expect(splitSizeKey(230, 'ArrowDown', 'top', dockBounds, 1000)).toBe(242)
    expect(splitSizeKey(230, 'ArrowUp', 'top', dockBounds, 1000)).toBe(218)
    expect(splitSizeKey(230, 'ArrowDown', 'top', dockBounds, 1000, true)).toBe(254)
    expect(splitSizeKey(230, 'ArrowUp', 'top', dockBounds, 1000, true)).toBe(206)

    // Vertical edge ignores ArrowUp/ArrowDown.
    expect(splitSizeKey(224, 'ArrowUp', 'left', dockBounds, 1000)).toBeUndefined()
    expect(splitSizeKey(224, 'ArrowDown', 'right', dockBounds, 1000)).toBeUndefined()

    // Home / End with overrides.
    expect(splitSizeKey(400, 'Home', 'bottom', dockBounds, 1000)).toBe(286)
    expect(splitSizeKey(400, 'Home', 'bottom', dockBounds, 1000, false, { homeAction: 'min', minOverride: 34 })).toBe(34)
    expect(splitSizeKey(400, 'End', 'bottom', dockBounds, 1000, false, { endToMax: true, maxOverride: 450 })).toBe(450)
    expect(splitSizeKey(400, 'End', 'bottom', dockBounds, 1000, false)).toBeUndefined()
    // Stepping when compressed to minOverride=34, maxOverride=34 stays at 34 (never jumps up to bounds.minSize=140).
    expect(splitSizeKey(34, 'ArrowDown', 'bottom', dockBounds, 200, false, { minOverride: 34, maxOverride: 34 })).toBe(34)
    expect(splitSizeKey(34, 'ArrowUp', 'bottom', dockBounds, 200, false, { minOverride: 34, maxOverride: 34 })).toBe(34)
  })
})

describe('paneDragMax and allocateFlexPanes 3-branch allocator', () => {
  const outputBounds: SplitSizeBounds = { defaultSize: 286, minSize: 140, maxSize: 720, minOtherSize: 160, maxShare: 0.72 }
  const viewerBounds: SplitSizeBounds = { defaultSize: 310, minSize: 160, maxSize: 760, minOtherSize: 160, maxShare: 0.72 }
  const trayBounds: SplitSizeBounds = { defaultSize: 158, minSize: 96, maxSize: 420, minOtherSize: 160, maxShare: 0.45 }

  it('paneDragMax guards unmeasured/non-positive containers and reserves overhead, primary, collapsed, and sibling minimums', () => {
    expect(paneDragMax(undefined, 80, 160, 30, 160, outputBounds)).toBe(720)
    expect(paneDragMax(0, 80, 160, 30, 160, outputBounds)).toBe(720)
    expect(paneDragMax(-100, 80, 160, 30, 160, outputBounds)).toBe(720)
    expect(paneDragMax(Number.NaN, 80, 160, 30, 160, outputBounds)).toBe(720)

    // container=800, overhead=80, primary=160, collapsed=30 -> budget=530; sibling min=160 -> max=370 (< share 576, < max 720).
    expect(paneDragMax(800, 80, 160, 30, 160, outputBounds)).toBe(370)
    // Tight budget floors at minFloor.
    expect(paneDragMax(400, 80, 160, 30, 160, outputBounds)).toBe(140)
    expect(paneDragMax(400, 80, 160, 30, 160, outputBounds, 34)).toBe(34)
  })

  it('Branch 1: hidden / unmeasured container guard returns individually clamped desiredSize without 34 px compression', () => {
    const panes: FlexPaneSpec[] = [
      { id: 'viewer', desiredSize: 310, bounds: viewerBounds },
      { id: 'output', desiredSize: 286, bounds: outputBounds },
      { id: 'tray', desiredSize: 158, bounds: trayBounds, collapsed: true, collapsedSize: 30 }
    ]
    for (const badSize of [undefined, 0, -20, Number.NaN]) {
      const alloc = allocateFlexPanes(badSize, 80, 160, panes)
      expect(alloc.viewer).toEqual({ id: 'viewer', size: 310, effectiveMin: 160, effectiveMax: 760, collapsed: false })
      expect(alloc.output).toEqual({ id: 'output', size: 286, effectiveMin: 140, effectiveMax: 720, collapsed: false })
      expect(alloc.tray).toEqual({ id: 'tray', size: 30, effectiveMin: 30, effectiveMax: 30, collapsed: true })
    }
  })

  it('Branch 2: short-viewport compression deducts collapsed height, compresses toward 34 px floor, avoids 0/0, and locks effectiveMax === size', () => {
    // container=500, overhead=80, primary=160, collapsed=30 -> budget=230 < sumMin (160 + 140 = 300).
    const panes: FlexPaneSpec[] = [
      { id: 'viewer', desiredSize: 400, bounds: viewerBounds },
      { id: 'output', desiredSize: 400, bounds: outputBounds },
      { id: 'tray', desiredSize: 158, bounds: trayBounds, collapsed: true, collapsedSize: 30 }
    ]
    const alloc = allocateFlexPanes(500, 80, 160, panes, { id: 'viewer', size: 500 }, ['viewer'])
    expect(alloc.tray).toEqual({ id: 'tray', size: 30, effectiveMin: 30, effectiveMax: 30, collapsed: true })
    // sumFloor = 68, budget - sumFloor = 162, sumMin - sumFloor = 232.
    // viewer: 34 + floor(126 * 162 / 232) = 34 + 87 = 121
    // output: 34 + floor(106 * 162 / 232) = 34 + 74 = 108
    expect(alloc.viewer).toEqual({ id: 'viewer', size: 121, effectiveMin: 121, effectiveMax: 121, collapsed: false })
    expect(alloc.output).toEqual({ id: 'output', size: 108, effectiveMin: 108, effectiveMax: 108, collapsed: false })
    expect(alloc.viewer.size + alloc.output.size).toBeLessThanOrEqual(230)
    expect(alloc.viewer.effectiveMin).toBeLessThanOrEqual(alloc.viewer.size)
    expect(alloc.viewer.size).toBe(alloc.viewer.effectiveMax)

    // Extreme short viewport where budget < sumFloor saturates cleanly at 34 px floor.
    const tiny = allocateFlexPanes(250, 80, 160, panes)
    expect(tiny.viewer).toEqual({ id: 'viewer', size: 34, effectiveMin: 34, effectiveMax: 34, collapsed: false })
    expect(tiny.output).toEqual({ id: 'output', size: 34, effectiveMin: 34, effectiveMax: 34, collapsed: false })

    // Zero division safety when all panes already have minSize <= 34.
    const miniBounds: SplitSizeBounds = { defaultSize: 30, minSize: 24, maxSize: 120, minOtherSize: 100 }
    const noNaN = allocateFlexPanes(110, 0, 100, [{ id: 'a', desiredSize: 40, bounds: miniBounds }])
    expect(noNaN.a).toEqual({ id: 'a', size: 24, effectiveMin: 24, effectiveMax: 24, collapsed: false })
  })

  it('Branch 3: handles fit regime, constrained priorityIds zero-snapback, monotonic keyboard growth, sibling restore on close, and non-inverted maxShare', () => {
    // Fit regime: container=1100, overhead=80, primary=160, collapsed=30 -> budget=830 >= 310+286=596.
    const twoOpen: FlexPaneSpec[] = [
      { id: 'viewer', desiredSize: 310, bounds: viewerBounds },
      { id: 'output', desiredSize: 286, bounds: outputBounds },
      { id: 'tray', desiredSize: 158, bounds: trayBounds, collapsed: true, collapsedSize: 30 }
    ]
    const fit = allocateFlexPanes(1100, 80, 160, twoOpen)
    expect(fit.viewer.size).toBe(310)
    expect(fit.output.size).toBe(286)
    expect(fit.tray.size).toBe(30)
    expect(fit.viewer.effectiveMin).toBe(160)
    expect(fit.viewer.effectiveMax).toBe(690) // min(760, floor(1100*0.72)=792, 830-140=690)
    expect(fit.output.effectiveMax).toBe(670) // min(720, floor(1100*0.72)=792, 830-160=670)

    // Constrained regime: container=770, overhead=80, primary=160, collapsed=30 -> budget=500 < 596.
    // Dragging `output` up to 320 claims slack from `viewer` (viewer drops to 180 >= 160).
    const duringDrag = allocateFlexPanes(770, 80, 160, twoOpen, { id: 'output', size: 320 }, ['output', 'viewer'])
    expect(duringDrag.output.size).toBe(320)
    expect(duringDrag.viewer.size).toBe(180)
    expect(duringDrag.output.size + duringDrag.viewer.size).toBe(500)

    // Pointerup clears activeDrag and updates output desiredSize=320 with priorityIds=['output', 'viewer'] -> ZERO snap-back!
    const afterCommit: FlexPaneSpec[] = [
      { id: 'viewer', desiredSize: 310, bounds: viewerBounds },
      { id: 'output', desiredSize: 320, bounds: outputBounds },
      { id: 'tray', desiredSize: 158, bounds: trayBounds, collapsed: true, collapsedSize: 30 }
    ]
    const committed = allocateFlexPanes(770, 80, 160, afterCommit, undefined, ['output', 'viewer'])
    expect(committed.output.size).toBe(320)
    expect(committed.viewer.size).toBe(180)

    // Monotonic ArrowUp (+12) on `viewer` (currently 180) promotes viewer to front of priorityIds and grows monotonically.
    const nextViewerStep = splitSizeKey(
      committed.viewer.size,
      'ArrowUp',
      'bottom',
      viewerBounds,
      770,
      false,
      { minOverride: committed.viewer.effectiveMin, maxOverride: committed.viewer.effectiveMax }
    )!
    expect(nextViewerStep).toBe(192)
    const afterKey = allocateFlexPanes(
      770, 80, 160,
      [
        { id: 'viewer', desiredSize: nextViewerStep, bounds: viewerBounds },
        { id: 'output', desiredSize: 320, bounds: outputBounds },
        { id: 'tray', desiredSize: 158, bounds: trayBounds, collapsed: true, collapsedSize: 30 }
      ],
      undefined,
      ['viewer', 'output']
    )
    expect(afterKey.viewer.size).toBe(192)
    expect(afterKey.output.size).toBe(308)

    // Closing prioritized `output` restores `viewer` back to its persisted 310 desiredSize automatically.
    const afterClose = allocateFlexPanes(
      770, 80, 160,
      [
        { id: 'viewer', desiredSize: 310, bounds: viewerBounds },
        { id: 'tray', desiredSize: 158, bounds: trayBounds, collapsed: true, collapsedSize: 30 }
      ],
      undefined,
      ['output', 'viewer']
    )
    expect(afterClose.viewer.size).toBe(310)

    // Proportional slack sharing among multiple non-prioritized siblings strictly within [minSize, clampedDesired].
    const threeOpen: FlexPaneSpec[] = [
      { id: 'viewer', desiredSize: 310, bounds: viewerBounds },
      { id: 'output', desiredSize: 286, bounds: outputBounds },
      { id: 'tray', desiredSize: 200, bounds: trayBounds }
    ]
    // container=840, overhead=80, primary=160 -> budget=600, sumMin=396, sumDesired=796.
    const proportional = allocateFlexPanes(840, 80, 160, threeOpen)
    expect(proportional.viewer.size + proportional.output.size + proportional.tray.size).toBeLessThanOrEqual(600)
    expect(proportional.viewer.size).toBeGreaterThanOrEqual(160)
    expect(proportional.viewer.size).toBeLessThanOrEqual(310)
    expect(proportional.output.size).toBeGreaterThanOrEqual(140)
    expect(proportional.output.size).toBeLessThanOrEqual(286)
    expect(proportional.tray.size).toBeGreaterThanOrEqual(96)
    expect(proportional.tray.size).toBeLessThanOrEqual(200)

    // Non-inverted interval when maxShareCap < minSize (container=400 * 0.2 = 80 < minSize 140).
    const narrowShare: SplitSizeBounds = { defaultSize: 200, minSize: 140, maxSize: 400, minOtherSize: 160, maxShare: 0.2 }
    const shareCheck = allocateFlexPanes(400, 0, 160, [{ id: 'a', desiredSize: 200, bounds: narrowShare }])
    expect(shareCheck.a).toEqual({ id: 'a', size: 140, effectiveMin: 140, effectiveMax: 140, collapsed: false })
  })

  it('coordinates dual horizontal side rails (left + right) preserving minPrimarySize', () => {
    const leftBounds: SplitSizeBounds = { defaultSize: 224, minSize: 168, maxSize: 420, minOtherSize: 280, maxShare: 0.4 }
    const rightBounds: SplitSizeBounds = { defaultSize: 410, minSize: 280, maxSize: 680, minOtherSize: 280, maxShare: 0.55 }
    const rails: FlexPaneSpec[] = [
      { id: 'toolbox', desiredSize: 224, bounds: leftBounds },
      { id: 'portability', desiredSize: 410, bounds: rightBounds }
    ]
    // containerWidth=820, overhead=0, minPrimary=280 -> budget=540 < 634.
    const alloc = allocateFlexPanes(820, 0, 280, rails, { id: 'toolbox', size: 260 }, ['toolbox'])
    expect(alloc.toolbox.size).toBe(260)
    expect(alloc.portability.size).toBe(280)
    expect(820 - alloc.toolbox.size - alloc.portability.size).toBeGreaterThanOrEqual(280)
  })
})

describe('SplitSash horizontal orientation and popout rAF cleanup', () => {
  it('drags vertically via clientY for bottom and top edges and handles horizontal keyboard keys', () => {
    const onBottomCommit = vi.fn()
    const bottomView = mountWithRender(createElement(SplitSash, {
      side: 'bottom',
      label: 'Resize bottom dock',
      value: 286,
      bounds: dockBounds,
      containerSize: 900,
      endToMax: true,
      onCommit: onBottomCommit
    }))
    const bottomSash = bottomView.host.querySelector<HTMLElement>('.varia-sash')!
    expect(bottomSash.getAttribute('role')).toBe('separator')
    expect(bottomSash.getAttribute('aria-orientation')).toBe('horizontal')
    expect(bottomSash.getAttribute('data-orientation')).toBe('horizontal')
    expect(bottomSash.getAttribute('aria-valuemin')).toBe('140')
    expect(bottomSash.getAttribute('aria-valuemax')).toBe('648') // floor(900 * 0.72)
    expect(bottomSash.getAttribute('aria-valuenow')).toBe('286')
    expect(bottomSash.getAttribute('title')).toBe('Drag to resize · Double-click to reset (286 px)')

    // Bottom edge: dragging pointer UP (clientY decreases by 50) grows dock by +50 -> 336.
    bottomSash.setPointerCapture = vi.fn()
    act(() => {
      bottomSash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 1, clientY: 500, bubbles: true }))
      bottomSash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientY: 450, bubbles: true }))
      bottomSash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 1, clientY: 450, bubbles: true }))
    })
    expect(onBottomCommit).toHaveBeenCalledWith(336)

    // Keyboard: ArrowUp (+12), Shift+ArrowUp (+24), ArrowDown (-12), Shift+ArrowDown (-24), End (648), ArrowLeft ignored.
    onBottomCommit.mockClear()
    act(() => {
      bottomSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
      bottomSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }))
      bottomSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', shiftKey: true, bubbles: true }))
    })
    expect(onBottomCommit).not.toHaveBeenCalled()

    act(() => { bottomSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })) })
    expect(onBottomCommit).toHaveBeenLastCalledWith(298)
    act(() => { bottomSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true })) })
    expect(onBottomCommit).toHaveBeenLastCalledWith(310)
    act(() => { bottomSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true })) })
    expect(onBottomCommit).toHaveBeenLastCalledWith(262)
    act(() => { bottomSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
    expect(onBottomCommit).toHaveBeenLastCalledWith(648)

    // Top edge: dragging pointer DOWN (clientY increases by 40) grows top dock by +40 -> 270.
    const onTopCommit = vi.fn()
    const topView = mountWithRender(createElement(SplitSash, {
      side: 'top',
      label: 'Resize top canvas preview',
      value: 230,
      bounds: { defaultSize: 230, minSize: 140, maxSize: 520, minOtherSize: 160, maxShare: 0.55 },
      containerSize: 900,
      onCommit: onTopCommit
    }))
    const topSash = topView.host.querySelector<HTMLElement>('.varia-sash')!
    topSash.setPointerCapture = vi.fn()
    act(() => {
      topSash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 2, clientY: 230, bubbles: true }))
      topSash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 2, clientY: 270, bubbles: true }))
      topSash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 2, clientY: 270, bubbles: true }))
    })
    expect(onTopCommit).toHaveBeenCalledWith(270)

    // Live getContainerSize measurement on pointerdown when effectiveMax is omitted.
    let liveHeight = 500
    const onLiveCommit = vi.fn()
    const liveView = mountWithRender(createElement(SplitSash, {
      side: 'bottom',
      label: 'Resize live dock',
      value: 200,
      bounds: dockBounds,
      containerSize: 900,
      getContainerSize: () => liveHeight,
      onCommit: onLiveCommit
    }))
    const liveSash = liveView.host.querySelector<HTMLElement>('.varia-sash')!
    liveSash.setPointerCapture = vi.fn()
    act(() => {
      liveSash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 4, clientY: 500, bubbles: true }))
      liveSash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 4, clientY: 100, bubbles: true }))
      liveSash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 4, clientY: 100, bubbles: true }))
    })
    // liveHeight=500 -> dynamic max = min(720, 500-160=340, floor(500*0.72)=360) = 340.
    expect(onLiveCommit).toHaveBeenCalledWith(340)
  })

  it('uses popout windowOf rAF and cancels pending animation frames cleanly on unmount', () => {
    const { childDoc, queuedFrames, requestAnimationFrame, cancelAnimationFrame } = makeFakeChildWindow()
    const onDragPreview = vi.fn()
    const onCommit = vi.fn()
    const view = mountWithRender(
      createElement(SplitSash, {
        side: 'bottom',
        label: 'Resize popout dock',
        value: 286,
        bounds: dockBounds,
        containerSize: 900,
        onDragPreview,
        onCommit
      }),
      childDoc.body
    )
    const sash = view.host.querySelector<HTMLElement>('.varia-sash')!
    sash.setPointerCapture = vi.fn()

    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 7, clientY: 400, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, clientY: 380, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, clientY: 360, bubbles: true }))
    })
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1)
    expect(queuedFrames.size).toBe(1)
    expect(onDragPreview).toHaveBeenLastCalledWith(306)

    // Unmounting mid-drag cancels the child window's pending rAF and clears preview without throwing or committing.
    view.unmount()
    expect(cancelAnimationFrame).toHaveBeenCalledTimes(1)
    expect(queuedFrames.size).toBe(0)
    expect(onDragPreview).toHaveBeenLastCalledWith(undefined)
    expect(onCommit).not.toHaveBeenCalled()
  })

  it('invokes updated onCommit/onSizeChange after mid-drag rerender and suppresses zero-delta/locked-bounds preview churn', () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
    const onDragPreview = vi.fn()
    const firstCommit = vi.fn()
    const updatedCommit = vi.fn()

    // 1. Cross-axis jitter (clientX moves, clientY unchanged) fires neither onDragPreview, rAF, nor onCommit.
    const view = mountWithRender(createElement(ResizableDock, makeDockProps({
      size: 280,
      effectiveMin: 140,
      effectiveMax: 420,
      onDragPreview,
      onSizeChange: firstCommit
    })))
    const sash = view.host.querySelector<HTMLElement>('.varia-sash')!
    sash.setPointerCapture = vi.fn()
    rafSpy.mockClear()

    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 20, clientX: 100, clientY: 500, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 20, clientX: 140, clientY: 500, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 20, clientX: 140, clientY: 500, bubbles: true }))
    })
    expect(onDragPreview).not.toHaveBeenCalled()
    expect(rafSpy).not.toHaveBeenCalled()
    expect(firstCommit).not.toHaveBeenCalled()

    // 2. Dragging away, rerendering with a new onSizeChange closure mid-drag, then releasing invokes the latest callback.
    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 21, clientY: 500, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 21, clientY: 440, bubbles: true }))
    })
    expect(onDragPreview).toHaveBeenLastCalledWith(340)
    view.rerender(createElement(ResizableDock, makeDockProps({
      size: 340,
      effectiveMin: 140,
      effectiveMax: 420,
      onDragPreview,
      onSizeChange: updatedCommit
    })))
    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 21, clientY: 440, bubbles: true }))
    })
    expect(firstCommit).not.toHaveBeenCalled()
    expect(updatedCommit).toHaveBeenCalledTimes(1)
    expect(updatedCommit).toHaveBeenCalledWith(340)

    // 3. Dragging away and returning back to startSize still previews startSize cleanly without committing.
    const queued: FrameRequestCallback[] = []
    let nextRafId = 1
    rafSpy.mockImplementation(cb => { queued.push(cb); return nextRafId++ })
    onDragPreview.mockClear()
    updatedCommit.mockClear()
    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 22, clientY: 500, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 22, clientY: 460, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 22, clientY: 500, bubbles: true }))
    })
    expect(onDragPreview).toHaveBeenLastCalledWith(380)
    act(() => { queued.shift()?.(16) })
    expect(onDragPreview).toHaveBeenLastCalledWith(340)
    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 22, clientY: 500, bubbles: true }))
    })
    expect(onDragPreview).toHaveBeenLastCalledWith(undefined)
    expect(updatedCommit).not.toHaveBeenCalled()

    // 4. Locked compressed [34, 34] drag attempt fires neither onDragPreview, rAF, nor onSizeChange.
    onDragPreview.mockClear()
    updatedCommit.mockClear()
    rafSpy.mockClear()
    view.rerender(createElement(ResizableDock, makeDockProps({
      size: 34,
      effectiveMin: 34,
      effectiveMax: 34,
      onDragPreview,
      onSizeChange: updatedCommit
    })))
    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 23, clientY: 300, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 23, clientY: 220, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 23, clientY: 380, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 23, clientY: 380, bubbles: true }))
    })
    expect(onDragPreview).not.toHaveBeenCalled()
    expect(rafSpy).not.toHaveBeenCalled()
    expect(updatedCommit).not.toHaveBeenCalled()
  })
})

describe('ResizableDock component', () => {
  it('renders a Fragment with correct sash order for bottom/top, semantic tag, .varia-split-dock class, ARIA, and data-* attributes', () => {
    const bottomView = mountWithRender(createElement(ResizableDock, makeDockProps({
      side: 'bottom',
      as: 'section',
      id: 'exec-dock',
      className: 'ssis-exec-output-dock',
      role: 'region',
      'aria-label': 'Execution output',
      'data-testid': 'output-dock'
    })))
    expect([...bottomView.host.children].map(el => el.tagName)).toEqual(['DIV', 'SECTION'])
    expect(bottomView.host.children[0].className).toBe('varia-sash')
    expect(bottomView.host.children[0].getAttribute('aria-orientation')).toBe('horizontal')
    const dockEl = bottomView.host.children[1] as HTMLElement
    expect(dockEl.id).toBe('exec-dock')
    expect(dockEl.className).toBe('varia-split-dock ssis-exec-output-dock')
    expect(dockEl.getAttribute('role')).toBe('region')
    expect(dockEl.getAttribute('aria-label')).toBe('Execution output')
    expect(dockEl.getAttribute('data-testid')).toBe('output-dock')
    expect(dockEl.style.height).toBe('286px')

    const topView = mountWithRender(createElement(ResizableDock, makeDockProps({
      side: 'top',
      as: 'aside',
      className: 'ssis-diff-canvas-section'
    })))
    expect([...topView.host.children].map(el => el.tagName)).toEqual(['ASIDE', 'DIV'])
    expect(topView.host.children[0].className).toBe('varia-split-dock ssis-diff-canvas-section')
    expect(topView.host.children[1].className).toBe('varia-sash')
  })

  it('controlled mode renders compressed sizes directly with zero observeResize, zero local re-clamping, and zero localStorage access', () => {
    const roCtor = vi.fn()
    class SpyResizeObserver {
      constructor() { roCtor() }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', SpyResizeObserver)
    localStorage.setItem('varia.split.ssis.pkg.outputDock', '400')
    const getItemSpy = vi.spyOn(localStorage, 'getItem')
    const setItemSpy = vi.spyOn(localStorage, 'setItem')

    const onDragPreview = vi.fn()
    const onSizeChange = vi.fn()
    const onSizeReset = vi.fn()
    const { host, rerender } = mountWithRender(createElement(ResizableDock, makeDockProps({
      storageKey: 'ssis.pkg.outputDock',
      size: 34,
      effectiveMin: 34,
      effectiveMax: 34,
      onDragPreview,
      onSizeChange,
      onSizeReset
    })))
    const dock = host.querySelector<HTMLElement>('.varia-split-dock')!
    const sash = host.querySelector<HTMLElement>('.varia-sash')!

    // Compressed 34 px renders directly (never clamped up to bounds.minSize = 140), zero ResizeObserver, zero localStorage reads.
    expect(dock.style.height).toBe('34px')
    expect(sash.getAttribute('aria-valuemin')).toBe('34')
    expect(sash.getAttribute('aria-valuemax')).toBe('34')
    expect(sash.getAttribute('aria-valuenow')).toBe('34')
    expect(roCtor).not.toHaveBeenCalled()
    expect(getItemSpy).not.toHaveBeenCalled()

    // Stepping smaller or larger while locked at [34, 34] never jumps upward to 140 or commits.
    act(() => {
      sash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      sash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    })
    expect(onSizeChange).not.toHaveBeenCalled()

    // Normal controlled range forwards drag previews, commit, and reset cleanly without mutating localStorage.
    rerender(createElement(ResizableDock, makeDockProps({
      storageKey: 'ssis.pkg.outputDock',
      size: 280,
      effectiveMin: 140,
      effectiveMax: 420,
      onDragPreview,
      onSizeChange,
      onSizeReset
    })))
    expect(dock.style.height).toBe('280px')
    expect(sash.getAttribute('aria-valuemax')).toBe('420')
    sash.setPointerCapture = vi.fn()
    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 3, clientY: 500, bubbles: true }))
      sash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 3, clientY: 440, bubbles: true }))
    })
    expect(onDragPreview).toHaveBeenLastCalledWith(340)
    // Controlled mode does NOT maintain local dragSize state — height stays driven solely by `size` prop.
    expect(dock.style.height).toBe('280px')
    act(() => {
      sash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 3, clientY: 440, bubbles: true }))
    })
    expect(onDragPreview).toHaveBeenLastCalledWith(undefined)
    expect(onSizeChange).toHaveBeenCalledWith(340)

    act(() => { sash.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(onSizeReset).toHaveBeenCalledTimes(1)
    expect(setItemSpy).not.toHaveBeenCalled()
    expect(localStorage.getItem('varia.split.ssis.pkg.outputDock')).toBe('400')
  })

  it('self-persisted mode observes containerRef or parentElement in popouts, persists to localStorage, and resets on double-click/Home', () => {
    const { childDoc, resizeObservers } = makeFakeChildWindow()
    const wrapper = childDoc.createElement('div')
    Object.defineProperty(wrapper, 'clientHeight', { configurable: true, value: 600 })
    childDoc.body.append(wrapper)
    const containerRef = createRef<HTMLElement>()
    containerRef.current = wrapper

    localStorage.setItem('varia.split.ssis.connTray', '450')
    const view = mountWithRender(
      createElement(ResizableDock, makeDockProps({
        storageKey: 'ssis.connTray',
        containerRef,
        defaultSize: 158,
        minSize: 96,
        maxSize: 420,
        minOtherSize: 160,
        maxShare: 0.45
      })),
      wrapper
    )

    // Child window ResizeObserver observed containerRef; 600 * 0.45 = 270 dynamic max.
    expect(resizeObservers.some(ro => ro.observed.includes(wrapper))).toBe(true)
    const dock = view.host.querySelector<HTMLElement>('.varia-split-dock')!
    const sash = view.host.querySelector<HTMLElement>('.varia-sash')!
    expect(sash.getAttribute('aria-valuemax')).toBe('270')
    expect(dock.style.height).toBe('270px')
    // Pinned ArrowUp does not overwrite persisted 450.
    act(() => { sash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })) })
    expect(localStorage.getItem('varia.split.ssis.connTray')).toBe('450')

    // Growing container restores clamped persisted 420.
    Object.defineProperty(wrapper, 'clientHeight', { configurable: true, value: 1200 })
    act(() => { resizeObservers.forEach(ro => ro.trigger()) })
    expect(dock.style.height).toBe('420px')

    // Keyboard resize persists to localStorage.
    act(() => { sash.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true })) })
    expect(dock.style.height).toBe('396px')
    expect(localStorage.getItem('varia.split.ssis.connTray')).toBe('396')

    // Double-click resets to defaultSize (158) and persists.
    act(() => { sash.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })) })
    expect(dock.style.height).toBe('158px')
    expect(localStorage.getItem('varia.split.ssis.connTray')).toBe('158')

    // Fallback to parentElement when containerRef is omitted, plus corrupt storage fallback and Home reset.
    localStorage.setItem('varia.split.ssis.fallbackDock', 'not-a-number')
    const parentHost = childDoc.createElement('div')
    Object.defineProperty(parentHost, 'clientHeight', { configurable: true, value: 500 })
    childDoc.body.append(parentHost)
    const fallbackView = mountWithRender(
      createElement(ResizableDock, makeDockProps({
        storageKey: 'ssis.fallbackDock',
        defaultSize: 200,
        minSize: 100,
        maxSize: 500,
        minOtherSize: 160
      })),
      parentHost
    )
    const fallbackDock = fallbackView.host.querySelector<HTMLElement>('.varia-split-dock')!
    const fallbackSash = fallbackView.host.querySelector<HTMLElement>('.varia-sash')!
    expect(resizeObservers.some(ro => ro.observed.includes(fallbackView.host))).toBe(true)
    expect(fallbackDock.style.height).toBe('200px')
    fallbackSash.setPointerCapture = vi.fn()
    act(() => {
      fallbackSash.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 12, clientY: 300, bubbles: true }))
      fallbackSash.dispatchEvent(new PointerEvent('pointermove', { pointerId: 12, clientY: 250, bubbles: true }))
      fallbackSash.dispatchEvent(new PointerEvent('pointerup', { button: 0, pointerId: 12, clientY: 250, bubbles: true }))
    })
    expect(fallbackDock.style.height).toBe('250px')
    expect(localStorage.getItem('varia.split.ssis.fallbackDock')).toBe('250')
    act(() => { fallbackSash.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })) })
    expect(fallbackDock.style.height).toBe('200px')
    expect(localStorage.getItem('varia.split.ssis.fallbackDock')).toBe('200')
  })

  it('collapsed mode hides SplitSash, omits inline height, preserves dock DOM node identity, and never mutates localStorage', () => {
    localStorage.setItem('varia.split.ssis.connTray', '240')
    const setItemSpy = vi.spyOn(localStorage, 'setItem')
    const { host, rerender } = mountWithRender(createElement(ResizableDock, makeDockProps({
      storageKey: 'ssis.connTray',
      defaultSize: 158,
      minSize: 96,
      maxSize: 420,
      minOtherSize: 160,
      collapsed: false
    })))
    const initialDock = host.querySelector<HTMLElement>('.varia-split-dock')!
    expect(host.querySelector('.varia-sash')).not.toBeNull()
    expect(initialDock.style.height).toBe('240px')

    // Collapse: sash hidden, inline height omitted, same DOM node, zero localStorage writes.
    rerender(createElement(ResizableDock, makeDockProps({
      storageKey: 'ssis.connTray',
      defaultSize: 158,
      minSize: 96,
      maxSize: 420,
      minOtherSize: 160,
      collapsed: true
    })))
    expect(host.querySelector('.varia-sash')).toBeNull()
    expect(host.querySelector<HTMLElement>('.varia-split-dock')).toBe(initialDock)
    expect(initialDock.style.height).toBe('')
    expect(setItemSpy).not.toHaveBeenCalled()
    expect(localStorage.getItem('varia.split.ssis.connTray')).toBe('240')

    // Expand: sash returns, persisted 240 px height restored, same DOM node.
    rerender(createElement(ResizableDock, makeDockProps({
      storageKey: 'ssis.connTray',
      defaultSize: 158,
      minSize: 96,
      maxSize: 420,
      minOtherSize: 160,
      collapsed: false
    })))
    expect(host.querySelector('.varia-sash')).not.toBeNull()
    expect(host.querySelector<HTMLElement>('.varia-split-dock')).toBe(initialDock)
    expect(initialDock.style.height).toBe('240px')
    expect(setItemSpy).not.toHaveBeenCalled()
  })

  it('Data Flow minimum body height (260 px) shrinks Data Viewers and Output to keep a usable diagram at 1440x900 (UI-217)', () => {
    const viewerBounds: SplitSizeBounds = { defaultSize: 310, minSize: 160, maxSize: 760, minOtherSize: 160, maxShare: 0.72 }
    const outputBounds: SplitSizeBounds = { defaultSize: 286, minSize: 140, maxSize: 720, minOtherSize: 160, maxShare: 0.72 }
    const trayBounds: SplitSizeBounds = { defaultSize: 158, minSize: 96, maxSize: 420, minOtherSize: 160, maxShare: 0.45 }
    const panes: FlexPaneSpec[] = [
      { id: 'dataViewer', desiredSize: 310, bounds: viewerBounds },
      { id: 'outputDock', desiredSize: 286, bounds: outputBounds },
      { id: 'connTray', desiredSize: 158, bounds: trayBounds, collapsed: true, collapsedSize: 30 }
    ]
    // 1440x900 window -> designer height ~740 px, headers + 2 sashes = 78 px, collapsed connTray = 30 px.
    const containerHeight = 740
    const overhead = 78
    const alloc = allocateFlexPanes(containerHeight, overhead, 260, panes)
    expect(alloc.dataViewer.size).toBeGreaterThanOrEqual(viewerBounds.minSize)
    expect(alloc.outputDock.size).toBeGreaterThanOrEqual(outputBounds.minSize)
    expect(alloc.dataViewer.size).toBeLessThan(viewerBounds.defaultSize)
    const remainingBody = containerHeight - overhead - alloc.connTray.size - alloc.dataViewer.size - alloc.outputDock.size
    expect(remainingBody).toBeGreaterThanOrEqual(260)
    // Subtracting the 34 px Data Flow toolbar still leaves at least 226 px for the diagram.
    expect(remainingBody - 34).toBeGreaterThanOrEqual(226)
  })

  it('gives the docks their own minimums before the Data Flow its extra height in a low window', () => {
    const dock = (id: string, minSize: number, more: { readonly collapsed?: boolean; readonly collapsedSize?: number } = {}) => ({ id, open: true, size: 300, collapsed: false, collapsedSize: 0, storageKey: id, setSize: () => {}, bounds: { defaultSize: 300, minSize, maxSize: 760, minOtherSize: 160 }, ...more })
    const panes = [dock('dataViewer', 160), dock('outputDock', 140), dock('connTray', 96, { collapsed: true, collapsedSize: 30 })]
    const at = (height: number) => minPrimaryBesidePanes(height, 78, 260, 160, panes)
    expect([740, 668, 600, 568, 400].map(at)).toEqual([260, 260, 192, 160, 160])
    const height = 600, sizes = allocateFlexPanes(height, 78, at(height), panes.map(pane => ({ id: pane.id, desiredSize: pane.size, bounds: pane.bounds, collapsed: pane.collapsed, collapsedSize: pane.collapsedSize })))
    expect([sizes.dataViewer.size, sizes.outputDock.size]).toEqual([160, 140])
    // A closed dock needs no room, and before the first measurement nothing is known to be short.
    expect(minPrimaryBesidePanes(600, 78, 260, 160, panes.map(pane => ({ ...pane, open: false })))).toBe(260)
    expect(minPrimaryBesidePanes(undefined, 78, 260, 160, panes)).toBe(260)
  })
})
