// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FlowLayout, StepsFlow } from '../src/shared/agent/flow'
import type { PlanStatement } from '../src/shared/plans'
import { layoutPlans } from '../src/renderer/src/plans/layout'
import { buildControlFlowScene } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { ComponentIconTextureCache, type DisposableTexture, type IconImageLike } from '../src/renderer/src/ssis-studio/canvas/component-icon-textures'
import {
  MAX_LIVE_WEBGL_CONTEXTS,
  getWebGLBudgetStats,
  resetPixiWorkspaceState,
  setWorkspaceHidden
} from '../src/renderer/src/core/pixi-lifecycle'

const gpu = vi.hoisted(() => ({
  createdApps: 0,
  liveApps: 0,
  maxObservedApps: 0,
  destroyedApps: 0,
  loseContextCalls: 0,
  destroyOrder: [] as string[],
  texturePoolClearCalls: 0,
  deferredInits: [] as (() => void)[],
  deferInit: false,
  context2dAvailable: true,
  drawImageCalls: 0
}))

const winCallbacks = vi.hoisted(() => ({
  resizeCallbacks: new Map<Element, () => void>(),
  adoptListeners: new Set<() => void>(),
  activeListeners: new Set<() => void>(),
  activeWindow: undefined as Window | undefined,
  activeElement: null as Element | null
}))

vi.mock('pixi.js/unsafe-eval', () => ({}))

vi.mock('pixi.js', () => {
  class Container {
    children: unknown[] = []
    position = { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y } }
    scale = { x: 1, y: 1, set(x: number, y = x) { this.x = x; this.y = y } }
    visible = true
    alpha = 1
    addChild(...items: unknown[]) { this.children.push(...items) }
  }
  class Graphics extends Container {
    context = { save() { return this }, translate() { return this }, setTransform() { return this }, path() { return this }, stroke() { return this }, restore() { return this } }
    clear() { return this }
    rect() { return this }
    roundRect() { return this }
    circle() { return this }
    moveTo() { return this }
    lineTo() { return this }
    bezierCurveTo() { return this }
    closePath() { return this }
    poly() { return this }
    fill() { return this }
    stroke() { return this }
  }
  class TextStyle {
    fill = '#fff'
    fontSize = 12
    fontWeight = '400'
    constructor(opts?: { fontSize?: number; fontWeight?: string }) {
      if (opts?.fontSize) this.fontSize = opts.fontSize
      if (opts?.fontWeight) this.fontWeight = opts.fontWeight
    }
    clone() { return new TextStyle({ fontSize: this.fontSize, fontWeight: this.fontWeight }) }
    destroy() {}
  }
  class Text {
    text = ''
    style: TextStyle
    resolution = 1
    visible = true
    roundPixels = false
    alpha = 1
    anchor = { x: 0, y: 0, set(x: number, y = x) { this.x = x; this.y = y } }
    position = { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y } }
    constructor(opts?: { text?: string; style?: TextStyle; roundPixels?: boolean }) {
      this.text = opts?.text ?? ''
      this.style = opts?.style ?? new TextStyle()
      this.roundPixels = opts?.roundPixels ?? false
    }
    destroy() {}
  }
  class Texture {
    static EMPTY = new Texture()
    destroyed = false
    destroy() { this.destroyed = true }
  }
  class ImageSource {
    constructor(public readonly options: unknown) {}
  }
  class Sprite {
    texture: Texture
    visible = true
    roundPixels = false
    width = 0
    height = 0
    alpha = 1
    position = { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y } }
    constructor(texture: Texture = Texture.EMPTY) { this.texture = texture }
    destroy() {}
  }
  class TilingSprite {
    texture: Texture
    width = 1
    height = 1
    tileScale = { x: 1, y: 1, set(x: number, y = x) { this.x = x; this.y = y } }
    tilePosition = { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y } }
    constructor(opts?: { texture?: Texture; width?: number; height?: number }) {
      this.texture = opts?.texture ?? Texture.EMPTY
      this.width = opts?.width ?? 1
      this.height = opts?.height ?? 1
    }
    destroy() {}
  }
  class Application {
    readonly id: number
    stage = new Container()
    canvas = document.createElement('canvas')
    ticker = { stop: vi.fn() }
    private contextLost = false
    private destroyed = false
    renderer: {
      resolution: number
      canvasText: { _activeTextures: Record<string, unknown> }
      gl: {
        MAX_RENDERBUFFER_SIZE: number
        MAX_TEXTURE_SIZE: number
        MAX_VIEWPORT_DIMS: number
        drawingBufferWidth: number
        drawingBufferHeight: number
        isContextLost: () => boolean
        getParameter: (name: number) => number | number[]
        getExtension: (name: string) => { loseContext: () => void } | null
      }
      resize: (width: number, height: number, resolution: number) => void
    }
    constructor() {
      this.id = ++gpu.createdApps
      const canvas = this.canvas
      const self = this
      this.renderer = {
        resolution: 1,
        canvasText: { _activeTextures: {} },
        gl: {
          MAX_RENDERBUFFER_SIZE: 1,
          MAX_TEXTURE_SIZE: 2,
          MAX_VIEWPORT_DIMS: 3,
          get drawingBufferWidth() { return Math.max(1, canvas.width) },
          get drawingBufferHeight() { return Math.max(1, canvas.height) },
          isContextLost: () => self.contextLost,
          getParameter: (name: number) => (name === 3 ? [16384, 16384] : 16384),
          getExtension: (name: string) => (name === 'WEBGL_lose_context' ? {
            loseContext: () => {
              self.contextLost = true
              gpu.loseContextCalls++
              gpu.destroyOrder.push('loseContext')
              canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
            }
          } : null)
        },
        resize(width: number, height: number, resolution: number) {
          self.renderer.resolution = resolution
          canvas.width = Math.round(width * resolution)
          canvas.height = Math.round(height * resolution)
        }
      }
    }
    init(): Promise<void> {
      const finish = () => {
        gpu.liveApps++
        gpu.maxObservedApps = Math.max(gpu.maxObservedApps, gpu.liveApps)
      }
      if (gpu.deferInit) {
        return new Promise<void>(resolve => {
          gpu.deferredInits.push(() => { finish(); resolve() })
        })
      }
      finish()
      return Promise.resolve()
    }
    render() {}
    destroy() {
      if (this.destroyed) return
      this.destroyed = true
      gpu.destroyedApps++
      gpu.liveApps = Math.max(0, gpu.liveApps - 1)
      gpu.destroyOrder.push('destroy')
    }
  }
  return {
    Application,
    Container,
    Graphics,
    GraphicsPath: class {},
    ImageSource,
    Sprite,
    TilingSprite,
    Text,
    TextStyle,
    Texture,
    CanvasTextMetrics: { measureText: (value: string) => ({ width: value.length * 7, fontProperties: { ascent: 11 } }) },
    TexturePool: { clear: () => { gpu.texturePoolClearCalls++ } }
  }
})

vi.mock('../src/renderer/src/core/windows', () => ({
  observeResize: (el: Element | readonly Element[], cb: () => void) => {
    const target = Array.isArray(el) ? el[0]! : el
    winCallbacks.resizeCallbacks.set(target, cb)
    return { dispose: () => { winCallbacks.resizeCallbacks.delete(target) } }
  },
  observeIntersection: () => ({ dispose() {} }),
  windowOf: (node: Node) => node.ownerDocument?.defaultView ?? window,
  windows: {
    active: () => winCallbacks.activeWindow ?? window,
    activeElement: () => winCallbacks.activeElement ?? document.activeElement,
    onDidAdopt: (cb: () => void) => {
      winCallbacks.adoptListeners.add(cb)
      return { dispose: () => { winCallbacks.adoptListeners.delete(cb) } }
    },
    onDidChangeActive: (cb: () => void) => {
      winCallbacks.activeListeners.add(cb)
      return { dispose: () => { winCallbacks.activeListeners.delete(cb) } }
    }
  }
}))

import { PixiCanvasHost } from '../src/renderer/src/core/pixi-canvas'
import { PlanCanvas } from '../src/renderer/src/plans/PlanCanvas'
import { FlowCanvas, type FlowCanvasModel } from '../src/renderer/src/agent/FlowCanvas'
import { SsisCanvasEngine, type SsisCanvasColors } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'

const ssisColors: SsisCanvasColors = {
  isDark: true, canvas: '#141518', dots: '#2a2d35', card: '#1c1e24', cardHeader: '#22252d',
  containerBg: '#181a20', overlay: '#22252d', text: '#e6e8ee', textStrong: '#ffffff',
  muted: '#9aa0ae', border: '#313540', borderStrong: '#434857', accent: '#6e7bf2',
  accentSurface: '#262b4d', textAccent: '#9da7ff', selection: '#232844',
  success: '#34c77b', error: '#f05a5a', warning: '#e6a23c', blue: '#4da3ff', purple: '#a78bfa', teal: '#2dd4bf'
}

const planColors = { background: '#111', card: '#222', text: '#eee', muted: '#888', border: '#333', accent: '#68f', warning: '#fa0', overview: '#666' }
const flowColors = { ...planColors, selection: '#334', success: '#2c6', error: '#e55', dots: '#444' }

function sizedRoot(width = 800, height = 500, parent: HTMLElement = document.body): HTMLDivElement {
  const root = parent.ownerDocument.createElement('div')
  root.tabIndex = 0
  Object.defineProperty(root, 'clientWidth', { configurable: true, get: () => width })
  Object.defineProperty(root, 'clientHeight', { configurable: true, get: () => height })
  parent.append(root)
  return root
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

let origGetContext: typeof HTMLCanvasElement.prototype.getContext
let rafSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  resetPixiWorkspaceState()
  gpu.createdApps = 0
  gpu.liveApps = 0
  gpu.maxObservedApps = 0
  gpu.destroyedApps = 0
  gpu.loseContextCalls = 0
  gpu.destroyOrder = []
  gpu.texturePoolClearCalls = 0
  gpu.deferredInits = []
  gpu.deferInit = false
  gpu.context2dAvailable = true
  gpu.drawImageCalls = 0
  winCallbacks.resizeCallbacks.clear()
  winCallbacks.adoptListeners.clear()
  winCallbacks.activeListeners.clear()
  winCallbacks.activeWindow = window
  winCallbacks.activeElement = null

  origGetContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (type: string) {
    if (type === '2d') {
      if (!gpu.context2dAvailable) return null
      return {
        drawImage: () => { gpu.drawImageCalls++ },
        clearRect() {},
        beginPath() {},
        arc() {},
        fill() {},
        fillStyle: '',
        globalAlpha: 1
      } as unknown as CanvasRenderingContext2D
    }
    return null
  } as typeof HTMLCanvasElement.prototype.getContext
  rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
})

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = origGetContext
  rafSpy.mockRestore()
  resetPixiWorkspaceState()
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makePlanCanvas(root: HTMLElement): PlanCanvas {
  const stmt: PlanStatement = {
    id: 's1', text: 'SELECT 1', type: 'SELECT', estimatedCost: 1, warnings: [],
    nodes: [{
      id: 's1:0', parentId: null, nodeId: '0', physicalOp: 'Index Seek', logicalOp: 'Index Seek',
      object: 'dbo.T', warnings: [], properties: [], estimatedRows: 10, actualRows: null,
      estimatedCost: 1, elapsedMs: null, cpuMs: null, executions: null
    }]
  }
  return new PlanCanvas({
    root, statements: [stmt], layout: layoutPlans([stmt]), colors: planColors,
    select() {}, cameraChanged() {}, hover() {}, failed() { throw new Error('PlanCanvas failed unexpectedly') }
  })
}

function makeFlowCanvas(root: HTMLElement): FlowCanvas {
  const flow: StepsFlow = { count: 1, start: 0, edges: [], reachable: [true], partial: false, loops: [] }
  const layout: FlowLayout = {
    width: 240, height: 120, x: 20, chipLeft: 0, chipRight: 240,
    nodes: [{ x: 20, y: 20, width: 200, height: 50 }],
    ports: [[[80, 70], [160, 70]]],
    edges: [], quits: [], ends: []
  }
  const model: FlowCanvasModel = {
    flow, layout,
    nodes: [{ name: 'Step 1', type: 'TSQL', icon: 'database', sub: 'master', never: false, changed: false }],
    accent: new Set(), hot: new Set(), fadeRest: false, chips: [], sequence: new Map()
  }
  return new FlowCanvas({
    root, model, colors: flowColors, selected: 0, focused: false, editable: true,
    select() {}, open() {}, connect() {}, dropped() {}, cameraChanged() {},
    failed() { throw new Error('FlowCanvas failed unexpectedly') }
  })
}

function makeSsisEngine(root: HTMLElement, initialActive = true): SsisCanvasEngine {
  const scene = buildControlFlowScene([], [], { nodes: {}, annotations: [] })
  return new SsisCanvasEngine({
    root, scene, colors: ssisColors, selectedNodes: new Set(), selectedConstraints: new Set(),
    interactionMode: 'select', initialActive,
    onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {},
    onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {},
    onCameraChanged() {}, onFailed() { throw new Error('SsisCanvasEngine failed unexpectedly') }
  })
}

describe('Path A shared WebGLContextBudget in PixiCanvasHost', () => {
  it('enforces liveCount + inFlightInitCount <= 10 across 12+ concurrent mounts and drains queued canvases safely', async () => {
    gpu.deferInit = true
    const disposers: (() => void)[] = []
    const hosts: PixiCanvasHost[] = []

    try {
      for (let i = 0; i < 14; i++) {
        const root = sizedRoot()
        const host = new PixiCanvasHost({
          root, onReady() {}, onDraw() {}, onFailed() { throw new Error('unexpected onFailed') }
        })
        hosts.push(host)
        disposers.push(() => host.dispose())
        const stats = getWebGLBudgetStats()
        expect(stats.liveCount + stats.inFlightInitCount).toBeLessThanOrEqual(MAX_LIVE_WEBGL_CONTEXTS)
      }

      // Exactly 10 slots reserved in-flight; 4 queued with zero Chromium ceiling spike.
      expect(getWebGLBudgetStats().inFlightInitCount).toBe(10)
      expect(getWebGLBudgetStats().liveCount).toBe(0)
      expect(getWebGLBudgetStats().pendingQueueLength).toBe(4)

      // Cancel 2 in-flight inits before they resolve: their slots release cleanly and queued canvases take over.
      hosts[0]!.dispose()
      hosts[1]!.dispose()
      // Resolve every deferred init wave until drained.
      while (gpu.deferredInits.length > 0) {
        const batch = gpu.deferredInits.splice(0)
        for (const done of batch) done()
        await flushMicrotasks()
        const s = getWebGLBudgetStats()
        expect(s.liveCount + s.inFlightInitCount).toBeLessThanOrEqual(MAX_LIVE_WEBGL_CONTEXTS)
      }

      expect(gpu.maxObservedApps).toBeLessThanOrEqual(MAX_LIVE_WEBGL_CONTEXTS)
      expect(getWebGLBudgetStats().liveCount).toBe(MAX_LIVE_WEBGL_CONTEXTS)
    } finally {
      for (const dispose of disposers) dispose()
    }
  })

  it('defers hidden sub-tabs via initialActive:false, releases immediately on setActive(false) / workspace hide / document.hidden, and keeps popouts live', async () => {
    const ssisLayer = document.createElement('div')
    ssisLayer.setAttribute('data-workspace', 'ssis')
    document.body.append(ssisLayer)

    const popoutLayer = document.createElement('div')
    popoutLayer.setAttribute('data-workspace', 'ssis-popout')
    document.body.append(popoutLayer)

    // 3 sub-tabs in one package (Control Flow active; Data Flow & Event Handlers inactive).
    const cf = makeSsisEngine(sizedRoot(800, 500, ssisLayer), true)
    const df = makeSsisEngine(sizedRoot(800, 500, ssisLayer), false)
    const eh = makeSsisEngine(sizedRoot(800, 500, ssisLayer), false)
    const popped = makeSsisEngine(sizedRoot(800, 500, popoutLayer), true)

    try {
      await flushMicrotasks()
      // Only 1 context for the 3-subtab Main package + 1 for the popped-out package = 2 total (not 4).
      expect(getWebGLBudgetStats().liveCount).toBe(2)

      // Switch Main package sub-tab from Control Flow -> Data Flow: CF releases synchronously, DF acquires -> still 2 total.
      cf.setActive(false)
      df.setActive(true)
      await flushMicrotasks()
      expect(getWebGLBudgetStats().liveCount).toBe(2)

      // Switch Main Window to SQL Workbench: Main SSIS contexts drop to 0, popout stays live (1).
      setWorkspaceHidden('ssis', true)
      expect(getWebGLBudgetStats().liveCount).toBe(1)

      // Switch back to SSIS Studio: active DF sub-tab rehydrates, hidden CF/EH remain deferred (2 total).
      setWorkspaceHidden('ssis', false)
      await flushMicrotasks()
      expect(getWebGLBudgetStats().liveCount).toBe(2)

      // Hide document (window minimized): all contexts in that document release immediately to 0.
      const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
      expect(getWebGLBudgetStats().liveCount).toBe(0)

      // Restore document: active Main DF + popout rehydrate cleanly (2 total).
      hiddenSpy.mockReturnValue(false)
      document.dispatchEvent(new Event('visibilitychange'))
      await flushMicrotasks()
      expect(getWebGLBudgetStats().liveCount).toBe(2)
      hiddenSpy.mockRestore()
    } finally {
      cf.dispose()
      df.dispose()
      eh.dispose()
      popped.dispose()
    }
  })

  it('caps 12+ mixed SsisCanvasEngine + PlanCanvas + FlowCanvas at 10 with 3-tier focus/telemetry/LRU overflow, synchronous onDraw 2D snapshots, React-safe DOM swap, and guarded TexturePool.clear', async () => {
    const cleanups: (() => void)[] = []
    const roots: HTMLDivElement[] = []
    const canvases: Array<{ dispose(): void; setLiveTelemetry(active: boolean): void }> = []

    try {
      // Mount 12 mixed canvases (4 SSIS + 4 PlanCanvas + 4 FlowCanvas) with a sibling DOM child in FlowCanvas's root.
      for (let i = 0; i < 12; i++) {
        const root = sizedRoot()
        if (i % 3 === 2) {
          const sibling = document.createElement('button')
          sibling.className = 'agent-flow-item'
          root.append(sibling)
        }
        roots.push(root)
        const c = i % 3 === 0 ? makeSsisEngine(root) : i % 3 === 1 ? makePlanCanvas(root) : makeFlowCanvas(root)
        canvases.push(c)
        cleanups.push(() => c.dispose())
        await flushMicrotasks()
      }

      // Strictly capped at 10 live contexts; 2 oldest were evicted to 2D snapshots without wiping React sibling DOM nodes.
      expect(getWebGLBudgetStats().liveCount).toBe(MAX_LIVE_WEBGL_CONTEXTS)
      expect(gpu.drawImageCalls).toBeGreaterThanOrEqual(2)
      expect(roots[0]!.querySelector('canvas[data-pixi-snapshot="true"]')).not.toBeNull()
      // React-managed .agent-flow-item sibling inside FlowCanvas root is untouched.
      expect(roots[2]!.querySelector('.agent-flow-item')).not.toBeNull()
      // Order check: destroy() always runs before loseContext() so Pixi teardown completes cleanly.
      const firstDestroy = gpu.destroyOrder.indexOf('destroy')
      const firstLose = gpu.destroyOrder.indexOf('loseContext')
      expect(firstDestroy).toBeGreaterThanOrEqual(0)
      expect(firstLose).toBeGreaterThan(firstDestroy)
      // Global TexturePool.clear(true) was NEVER called while live contexts remained!
      expect(gpu.texturePoolClearCalls).toBe(0)

      // Mark all 10 live surfaces (indices 2..11) as Tier 2 live telemetry; auto-rehydrate on evicted Tier 3 (index 0)
      // must NOT evict Tier 2 surfaces and must stay evicted without firing onFailed.
      for (let i = 2; i < 12; i++) canvases[i]!.setLiveTelemetry(true)
      winCallbacks.resizeCallbacks.get(roots[0]!)?.()
      await flushMicrotasks()
      expect(roots[0]!.querySelector('canvas[data-pixi-snapshot="true"]')).not.toBeNull()
      expect(getWebGLBudgetStats().liveCount).toBe(MAX_LIVE_WEBGL_CONTEXTS)

      // Direct user interaction (pointerdown -> Tier 1) on index 0 DOES evict LRU Tier 2 (index 2) and rehydrates index 0!
      roots[0]!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }))
      await flushMicrotasks()
      expect(roots[0]!.querySelector('canvas[data-pixi-snapshot="true"]')).toBeNull()
      expect(roots[2]!.querySelector('canvas[data-pixi-snapshot="true"]')).not.toBeNull()
      // Sibling .agent-flow-item on index 2 STILL survives eviction!
      expect(roots[2]!.querySelector('.agent-flow-item')).not.toBeNull()
      expect(getWebGLBudgetStats().liveCount).toBe(MAX_LIVE_WEBGL_CONTEXTS)
    } finally {
      for (const dispose of cleanups) dispose()
    }
    // Once all 12 canvases are disposed (0 live remaining), TexturePool.clear(true) runs cleanly.
    expect(getWebGLBudgetStats().liveCount).toBe(0)
    expect(gpu.texturePoolClearCalls).toBeGreaterThanOrEqual(1)
  })

  it('clears drag pin on contextmenu, right-click pointerdown, and adopted owner window blur, handles snapshot-less fallback, and debounces hover rehydration', async () => {
    vi.useFakeTimers()
    const onFailed = vi.fn()
    const popout = new HappyWindow()
    const popoutWin = popout as unknown as Window
    const hosts: PixiCanvasHost[] = []

    try {
      // 1. Test snapshot-less fallback when getContext('2d') returns null: app.canvas is removed cleanly with no stale node.
      gpu.context2dAvailable = false
      const noSnapRoot = sizedRoot()
      const noSnap = new PixiCanvasHost({
        root: noSnapRoot, onReady() {}, onDraw() {}, onFailed
      })
      hosts.push(noSnap)
      await flushMicrotasks()
      expect(noSnapRoot.querySelectorAll('canvas')).toHaveLength(1)
      noSnap.setActive(false)
      expect(noSnapRoot.querySelectorAll('canvas')).toHaveLength(0)
      expect(onFailed).not.toHaveBeenCalled()
      noSnap.dispose()
      hosts.pop()
      gpu.context2dAvailable = true

      // 2. Test debounced hover (~150 ms) vs pointerleave cancel and drag-pin release on contextmenu + adopted window blur.
      const host0Root = sizedRoot()
      const host0 = new PixiCanvasHost({ root: host0Root, onReady() {}, onDraw() {}, onFailed })
      hosts.push(host0)
      await flushMicrotasks()

      // Adopt host0 into popoutWin, start drag, then blur popoutWin -> clears drag pin!
      popoutWin.document.body.append(host0Root)
      for (const cb of winCallbacks.adoptListeners) cb()
      host0Root.dispatchEvent(new PointerEvent('pointerdown', { button: 0 }))
      popoutWin.dispatchEvent(new Event('blur'))
      // Also test contextmenu clears drag pin (mid-drag right-click opening native menu without pointerup on root).
      host0Root.dispatchEvent(new PointerEvent('pointerdown', { button: 0 }))
      host0Root.dispatchEvent(new Event('contextmenu'))
      // Also test secondary-button pointerdown clears drag pin.
      host0Root.dispatchEvent(new PointerEvent('pointerdown', { button: 0 }))
      host0Root.dispatchEvent(new PointerEvent('pointerdown', { button: 2 }))

      // Fill 10 more hosts so host0 (now unpinned, non-focused, non-dragging) gets evicted cleanly!
      for (let i = 0; i < 10; i++) {
        const r = sizedRoot()
        const h = new PixiCanvasHost({ root: r, onReady() {}, onDraw() {}, onFailed })
        hosts.push(h)
        await flushMicrotasks()
      }
      expect(host0.state).toBe('evicted')
      expect(getWebGLBudgetStats().liveCount).toBe(MAX_LIVE_WEBGL_CONTEXTS)

      // Hover enter then leave before 150 ms does NOT rehydrate host0.
      host0Root.dispatchEvent(new Event('pointerenter'))
      vi.advanceTimersByTime(80)
      host0Root.dispatchEvent(new Event('pointerleave'))
      vi.advanceTimersByTime(200)
      await flushMicrotasks()
      expect(host0.state).toBe('evicted')

      // Hover enter sustained past 150 ms DOES rehydrate host0 (evicting a Tier 3 idle canvas).
      host0Root.dispatchEvent(new Event('pointerenter'))
      vi.advanceTimersByTime(160)
      await flushMicrotasks()
      expect(host0.state).toBe('live')
      expect(onFailed).not.toHaveBeenCalled()
    } finally {
      for (const h of hosts) h.dispose()
      await popout.happyDOM.close()
    }
  })

  it('ComponentIconTextureCache.reset() destroys prior textures, ignores stale in-flight decodes, and allows fresh re-decode after rehydration', () => {
    const validPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2f0AAAAASUVORK5CYII='
    const pendingImages: IconImageLike[] = []
    const destroyedTextures: DisposableTexture[] = []
    const onReady = vi.fn()

    const cache = new ComponentIconTextureCache({
      onTextureReady: onReady,
      createImage: () => {
        const img: IconImageLike = { src: '', naturalWidth: 16, naturalHeight: 16, onload: null, onerror: null }
        pendingImages.push(img)
        return img
      },
      createTexture: () => {
        const tex: DisposableTexture = { destroy: vi.fn(() => { destroyedTextures.push(tex) }) }
        return tex
      }
    })

    // Start async load in epoch 0, then reset() before onload fires (simulating WebGL release/eviction).
    expect(cache.getOrLoad(validPng)).toBeUndefined()
    expect(pendingImages).toHaveLength(1)
    cache.reset()
    expect(cache.size).toBe(0)

    // Stale onload from epoch 0 is ignored and does NOT populate the cache or fire onTextureReady.
    pendingImages[0]!.onload?.(new Event('load'))
    expect(cache.size).toBe(0)
    expect(onReady).not.toHaveBeenCalled()

    // Rehydration (epoch 1) decodes cleanly and caches the new texture.
    expect(cache.getOrLoad(validPng)).toBeUndefined()
    expect(pendingImages).toHaveLength(2)
    pendingImages[1]!.onload?.(new Event('load'))
    expect(onReady).toHaveBeenCalledTimes(1)
    const readyTex = cache.getOrLoad(validPng)
    expect(readyTex).toBeDefined()

    // Next reset() destroys the ready texture while keeping cache usable.
    cache.reset()
    expect(destroyedTextures).toContain(readyTex)
    expect(cache.size).toBe(0)
    cache.dispose()
  })

  it('queues reactivation while a superseded init is still inFlight without double app.init() or slot corruption', async () => {
    gpu.deferInit = true
    const onFailed = vi.fn()
    const ssisLayer = document.createElement('div')
    ssisLayer.setAttribute('data-workspace', 'ssis')
    document.body.append(ssisLayer)
    const root = sizedRoot()
    ssisLayer.append(root)
    const host = new PixiCanvasHost({ root, onReady() {}, onDraw() {}, onFailed })
    try {
      expect(host.state).toBe('initializing')
      expect(gpu.createdApps).toBe(1)
      expect(getWebGLBudgetStats().inFlightInitCount).toBe(1)

      // Cancel init while still pending, then trigger a SECOND release via setWorkspaceHidden('ssis', true)
      // before app1.init() settles -> inFlightInitCount must remain 1 until app1 resolves!
      host.setActive(false)
      expect(host.state).toBe('deferred')
      setWorkspaceHidden('ssis', true)
      expect(getWebGLBudgetStats().inFlightInitCount).toBe(1)

      // Reactivate before app1.init() settles -> must queue without spawning a second concurrent Application.
      setWorkspaceHidden('ssis', false)
      host.setActive(true)
      expect(gpu.createdApps).toBe(1)
      expect(getWebGLBudgetStats().inFlightInitCount).toBe(1)
      expect(getWebGLBudgetStats().pendingQueueLength).toBe(1)

      // Resolve superseded app1 -> destroyed cleanly, slot released, queued drain starts app2 cleanly.
      gpu.deferInit = false
      gpu.deferredInits.shift()!()
      await flushMicrotasks()
      await flushMicrotasks()

      expect(gpu.createdApps).toBe(2)
      expect(gpu.destroyedApps).toBe(1)
      expect(host.state).toBe('live')
      expect(getWebGLBudgetStats().liveCount).toBe(1)
      expect(getWebGLBudgetStats().inFlightInitCount).toBe(0)
      expect(onFailed).not.toHaveBeenCalled()
    } finally {
      setWorkspaceHidden('ssis', false)
      host.dispose()
      ssisLayer.remove()
      expect(getWebGLBudgetStats().liveCount).toBe(0)
    }
  })

  it('releases WebGL budget slots cleanly on webglcontextlost and when onReady throws', async () => {
    // 1. webglcontextlost releases the live slot immediately (liveCount drops to 0 before dispose()).
    const onLost = vi.fn()
    const onReleaseLost = vi.fn()
    const lostHost = new PixiCanvasHost({
      root: sizedRoot(),
      onReady() {},
      onRelease: onReleaseLost,
      onDraw() {},
      onFailed: onLost
    })
    await flushMicrotasks()
    expect(getWebGLBudgetStats().liveCount).toBe(1)
    lostHost.app!.canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
    expect(onLost).toHaveBeenCalledTimes(1)
    expect(onReleaseLost).toHaveBeenCalledTimes(1)
    expect(lostHost.state).toBe('failed')
    expect(lostHost.app).toBeUndefined()
    expect(getWebGLBudgetStats().liveCount).toBe(0)
    lostHost.dispose()

    // 2. Throwing inside onReady after markLive releases the live slot and invokes onFailed once.
    const onReadyFailed = vi.fn()
    const onReadyRelease = vi.fn()
    const throwHost = new PixiCanvasHost({
      root: sizedRoot(),
      onReady() { throw new Error('scene init failed') },
      onRelease: onReadyRelease,
      onDraw() {},
      onFailed: onReadyFailed
    })
    await flushMicrotasks()
    expect(onReadyFailed).toHaveBeenCalledTimes(1)
    expect(onReadyRelease).toHaveBeenCalledTimes(1)
    expect(throwHost.state).toBe('failed')
    expect(throwHost.app).toBeUndefined()
    expect(getWebGLBudgetStats().liveCount).toBe(0)
    expect(getWebGLBudgetStats().inFlightInitCount).toBe(0)
    throwHost.dispose()
  })
})
