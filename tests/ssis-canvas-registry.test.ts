// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { windows } from '../src/renderer/src/core/windows'
import {
  activateSsisCanvasController,
  getSsisCanvasController,
  hasSsisDataViewerFindHandler,
  registerSsisCanvasController,
  registerSsisDataViewerFindHandler,
  triggerSsisDataViewerFind,
  type SsisCanvasCommandHandler
} from '../src/renderer/src/ssis-studio/canvas/canvas-registry'
import Minimap, { type MinimapCameraSource } from '../src/renderer/src/ssis-studio/canvas/Minimap'
import type { SsisCanvasColors } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function makeController(packageId: string): SsisCanvasCommandHandler {
  return {
    packageId,
    undo: vi.fn(),
    redo: vi.fn(),
    save: vi.fn(),
    deleteSelection: vi.fn(),
    selectAll: vi.fn(),
    zoomFit: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    autoLayout: vi.fn(),
    renameSelected: vi.fn(),
    toggleDisable: vi.fn(),
    toggleCollapse: vi.fn(),
    setConstraintValue: vi.fn(),
    toggleConstraintLogicalAnd: vi.fn(),
    openEventHandlers: vi.fn()
  }
}

describe('ssis-canvas-registry cross-realm focus, explicit packageId isolation, and per-window Data Viewer find', () => {
  it('resolves focused controllers across a child popout Window realm via windows.activeElement() + isElement()', async () => {
    const pkgMain = makeController('pkg-main')
    const pkgPopout = makeController('pkg-popout')
    const dfPopout = makeController('pkg-popout::df')
    cleanups.push(registerSsisCanvasController(pkgMain, { activate: true }))
    cleanups.push(registerSsisCanvasController(pkgPopout))
    cleanups.push(registerSsisCanvasController(dfPopout))

    const popout = new HappyWindow()
    const popoutWin = popout as unknown as Window
    cleanups.push(() => { void popout.happyDOM.close() })

    const pkgHost = popoutWin.document.createElement('div')
    pkgHost.setAttribute('data-ssis-package-id', 'pkg-popout')
    const dfHost = popoutWin.document.createElement('div')
    dfHost.setAttribute('data-ssis-controller-id', 'pkg-popout::df')
    const focusable = popoutWin.document.createElement('button')
    dfHost.append(focusable)
    pkgHost.append(dfHost)
    popoutWin.document.body.append(pkgHost)

    // True cross-realm element (distinct prototype where `el instanceof Element` is false, as in Electron about:blank popouts).
    const crossRealmEl = {
      nodeType: 1,
      focus: () => {},
      closest: (selector: string) => {
        if (selector === '[data-ssis-controller-id]') return dfHost
        if (selector === '[data-ssis-package-id]') return pkgHost
        return null
      }
    } as unknown as Element
    expect(crossRealmEl instanceof Element).toBe(false)
    vi.spyOn(windows, 'activeElement').mockReturnValue(crossRealmEl)
    expect(getSsisCanvasController()).toBe(dfPopout)

    // Also verify real child-document DOM elements inside popoutWin resolve cleanly.
    vi.spyOn(windows, 'activeElement').mockReturnValue(focusable)
    expect(getSsisCanvasController()).toBe(dfPopout)

    // Focusing an element inside pkgHost (outside dfHost) resolves the package controller.
    const pkgButton = popoutWin.document.createElement('button')
    pkgHost.append(pkgButton)
    vi.spyOn(windows, 'activeElement').mockReturnValue(pkgButton)
    expect(getSsisCanvasController()).toBe(pkgPopout)
  })

  it('never falls back to activeController when an explicit unknown packageId is requested', () => {
    const pkgA = makeController('pkg-a')
    cleanups.push(registerSsisCanvasController(pkgA, { activate: true }))
    activateSsisCanvasController('pkg-a')

    expect(getSsisCanvasController('pkg-a')).toBe(pkgA)
    expect(getSsisCanvasController('pkg-nonexistent')).toBeUndefined()
  })

  it('does not offer Find for a hidden or detached viewer behind the solution overview (UI-771)', () => {
    const panel = document.createElement('div')
    const grid = document.createElement('div')
    panel.append(grid)
    document.body.append(panel)
    const find = vi.fn()
    cleanups.push(registerSsisDataViewerFindHandler(find, { packageId: 'pkg', element: grid }), () => panel.remove())
    expect(hasSsisDataViewerFindHandler()).toBe(true)
    panel.hidden = true
    expect(hasSsisDataViewerFindHandler()).toBe(false)
    triggerSsisDataViewerFind()
    panel.hidden = false
    triggerSsisDataViewerFind()
    grid.remove()
    expect(hasSsisDataViewerFindHandler()).toBe(false)
    expect(find).toHaveBeenCalledTimes(1)
  })

  it('keys DataViewerFindHandler per (packageId, window) so popout and Main packages never clobber each other', async () => {
    const popout = new HappyWindow()
    const popoutWin = popout as unknown as Window
    cleanups.push(() => { void popout.happyDOM.close() })

    const mainPkgEl = document.createElement('div')
    mainPkgEl.setAttribute('data-ssis-package-id', 'pkg-main')
    const mainBtn = document.createElement('button')
    mainPkgEl.append(mainBtn)
    document.body.append(mainPkgEl)

    const popoutPkgEl = popoutWin.document.createElement('div')
    popoutPkgEl.setAttribute('data-ssis-package-id', 'pkg-popout')
    const popoutBtn = popoutWin.document.createElement('button')
    popoutPkgEl.append(popoutBtn)
    popoutWin.document.body.append(popoutPkgEl)

    const findMain = vi.fn()
    const findPopout = vi.fn()
    cleanups.push(registerSsisDataViewerFindHandler(findMain, { packageId: 'pkg-main', element: mainPkgEl }))
    cleanups.push(registerSsisDataViewerFindHandler(findPopout, { packageId: 'pkg-popout', element: popoutPkgEl }))

    // When focus is inside the popout package, Ctrl+F triggers ONLY the popout package's Data Viewer find.
    vi.spyOn(windows, 'active').mockReturnValue(popoutWin)
    vi.spyOn(windows, 'activeElement').mockReturnValue(popoutBtn)
    triggerSsisDataViewerFind()
    expect(findPopout).toHaveBeenCalledTimes(1)
    expect(findMain).not.toHaveBeenCalled()

    // Explicit packageId routes strictly to that package without hitting the other window.
    triggerSsisDataViewerFind('pkg-main')
    expect(findMain).toHaveBeenCalledTimes(1)
    expect(findPopout).toHaveBeenCalledTimes(1)

    // When focus moves back to Main Window's package, Ctrl+F triggers Main's handler.
    vi.spyOn(windows, 'active').mockReturnValue(window)
    vi.spyOn(windows, 'activeElement').mockReturnValue(mainBtn)
    triggerSsisDataViewerFind()
    expect(findMain).toHaveBeenCalledTimes(2)
    expect(findPopout).toHaveBeenCalledTimes(1)

    // Deduplication after DOM popout adoption uses dynamic entryWindow(existing) so re-registering replaces the adopted entry.
    const adoptedEl = document.createElement('div')
    document.body.append(adoptedEl)
    const oldHandler = vi.fn()
    const newHandler = vi.fn()
    const offOld = registerSsisDataViewerFindHandler(oldHandler, { packageId: 'pkg-adopt', element: adoptedEl })
    popoutWin.document.body.append(adoptedEl)
    const offNew = registerSsisDataViewerFindHandler(newHandler, { packageId: 'pkg-adopt', element: adoptedEl })
    cleanups.push(offOld, offNew)

    vi.spyOn(windows, 'active').mockReturnValue(popoutWin)
    triggerSsisDataViewerFind('pkg-adopt')
    expect(newHandler).toHaveBeenCalledTimes(1)
    expect(oldHandler).not.toHaveBeenCalled()
    // Disposing newHandler leaves no stale oldHandler behind!
    offNew()
    triggerSsisDataViewerFind('pkg-adopt')
    expect(oldHandler).not.toHaveBeenCalled()
  })
})

describe('Minimap cross-window DPR and rAF routing', () => {
  it('uses windowOf(canvas).devicePixelRatio and requestAnimationFrame after adoption into a HiDPI popout', async () => {
    const popout = new HappyWindow()
    const popoutWin = popout as unknown as Window
    cleanups.push(() => { void popout.happyDOM.close() })

    const mainDpr = vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1)
    const popoutDpr = vi.spyOn(popoutWin, 'devicePixelRatio', 'get').mockReturnValue(2)
    const mainRaf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(11)
    let scheduledPopoutCb: FrameRequestCallback | undefined
    const popoutRaf = vi.spyOn(popoutWin, 'requestAnimationFrame').mockImplementation(cb => {
      scheduledPopoutCb = cb
      return 22
    })
    const popoutCancel = vi.spyOn(popoutWin, 'cancelAnimationFrame').mockImplementation(() => {})
    cleanups.push(() => {
      mainDpr.mockRestore()
      popoutDpr.mockRestore()
      mainRaf.mockRestore()
      popoutRaf.mockRestore()
      popoutCancel.mockRestore()
    })

    const listeners = new Set<() => void>()
    const cameraSource: MinimapCameraSource = {
      getCamera: () => ({ x: 0, y: 0, scale: 1 }),
      getViewportSize: () => ({ width: 800, height: 600 }),
      subscribe: listener => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }
    }
    const colors: SsisCanvasColors = {
      isDark: true, canvas: '#141518', dots: '#2a2d35', card: '#1c1e24', cardHeader: '#22252d',
      containerBg: '#181a20', overlay: '#22252d', text: '#e6e8ee', textStrong: '#ffffff',
      muted: '#9aa0ae', border: '#313540', borderStrong: '#434857', accent: '#6e7bf2',
      accentSurface: '#262b4d', textAccent: '#9da7ff', selection: '#232844',
      success: '#34c77b', error: '#f05a5a', warning: '#e6a23c', blue: '#4da3ff', purple: '#a78bfa', teal: '#2dd4bf'
    }

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

    act(() => {
      root.render(createElement(Minimap, {
        cameraSource,
        selectedNodes: new Set<string>(),
        colors,
        onNavigate: () => {}
      }))
    })

    const canvas = host.querySelector('canvas')!
    expect(canvas).not.toBeNull()
    vi.spyOn(canvas, 'getContext').mockReturnValue({
      save() {}, scale() {}, clearRect() {}, fillRect() {}, strokeRect() {}, beginPath() {},
      moveTo() {}, lineTo() {}, bezierCurveTo() {}, stroke() {}, setLineDash() {}, restore() {}
    } as never)

    // Adopt into popout window (DPR 2).
    popoutWin.document.body.append(host)
    act(() => { windows.adopted() })
    expect(canvas.width).toBe(172 * 2)
    expect(canvas.height).toBe(104 * 2)

    // Triggering cameraSource schedules rAF on popoutWin, NOT Main window.
    mainRaf.mockClear()
    popoutRaf.mockClear()
    for (const listener of listeners) listener()
    expect(popoutRaf).toHaveBeenCalledTimes(1)
    expect(mainRaf).not.toHaveBeenCalled()
    expect(scheduledPopoutCb).toBeDefined()
  })
})
