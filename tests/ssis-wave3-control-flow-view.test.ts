// @vitest-environment happy-dom
// Behavioral tests for ControlFlowCanvasView (M-02 / M-04 / FE-3):
// - Engine stays mounted across scopeKey, packageId, and active transitions
// - Pending debounced viewport commits flush to the ORIGINATING scopeKey (never cross-contaminating the new scope)
// - Switching to a scope without a saved viewport calls eng.update(newScene) BEFORE eng.zoomToFit(false)
import { createElement } from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import type { SsisExecutableDto } from '../src/shared/ssis-studio/graph'
import type { Camera } from '../src/renderer/src/plans/geometry'
import type { ControlFlowScene } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'

interface FakeEngineOptions {
  readonly scene: ControlFlowScene
  readonly onCameraChanged?: (camera: Camera, w: number, h: number, userInitiated: boolean) => void
  readonly onInitialized?: () => void
}

const engineState = {
  constructCount: 0,
  disposeCount: 0,
  syncSurfaceCount: 0,
  calls: [] as string[],
  lastInstance: null as {
    readonly opts: FakeEngineOptions
    camera: Camera
    scene: ControlFlowScene
  } | null
}

vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => {
  class FakeSsisCanvasEngine {
    readonly opts: FakeEngineOptions
    camera: Camera = { x: 0, y: 0, scale: 1 }
    scene: ControlFlowScene

    constructor(opts: FakeEngineOptions) {
      this.opts = opts
      this.scene = opts.scene
      engineState.constructCount += 1
      engineState.lastInstance = this
      queueMicrotask(() => { opts.onInitialized?.() })
    }

    setRunActive() {}
    isReady(): boolean { return true }
    canDraw(): boolean { return true }
    getCamera(): Camera { return this.camera }
    getViewportSize(): { width: number; height: number } { return { width: 960, height: 600 } }
    setCamera(cam: Camera, userInitiated = false): void {
      this.camera = cam
      engineState.calls.push(`setCamera:${cam.x},${cam.y},${cam.scale}`)
      this.opts.onCameraChanged?.(cam, 960, 600, userInitiated)
    }
    zoomToFit(userInitiated = false): void {
      const nodeIds = this.scene.nodes.map(n => n.id).join(',')
      engineState.calls.push(`zoomToFit:${nodeIds}:${userInitiated}`)
    }
    update(scene: ControlFlowScene): void {
      this.scene = scene
      const nodeIds = scene.nodes.map(n => n.id).join(',')
      engineState.calls.push(`update:${nodeIds}`)
    }
    colors(): void {}
    syncSurface(): void {
      engineState.syncSurfaceCount += 1
      engineState.calls.push('syncSurface')
    }
    hitTestClient(): { kind: 'canvas' } { return { kind: 'canvas' } }
    zoom(): void {}
    getViewportCenterWorld(): { x: number; y: number } { return { x: 100, y: 100 } }
    dispose(): void {
      engineState.disposeCount += 1
      engineState.calls.push('dispose')
    }
  }
  return { SsisCanvasEngine: FakeSsisCanvasEngine }
})

import ControlFlowCanvasView, { type ControlFlowCanvasHandle } from '../src/renderer/src/ssis-studio/canvas/ControlFlowCanvasView'

type MenuProvider = (element: Element, from: Element) => unknown

function makeFakeWorkbench(onMenuTarget: (element: Element, provider: MenuProvider) => void = () => {}): Workbench {
  const colors: Record<string, string> = {
    'editor.background': '#111111',
    'charts.canvasDots': '#222222',
    'editorWidget.background': '#1a1a1a',
    'sideBar.background': '#181818',
    'menu.background': '#1a1a1a',
    'foreground': '#ffffff',
    'settings.headerForeground': '#ffffff',
    'descriptionForeground': '#aaaaaa',
    'panel.border': '#333333',
    'editorWidget.border': '#555555',
    'focusBorder': '#4488ff',
    'list.inactiveSelectionBackground': '#223355',
    'textLink.foreground': '#88bbff',
    'editor.selectionBackground': '#335588',
    'charts.green': '#22aa44',
    'charts.red': '#dd3333',
    'charts.yellow': '#ddaa22',
    'charts.blue': '#4488ff',
    'charts.purple': '#aa66ff',
    'terminal.ansiCyan': '#22ccaa'
  }
  const snapshot = { active: { type: 'dark', colors } }
  return {
    platform: 'win32',
    gestures: { mod: 'Ctrl', isMod: () => false },
    theme: {
      subscribe: () => () => {},
      getSnapshot: () => snapshot
    },
    menuTargets: {
      register: (element: Element, provider: MenuProvider) => { onMenuTarget(element, provider); return () => {} }
    }
  } as unknown as Workbench
}

function makeTask(id: string, name: string, scopeRefId: string): SsisExecutableDto {
  return {
    id,
    dtsId: `{${id}}`,
    refId: `${scopeRefId}\\${name}`,
    objectName: name,
    kind: 'ExecuteSql',
    creationName: 'Microsoft.ExecuteSQLTask',
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    executables: [],
    precedenceConstraints: [],
    eventHandlers: [],
    propertyExpressions: []
  }
}

describe('ControlFlowCanvasView FE-3 (M-02 & M-04) behavioral lifecycle', () => {
  it('flushes pending viewport commit to the originating scopeKey and runs update(newScene) before zoomToFit(false) without recreating engine', async () => {
    engineState.constructCount = 0
    engineState.disposeCount = 0
    engineState.syncSurfaceCount = 0
    engineState.calls = []
    engineState.lastInstance = null

    const workbench = makeFakeWorkbench()
    const onViewportChanged = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    const scopeA = 'Package.EventHandlers[OnError]'
    const scopeB = 'Package.EventHandlers[OnPreExecute]'
    const baseProps = {
      packageId: 'pkg-1',
      precedenceConstraints: [],
      selectedNodes: new Set<string>(),
      selectedConstraints: new Set<string>(),
      interactionMode: 'select' as const,
      showMinimap: false,
      active: true,
      onInteractionModeChange: vi.fn(),
      onSelectNodes: vi.fn(),
      onSelectConstraint: vi.fn(),
      onToggleContainerCollapse: vi.fn(),
      onCommitDrag: vi.fn(),
      onConnect: vi.fn(),
      onDropToolboxItem: vi.fn(),
      onDoubleClickNode: vi.fn(),
      onDoubleClickConstraint: vi.fn(),
      onViewportChanged
    }

    const renderView = (props: Parameters<typeof ControlFlowCanvasView>[0]) =>
      createElement(WorkbenchProvider, {
        workbench,
        children: createElement(ControlFlowCanvasView, props)
      })

    await act(async () => {
      root.render(renderView({
        ...baseProps,
        scopeKey: scopeA,
        executables: [makeTask('err-task', 'LogError', scopeA)],
        layout: { nodes: { [`${scopeA}\\LogError`]: { x: 40, y: 40, width: 228, height: 64 } }, annotations: [] }
      }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(engineState.constructCount).toBe(1)
    expect(engineState.lastInstance).not.toBeNull()

    // User pans scope A; before the 160ms debounce fires, user switches to scope B (which has no saved viewport)
    act(() => {
      engineState.lastInstance!.opts.onCameraChanged?.({ x: -120, y: -45, scale: 1.25 }, 960, 600, true)
    })
    expect(onViewportChanged).not.toHaveBeenCalled()

    engineState.calls = []
    await act(async () => {
      root.render(renderView({
        ...baseProps,
        scopeKey: scopeB,
        executables: [makeTask('pre-task', 'AuditStart', scopeB)],
        layout: { nodes: { [`${scopeB}\\AuditStart`]: { x: 100, y: 120, width: 228, height: 64 } }, annotations: [] }
      }))
      await Promise.resolve()
    })

    // 1. Engine was NOT torn down or recreated across scope switch
    expect(engineState.constructCount).toBe(1)
    expect(engineState.disposeCount).toBe(0)

    // 2. Pending viewport timer flushed strictly with scopeA (NEVER scopeB)
    expect(onViewportChanged).toHaveBeenCalledTimes(1)
    expect(onViewportChanged).toHaveBeenCalledWith({ x: -120, y: -45, scale: 1.25 }, scopeA)

    // 3. update(pre-task) happened BEFORE zoomToFit(pre-task)
    const updateIdx = engineState.calls.indexOf('update:pre-task')
    const fitIdx = engineState.calls.indexOf('zoomToFit:pre-task:false')
    expect(updateIdx).toBeGreaterThan(-1)
    expect(fitIdx).toBeGreaterThan(updateIdx)

    // 4. Hiding (active=false) flushes pending viewport commit for scopeB; re-showing calls syncSurface without recreating engine
    act(() => {
      engineState.lastInstance!.opts.onCameraChanged?.({ x: 30, y: 15, scale: 0.9 }, 960, 600, true)
    })
    await act(async () => {
      root.render(renderView({
        ...baseProps,
        active: false,
        scopeKey: scopeB,
        executables: [makeTask('pre-task', 'AuditStart', scopeB)],
        layout: { nodes: { [`${scopeB}\\AuditStart`]: { x: 100, y: 120, width: 228, height: 64 } }, annotations: [] }
      }))
    })
    expect(onViewportChanged).toHaveBeenCalledTimes(2)
    expect(onViewportChanged).toHaveBeenLastCalledWith({ x: 30, y: 15, scale: 0.9 }, scopeB)

    const syncBefore = engineState.syncSurfaceCount
    await act(async () => {
      root.render(renderView({
        ...baseProps,
        active: true,
        scopeKey: scopeB,
        executables: [makeTask('pre-task', 'AuditStart', scopeB)],
        layout: { nodes: { [`${scopeB}\\AuditStart`]: { x: 100, y: 120, width: 228, height: 64 } }, annotations: [] }
      }))
    })
    expect(engineState.syncSurfaceCount).toBeGreaterThan(syncBefore)
    expect(engineState.constructCount).toBe(1)

    act(() => root.unmount())
    expect(engineState.disposeCount).toBe(1)
  })

  type ViewProps = Parameters<typeof ControlFlowCanvasView>[0]
  const viewProps = (over: Partial<ViewProps>): ViewProps => ({
    packageId: 'pkg-1', scopeKey: 'Package', executables: [makeTask('a', 'First', 'Package')], precedenceConstraints: [],
    layout: { nodes: { 'Package\\First': { x: 40, y: 80, width: 228, height: 64 } }, annotations: [], viewport: { x: 0, y: 0, zoom: 1 } },
    selectedNodes: new Set(), selectedConstraints: new Set(), interactionMode: 'select', showMinimap: false, active: true,
    onInteractionModeChange: vi.fn(), onSelectNodes: vi.fn(), onSelectConstraint: vi.fn(), onToggleContainerCollapse: vi.fn(), onCommitDrag: vi.fn(),
    onConnect: vi.fn(), onDropToolboxItem: vi.fn(), onDoubleClickNode: vi.fn(), onDoubleClickConstraint: vi.fn(), onViewportChanged: vi.fn(), ...over
  })

  it('opens the canvas menu for a right-click on the background and the menu of the selection for the keyboard', async () => {
    let provider: MenuProvider | undefined
    let surface: Element | undefined
    const workbench = makeFakeWorkbench((element, provide) => { surface = element; provider = provide })
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    await act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ControlFlowCanvasView, viewProps({ selectedNodes: new Set(['a']) })) }))
      await Promise.resolve()
    })
    // The fake engine hits nothing, so this is a click on the background.
    act(() => { surface!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 500, clientY: 400 })) })
    expect(provider!(surface!, surface!)).toMatchObject({ kind: 'ssisCanvas', targetKind: 'canvas' })
    expect(provider!(surface!, surface!)).toMatchObject({ kind: 'ssisCanvas', targetKind: 'task', nodeId: 'a' })
    act(() => root.unmount())
  })

  it('pans to nodes added out of sight once the scene has them, and leaves visible ones alone', async () => {
    engineState.calls = []
    const canvasHandleRef: { current: ControlFlowCanvasHandle | null } = { current: null }
    const workbench = makeFakeWorkbench()
    const root = createRoot(document.body.appendChild(document.createElement('div')))
    const render = (over: Partial<ViewProps>) => act(async () => {
      root.render(createElement(WorkbenchProvider, { workbench, children: createElement(ControlFlowCanvasView, viewProps({ canvasHandleRef, ...over })) }))
      await Promise.resolve()
    })
    await render({})
    const cameras = () => engineState.calls.filter(call => call.startsWith('setCamera'))
    const before = cameras().length
    act(() => canvasHandleRef.current!.revealNodes(['a']))
    expect(cameras()).toHaveLength(before)
    act(() => canvasHandleRef.current!.revealNodes(['b']))
    expect(cameras()).toHaveLength(before)
    await render({
      executables: [makeTask('a', 'First', 'Package'), makeTask('b', 'Second', 'Package')],
      layout: { nodes: { 'Package\\First': { x: 40, y: 80, width: 228, height: 64 }, 'Package\\Second': { x: 1400, y: 900, width: 228, height: 64 } }, annotations: [], viewport: { x: 0, y: 0, zoom: 1 } }
    })
    expect(cameras()).toHaveLength(before + 1)
    const { x, y, scale } = engineState.lastInstance!.camera
    expect(scale).toBe(1)
    expect(1400 + x + 228).toBeLessThanOrEqual(960)
    expect(900 + y + 64).toBeLessThanOrEqual(600)
    act(() => root.unmount())
  })
})
