// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import type { SsisExecutableDto } from '../src/shared/ssis-studio/graph'
import type { Camera } from '../src/renderer/src/plans/geometry'
import type { ControlFlowScene } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { WorkbenchProvider } from '../src/renderer/src/core/WorkbenchContext'
import type { Workbench } from '../src/renderer/src/core/workbench'
import CanvasInlineRename, { type CanvasInlineRenameTarget } from '../src/renderer/src/ssis-studio/canvas/CanvasInlineRename'
import CanvasSelectionOverflow from '../src/renderer/src/ssis-studio/canvas/CanvasSelectionOverflow'
import type { MinimapCameraSource } from '../src/renderer/src/ssis-studio/canvas/Minimap'

interface FakeEngineOptions {
  readonly scene: ControlFlowScene
  readonly fitTopInset?: number
  readonly renamingNodeId?: string | null
  readonly onCameraChanged?: (camera: Camera, w: number, h: number, userInitiated: boolean) => void
  readonly onInitialized?: () => void
}

const engineTracker = {
  lastOptions: null as FakeEngineOptions | null,
  lastUpdateRenamingId: undefined as string | null | undefined,
  cameraSets: [] as Camera[]
}

vi.mock('../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine', () => {
  class FakeSsisCanvasEngine {
    readonly opts: FakeEngineOptions
    camera: Camera = { x: 0, y: 0, scale: 1 }

    constructor(opts: FakeEngineOptions) {
      this.opts = opts
      engineTracker.lastOptions = opts
      queueMicrotask(() => { opts.onInitialized?.() })
    }

    isReady(): boolean { return true }
    getCamera(): Camera { return this.camera }
    getViewportSize(): { width: number; height: number } { return { width: 960, height: 600 } }
    setCamera(cam: Camera, userInitiated = false): void {
      this.camera = cam
      engineTracker.cameraSets.push(cam)
      this.opts.onCameraChanged?.(cam, 960, 600, userInitiated)
    }
    zoomToFit(): void {}
    update(
      _scene: ControlFlowScene,
      _selNodes: ReadonlySet<string>,
      _selConstraints: ReadonlySet<string>,
      _mode: 'select' | 'pan',
      _execStatuses?: unknown,
      _resolveIcon?: unknown,
      _diffOverlays?: unknown,
      _heatMap?: unknown,
      _portability?: unknown,
      renamingNodeId?: string | null
    ): void {
      engineTracker.lastUpdateRenamingId = renamingNodeId
    }
    colors(): void {}
    syncSurface(): void {}
    hitTestClient(): { kind: 'canvas' } { return { kind: 'canvas' } }
    zoom(): void {}
    resetZoom(): void {}
    cancelInteraction(): boolean { return false }
    dispose(): void {}
  }
  return { SsisCanvasEngine: FakeSsisCanvasEngine }
})

import ControlFlowCanvasView from '../src/renderer/src/ssis-studio/canvas/ControlFlowCanvasView'

function makeCameraSource(initial: Camera = { x: 0, y: 0, scale: 1 }, viewport = { width: 960, height: 600 }) {
  let cam = initial
  let vp = viewport
  const listeners = new Set<() => void>()
  const source: MinimapCameraSource = {
    getCamera: () => cam,
    getViewportSize: () => vp,
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
  }
  return {
    source,
    setCamera(next: Camera) {
      cam = next
      for (const l of listeners) l()
    },
    setViewport(next: { width: number; height: number }) {
      vp = next
      for (const l of listeners) l()
    }
  }
}

function makeFakeWorkbench(onRegisterMenuTarget?: (el: HTMLElement) => void): Workbench {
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
    'list.highlightForeground': '#88bbff',
    'list.activeSelectionBackground': '#335588',
    'successForeground': '#22aa44',
    'errorForeground': '#dd3333',
    'warningForeground': '#ddaa22',
    'charts.blue': '#4488ff',
    'charts.purple': '#aa66ff',
    'charts.green': '#22ccaa'
  }
  const snapshot = { active: { type: 'dark', colors } }
  return {
    platform: 'win32',
    gestures: { mod: 'Ctrl', isMod: () => false, matches: () => false },
    theme: {
      subscribe: () => () => {},
      getSnapshot: () => snapshot
    },
    menuTargets: {
      register: (el: HTMLElement) => {
        onRegisterMenuTarget?.(el)
        return () => {}
      }
    }
  } as unknown as Workbench
}

function makeTask(id: string, name: string): SsisExecutableDto {
  return {
    id,
    refId: `Package\\${name}`,
    dtsId: id,
    objectName: name,
    creationName: 'Microsoft.ExecuteSQLTask',
    kind: 'ExecuteSql',
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: [],
    precedenceConstraints: [],
    eventHandlers: []
  }
}

function makeContainer(id: string, name: string, children: readonly SsisExecutableDto[]): SsisExecutableDto {
  return {
    id,
    refId: `Package\\${name}`,
    dtsId: id,
    objectName: name,
    creationName: 'STOCK:SEQUENCE',
    kind: 'Sequence',
    isContainer: true,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: children,
    precedenceConstraints: [],
    eventHandlers: []
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach(fn => fn())
  document.body.innerHTML = ''
  engineTracker.lastOptions = null
  engineTracker.lastUpdateRenamingId = undefined
  engineTracker.cameraSets.length = 0
})

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('CanvasInlineRename & floating Selection HUD', () => {
  it('validates live, enforces maxLength=260, commits case-only rename with focus restore, and tracks camera without React re-renders', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()) })

    const cam = makeCameraSource({ x: 20, y: 30, scale: 1 }, { width: 960, height: 600 })
    const onCommit = vi.fn()
    const onCancel = vi.fn()
    const restoreFocus = vi.fn()
    const target: CanvasInlineRenameTarget = {
      id: 'n1',
      initialName: 'foo',
      ariaLabel: 'Executable name',
      worldRect: { x: 100, y: 120, width: 176, height: 22 },
      existingSiblingNames: new Set(['other task'])
    }

    act(() => {
      root.render(createElement(CanvasInlineRename, { target, cameraSource: cam.source, onCommit, onCancel, restoreFocus }))
    })

    const wrap = host.querySelector<HTMLDivElement>('.canvas-inline-rename-wrap')!
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Executable name"]')!
    expect(input.maxLength).toBe(260)
    expect(wrap.style.transform).toBe('translate3d(120px, 150px, 0)')
    expect(wrap.dataset.scale).toBe('sm')
    expect(wrap.dataset.errorPlacement).toBe('below')

    // Camera pan/zoom updates DOM transform & scale directly via subscription (zero React re-renders).
    cam.setCamera({ x: 40, y: 400, scale: 1.5 })
    expect(wrap.style.transform).toBe('translate3d(190px, 559px, 0)')
    expect(wrap.dataset.scale).toBe('lg')
    expect(wrap.dataset.errorPlacement).toBe('above')

    // Invalid duplicate sibling blocks Enter and renders role="alert" callout.
    act(() => { setInputValue(input, 'Other Task') })
    expect(input.classList.contains('is-invalid')).toBe(true)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('already exists in this scope')
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(onCommit).not.toHaveBeenCalled()

    // Invalid SSIS path character shows path-character error.
    act(() => { setInputValue(input, 'Bad/Name') })
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('SSIS path characters')

    // IME composing Enter is ignored.
    act(() => { setInputValue(input, 'Foo') })
    expect(host.querySelector('[role="alert"]')).toBeNull()
    const imeEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })
    Object.defineProperty(imeEnter, 'isComposing', { value: true })
    act(() => { input.dispatchEvent(imeEnter) })
    expect(onCommit).not.toHaveBeenCalled()

    // Case-only rename commits cleanly on Enter and restores canvas focus.
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(onCommit).toHaveBeenCalledWith('n1', 'Foo')
    expect(restoreFocus).toHaveBeenCalledTimes(1)
  })

  it('bails out of blur for context menus and title-bar-menus, commits on outside blur without stealing focus, and restores focus on Escape', () => {
    const host = document.createElement('div')
    const menuLayer = document.createElement('div')
    menuLayer.className = 'menu-layer'
    const menuBtn = document.createElement('button')
    menuLayer.appendChild(menuBtn)
    const titleMenus = document.createElement('div')
    titleMenus.className = 'title-bar-menus'
    const editMenuBtn = document.createElement('button')
    titleMenus.appendChild(editMenuBtn)
    document.body.append(host, menuLayer, titleMenus)

    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()) })

    const cam = makeCameraSource()
    const onCommit = vi.fn()
    const onCancel = vi.fn()
    const restoreFocus = vi.fn()
    const target: CanvasInlineRenameTarget = {
      id: 'n2',
      initialName: 'Task A',
      ariaLabel: 'Component name',
      worldRect: { x: 100, y: 100, width: 194, height: 22 },
      existingSiblingNames: new Set()
    }

    act(() => {
      root.render(createElement(CanvasInlineRename, { target, cameraSource: cam.source, onCommit, onCancel, restoreFocus }))
    })
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Component name"]')!
    act(() => { setInputValue(input, 'Task B') })

    // Right-click data-menu-target bailout
    input.setAttribute('data-menu-target', 'true')
    act(() => { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
    expect(onCommit).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
    input.removeAttribute('data-menu-target')

    // Blur into .menu-layer or .title-bar-menus bailout
    act(() => { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: menuBtn })) })
    act(() => { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: editMenuBtn })) })
    expect(onCommit).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()

    // Normal outside blur commits WITHOUT calling restoreFocus
    act(() => { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body })) })
    expect(onCommit).toHaveBeenCalledWith('n2', 'Task B')
    expect(restoreFocus).not.toHaveBeenCalled()

    // Fresh target: Escape cancels and calls restoreFocus
    const target2: CanvasInlineRenameTarget = { ...target, id: 'n3' }
    act(() => {
      root.render(createElement(CanvasInlineRename, { target: target2, cameraSource: cam.source, onCommit, onCancel, restoreFocus }))
    })
    const input2 = host.querySelector<HTMLInputElement>('input[aria-label="Component name"]')!
    act(() => { input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(restoreFocus).toHaveBeenCalledTimes(1)
  })

  it('wires ControlFlowCanvasView menuTargetRef onto .ssis-canvas-surface, passes fitTopInset=48 & renamingNodeId, and renders floating HUD + container inline rename', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()) })

    const registeredMenuTargets: HTMLElement[] = []
    const wb = makeFakeWorkbench(el => registeredMenuTargets.push(el))
    const child = makeTask('t1', 'Inner Task')
    const container = makeContainer('c1', 'Outer Container', [child])
    const onCommitRename = vi.fn()
    const onCancelRename = vi.fn()

    const renderView = (opts: { collapsed?: boolean; renamingNodeId?: string | null; active?: boolean }) =>
      createElement(WorkbenchProvider, {
        workbench: wb,
        children: createElement(ControlFlowCanvasView, {
          packageId: 'pkg-1',
          scopeKey: 'Package',
          executables: [container],
          precedenceConstraints: [],
          layout: {
            nodes: {
              'Package\\Outer Container': { x: 80, y: 12, width: 320, height: 180, collapsed: opts.collapsed ?? false }
            },
            annotations: []
          },
          selectedNodes: new Set<string>(['c1']),
          selectedConstraints: new Set<string>(),
          interactionMode: 'select',
          showMinimap: false,
          active: opts.active ?? true,
          renamingNodeId: opts.renamingNodeId ?? null,
          onCommitRename,
          onCancelRename,
          topHud: createElement('div', { className: 'ssis-selection-hud', role: 'region', 'aria-label': 'Selected item properties' }, 'Selected HUD'),
          onInteractionModeChange: () => {},
          onSelectNodes: () => {},
          onSelectConstraint: () => {},
          onToggleContainerCollapse: () => {},
          onCommitDrag: () => {},
          onConnect: () => {},
          onDropToolboxItem: () => {},
          onDoubleClickNode: () => {},
          onDoubleClickConstraint: () => {},
          onViewportChanged: () => {}
        })
      })

    await act(async () => {
      root.render(renderView({ collapsed: false, renamingNodeId: 'c1', active: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    // menuTargetRef is on .ssis-canvas-surface, NOT .ssis-canvas-shell.
    expect(registeredMenuTargets.length).toBeGreaterThan(0)
    expect(registeredMenuTargets.every(el => el.classList.contains('ssis-canvas-surface'))).toBe(true)
    expect(engineTracker.lastOptions?.fitTopInset).toBe(48)
    expect(engineTracker.lastOptions?.renamingNodeId).toBe('c1')

    // Floating HUD sits inside .ssis-canvas-hud-top inside .ssis-canvas-shell (zero layout shift).
    expect(host.querySelector('.ssis-canvas-shell > .ssis-canvas-hud-top > .ssis-selection-hud')).not.toBeNull()
    // Safe-margin auto-pan nudged the top-edge container down past 56px so inline rename clears the HUD.
    expect(engineTracker.cameraSets.length).toBeGreaterThan(0)
    expect(engineTracker.cameraSets[0]!.y).toBeGreaterThan(0)

    // Inline rename renders on both expanded and collapsed containers, and engine.update receives renamingNodeId.
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Executable name"]')?.value).toBe('Outer Container')
    await act(async () => {
      root.render(renderView({ collapsed: true, renamingNodeId: 'c1', active: true }))
    })
    expect(engineTracker.lastUpdateRenamingId).toBe('c1')
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Executable name"]')?.value).toBe('Outer Container')

    // Inactive tab hides both floating HUD and inline rename overlay.
    await act(async () => {
      root.render(renderView({ collapsed: true, renamingNodeId: 'c1', active: false }))
    })
    expect(host.querySelector('.ssis-canvas-hud-top')).toBeNull()
    expect(host.querySelector('input[aria-label="Executable name"]')).toBeNull()
  })

  it('portals CanvasSelectionOverflow into document.body with Arrow/Escape keyboard navigation and selectionKey reset', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()) })

    const onExt = vi.fn()
    const onDelete = vi.fn()
    const items = [
      { id: 'ext', label: 'Edit Extension Properties…', icon: 'code' as const, onSelect: onExt },
      { id: 'del', label: 'Delete', icon: 'trash' as const, onSelect: onDelete }
    ]

    act(() => {
      root.render(createElement(CanvasSelectionOverflow, { selectionKey: 'cf:n1', items }))
    })
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.body.querySelector('.ssis-selection-overflow')).toBeNull()

    act(() => { trigger.click() })
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    const menu = document.body.querySelector<HTMLDivElement>('.ssis-selection-overflow')!
    expect(menu).not.toBeNull()
    expect(host.contains(menu)).toBe(false)

    // ArrowDown moves focus from first item to second item; Escape closes and restores focus to trigger.
    const menuItems = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
    expect(document.activeElement).toBe(menuItems[0])
    act(() => { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(document.activeElement).toBe(menuItems[1])
    act(() => { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.body.querySelector('.ssis-selection-overflow')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // Opening again and switching selectionKey closes the menu cleanly.
    act(() => { trigger.click() })
    expect(document.body.querySelector('.ssis-selection-overflow')).not.toBeNull()
    act(() => {
      root.render(createElement(CanvasSelectionOverflow, { selectionKey: 'cf:n2', items }))
    })
    expect(document.body.querySelector('.ssis-selection-overflow')).toBeNull()
  })
})
