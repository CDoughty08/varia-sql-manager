// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Window as HappyWindow } from 'happy-dom'
import { resetPixiWorkspaceState, setWorkspaceHidden } from '../src/renderer/src/core/pixi-lifecycle'
import { windows } from '../src/renderer/src/core/windows'

const gpu = vi.hoisted(() => ({
  limit: 0,
  allocatable: 0,
  initError: null as Error | null,
  texts: new Set<{ destroy(): void }>(),
  tickerStopped: 0
}))

vi.mock('pixi.js/unsafe-eval', () => ({}))
vi.mock('pixi.js', () => {
  class Container {
    children: unknown[] = []
    position = { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y } }
    scale = { x: 1, y: 1, set(x: number, y = x) { this.x = x; this.y = y } }
    addChild(...items: unknown[]) { this.children.push(...items) }
    destroy() {}
  }
  class Graphics extends Container {
    context: { save(): unknown; scale(): unknown; translate(): unknown; setTransform(): unknown; path(): unknown; stroke(): unknown; restore(): unknown }
    visible = true
    constructor() {
      super()
      const ctx = {
        save() { return ctx },
        scale() { return ctx },
        translate() { return ctx },
        setTransform() { return ctx },
        path() { return ctx },
        stroke: (...args: unknown[]) => { this.stroke(...(args as [])); return ctx },
        restore() { return ctx }
      }
      this.context = ctx
    }
    clear() { return this }
    rect() { return this }
    roundRect() { return this }
    circle() { return this }
    poly() { return this }
    fill() { return this }
    stroke() { return this }
    moveTo() { return this }
    lineTo() { return this }
    quadraticCurveTo() { return this }
    bezierCurveTo() { return this }
    closePath() { return this }
  }
  class Sprite extends Container {
    texture: unknown
    width = 0
    height = 0
    alpha = 1
    visible = true
    roundPixels = false
    constructor(texture?: unknown) {
      super()
      this.texture = texture
    }
    destroy() {}
  }
  class TilingSprite extends Sprite {
    tilePosition = { x: 0, y: 0, set(x: number, y: number) { this.x = x; this.y = y } }
    tileScale = { x: 1, y: 1, set(x: number, y = x) { this.x = x; this.y = y } }
    constructor(opts?: { texture?: unknown; width?: number; height?: number }) {
      super(opts?.texture)
      if (opts?.width !== undefined) this.width = opts.width
      if (opts?.height !== undefined) this.height = opts.height
    }
  }
  class Texture {
    static EMPTY = new Texture()
    destroy() {}
  }
  class ImageSource {
    constructor(_opts?: unknown) {}
  }
  class TextStyle {
    fill = ''
    fontSize = 12
    fontWeight = '400'
    constructor(options?: { fontSize?: number; fontWeight?: string }) {
      if (options?.fontSize) this.fontSize = options.fontSize
      if (options?.fontWeight) this.fontWeight = options.fontWeight
    }
    clone() { return new TextStyle({ fontSize: this.fontSize, fontWeight: this.fontWeight }) }
    destroy() {}
  }
  class Text extends Container {
    text = ''
    style: TextStyle
    visible = true
    alpha = 1
    resolution = 1
    roundPixels: boolean
    anchor = { x: 0, y: 0, set(x: number, y = x) { this.x = x; this.y = y } }
    constructor(options: { text?: string; style: TextStyle; roundPixels: boolean }) {
      super()
      this.text = options.text ?? ''
      this.style = options.style
      this.roundPixels = options.roundPixels
      gpu.texts.add(this)
    }
    destroy() { gpu.texts.delete(this) }
  }
  class Application {
    stage = new Container()
    canvas = document.createElement('canvas')
    ticker = { stop() { gpu.tickerStopped++ } }
    renderer = (canvas => {
      const size = (pixels: number) => Math.max(1, Math.min(pixels, gpu.allocatable || gpu.limit))
      const renderer = {
        resolution: 1,
        canvasText: { _activeTextures: {} as Record<string, unknown> },
        gl: gpu.limit
          ? {
              MAX_RENDERBUFFER_SIZE: 1,
              MAX_TEXTURE_SIZE: 2,
              MAX_VIEWPORT_DIMS: 3,
              isContextLost: () => false,
              getParameter: (name: number) => (name === 3 ? [gpu.limit, gpu.limit] : gpu.limit),
              get drawingBufferWidth() { return size(canvas.width) },
              get drawingBufferHeight() { return size(canvas.height) }
            }
          : undefined,
        resize(width: number, height: number, resolution: number) {
          renderer.resolution = resolution
          canvas.width = Math.round(width * resolution)
          canvas.height = Math.round(height * resolution)
        },
        render() {}
      }
      return renderer
    })(this.canvas)
    init() { return gpu.initError ? Promise.reject(gpu.initError) : Promise.resolve() }
    render() {}
    destroy() {}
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
    TexturePool: { clear: vi.fn() }
  }
})

vi.mock('../src/renderer/src/core/windows', () => ({
  observeResize: () => ({ dispose() {} }),
  observeIntersection: () => ({ dispose() {} }),
  windowOf: (node: Node) => node.ownerDocument?.defaultView ?? window,
  windows: { onDidAdopt: vi.fn(() => ({ dispose() {} })) }
}))

import { Container, Graphics, TextStyle, Texture } from 'pixi.js'
import {
  PixiCanvasHost,
  computeTextResolution,
  createCrispLabelPool,
  placeCrispLabel,
  prunePixiTextCache,
  quantizeTextResolution,
  snapWorldPosition
} from '../src/renderer/src/core/pixi-canvas'
import { buildControlFlowScene } from '../src/renderer/src/ssis-studio/canvas/ControlFlowGraph'
import { ssisSystemColors } from '../src/renderer/src/ssis-studio/canvas/canvas-colors'
import { buildDataFlowScene } from '../src/renderer/src/ssis-studio/canvas/DataFlowGraph'
import { SsisCanvasEngine, type SsisCanvasColors, type SsisCanvasOptions } from '../src/renderer/src/ssis-studio/canvas/SsisCanvasEngine'
import { DeadlockCanvas, deadlockSystemColors } from '../src/renderer/src/deadlocks/DeadlockCanvas'
import { layoutDeadlockGraph } from '../src/renderer/src/deadlocks/layout'
import type { DeadlockGraph } from '../src/shared/deadlocks/schema'
import type { SsisDataFlowComponentDto, SsisDataFlowPathDto } from '../src/shared/ssis-studio/dataflow'
import { ssisExecutableKinds } from '../src/shared/ssis-studio/graph'

beforeEach(() => {
  gpu.limit = 0
  gpu.allocatable = 0
  gpu.initError = null
  gpu.texts.clear()
  gpu.tickerStopped = 0
  resetPixiWorkspaceState()
})

afterEach(() => {
  resetPixiWorkspaceState()
})

describe('shared PixiJS clarity helpers (PR 8G)', () => {
  it('computeTextResolution preserves sub-1x zoom scales without clamping up to 1 and bounds to [0.25, 4]', () => {
    // Zoomed-out labels on 1x DPI MUST rasterize natively at < 1 resolution (no WebGL bilinear downscale blur).
    expect(computeTextResolution(1, 0.65)).toBeCloseTo(0.65)
    expect(computeTextResolution(1, 0.5)).toBeCloseTo(0.5)
    expect(computeTextResolution(1.25, 0.65)).toBeCloseTo(0.8125)
    expect(computeTextResolution(2, 0.65)).toBeCloseTo(1.3)
    expect(computeTextResolution(1, 1)).toBe(1)
    expect(computeTextResolution(2, 1.5)).toBe(3)
    // Safe lower & upper bounds.
    expect(computeTextResolution(1, 0.1)).toBe(0.25)
    expect(computeTextResolution(0.5, 0.2)).toBe(0.25)
    expect(computeTextResolution(2, 3)).toBe(4)
    expect(computeTextResolution(3, 3)).toBe(4)
    // Non-finite or non-positive inputs clamp safely to the floor.
    expect(computeTextResolution(1, 0)).toBe(0.25)
    expect(computeTextResolution(Number.NaN, 1)).toBe(0.25)
    expect(computeTextResolution(1, -2)).toBe(0.25)
  })

  it('quantizeTextResolution snaps to coarse buckets during active zoom and clamps safely', () => {
    expect(quantizeTextResolution(1, 0.2)).toBe(0.25)
    expect(quantizeTextResolution(1, 0.45)).toBe(0.5)
    expect(quantizeTextResolution(1, 0.68)).toBe(0.75)
    expect(quantizeTextResolution(1, 0.94)).toBe(1)
    expect(quantizeTextResolution(1, 1.08)).toBe(1)
    expect(quantizeTextResolution(1, 1.42)).toBe(1.5)
    expect(quantizeTextResolution(1, 1.85)).toBe(2)
    expect(quantizeTextResolution(2, 1.4)).toBe(3)
    expect(quantizeTextResolution(2, 2.5)).toBe(4)
    expect(quantizeTextResolution(1, 0)).toBe(0.25)
    expect(quantizeTextResolution(Number.NaN, 1)).toBe(0.25)
  })

  it('placeCrispLabel enforces roundPixels, anchor (0, 0), and integer positions for odd-width centered & right-aligned labels', () => {
    const layer = new Container()
    const baseStyle = new TextStyle()
    const pool = createCrispLabelPool(layer, baseStyle, 4)
    pool.begin()
    const sprite = pool.get('badge')

    // Simulate a sprite whose anchor was previously fractional (0.5).
    sprite.anchor.set(0.5, 0.5)
    sprite.roundPixels = false

    // Odd-width text: 5 chars * 7 px = 35 px (half = 17.5 px) at centered x = 100, fractional y = 24.5.
    const measure = vi.fn((text: string) => text.length * 7)
    placeCrispLabel(sprite, 'Ready', 100, 24.5, baseStyle, 0.65, 0.5, measure, 0.8)

    expect(sprite.roundPixels).toBe(true)
    expect(sprite.anchor.x).toBe(0)
    expect(sprite.anchor.y).toBe(0)
    // 100 - 17.5 = 82.5 -> Math.round(82.5) = 83 (integer, zero .5 px blur!)
    expect(sprite.position.x).toBe(83)
    expect(Number.isInteger(sprite.position.x)).toBe(true)
    expect(sprite.position.y).toBe(25)
    expect(Number.isInteger(sprite.position.y)).toBe(true)
    expect(sprite.resolution).toBe(0.65)
    expect(sprite.alpha).toBe(0.8)
    expect(sprite.visible).toBe(true)
    expect(measure).toHaveBeenCalledTimes(1)

    // Right-aligned label (anchorX = 1) with fractional coordinate snaps to integer too.
    placeCrispLabel(sprite, 'OK', 150.4, 40.6, baseStyle, 1.3, 1, () => 19.7, 1)
    expect(sprite.anchor.x).toBe(0)
    expect(sprite.position.x).toBe(Math.round(150.4 - 19.7))
    expect(sprite.position.y).toBe(41)

    // Left-aligned label (anchorX = 0) does NOT invoke measureWidth.
    measure.mockClear()
    placeCrispLabel(sprite, 'Task A', 32.4, 13.2, baseStyle, 1.3, 0, measure, 1)
    expect(measure).not.toHaveBeenCalled()
    expect(sprite.position.x).toBe(32)
    expect(sprite.position.y).toBe(13)

    pool.dispose()
    expect(gpu.texts.size).toBe(0)
  })

  it('snapWorldPosition snaps camera offsets cleanly to the physical device pixel grid', () => {
    const world = new Container()

    // 1x DPR: snaps to integer CSS pixels.
    snapWorldPosition(world, { x: 10.4, y: -23.6, scale: 0.65 }, 1)
    expect(world.position.x).toBe(10)
    expect(world.position.y).toBe(-24)
    expect(world.scale.x).toBe(0.65)

    // 2x DPR: snaps to 0.5 CSS px increments (= exact 1 physical device pixel).
    snapWorldPosition(world, { x: 10.26, y: -23.74, scale: 0.65 }, 2)
    expect(world.position.x).toBe(10.5)
    expect(world.position.y).toBe(-23.5)
    expect(world.scale.x).toBe(0.65)

    // 1.25x DPR: snaps to 0.8 CSS px increments (= exact 1 physical device pixel).
    snapWorldPosition(world, { x: 10.3, y: 5.1, scale: 1 }, 1.25)
    expect(world.position.x).toBeCloseTo(Math.round(10.3 * 1.25) / 1.25)
    expect(world.position.y).toBeCloseTo(Math.round(5.1 * 1.25) / 1.25)
  })

  it('prunePixiTextCache deletes null entries without touching live textures', () => {
    const cache: Record<string, unknown> = {
      liveA: { texture: {}, usageCount: 2 },
      retired1: null,
      liveB: { texture: {}, usageCount: 1 },
      retired2: null
    }
    prunePixiTextCache({ renderer: { canvasText: { _activeTextures: cache } } })
    expect(Object.keys(cache)).toEqual(['liveA', 'liveB'])
    // Safe no-op when renderer or cache is absent.
    expect(() => prunePixiTextCache({})).not.toThrow()
    expect(() => prunePixiTextCache({ renderer: { canvasText: { _activeTextures: null } } })).not.toThrow()
  })
})

describe('PixiCanvasHost lifecycle (PR 8G)', () => {
  it('watches DPR changes, follows popout adoption, and cleans up media-query listeners on dispose', async () => {
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 960, configurable: true })
    Object.defineProperty(root, 'clientHeight', { value: 640, configurable: true })
    document.body.append(root)

    const popout = new HappyWindow()
    const target = popout as unknown as Window
    const targetDoc = target.document

    const mainDpr = vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1)
    const popoutDpr = vi.spyOn(target, 'devicePixelRatio', 'get').mockReturnValue(2)
    const mainQueries: EventTarget[] = []
    const popoutQueries: EventTarget[] = []
    const mkQuery = (list: EventTarget[]) => {
      const targetQuery = new EventTarget()
      list.push(targetQuery)
      return targetQuery as MediaQueryList
    }
    const mainMedia = vi.spyOn(window, 'matchMedia').mockImplementation(() => mkQuery(mainQueries))
    const popoutMedia = vi.spyOn(target, 'matchMedia').mockImplementation(() => mkQuery(popoutQueries))
    const mainRaf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const popoutRaf = vi.spyOn(target, 'requestAnimationFrame').mockReturnValue(2)

    const onReady = vi.fn()
    const onResize = vi.fn()
    const onInitialized = vi.fn()
    const onSuspend = vi.fn()
    const onFailed = vi.fn()

    const host = new PixiCanvasHost({
      root,
      onReady,
      onResize,
      onInitialized,
      onSuspend,
      onDraw() {},
      onFailed
    })
    let disposed = false
    try {
      await Promise.resolve()
      expect(onReady).toHaveBeenCalledTimes(1)
      expect(onInitialized).toHaveBeenCalledTimes(1)
      expect(host.app!.canvas.getAttribute('aria-hidden')).toBe('true')
      expect(host.app!.renderer.resolution).toBe(1)

      // Display scale changes on main window.
      mainDpr.mockReturnValue(1.5)
      mainQueries[0]!.dispatchEvent(new Event('change'))
      expect(host.app!.renderer.resolution).toBe(1.5)
      expect(mainMedia).toHaveBeenLastCalledWith('(resolution: 1.5dppx)')

      // Move canvas root into popout window -> adoption swaps listeners & DPR.
      const prevQuery = mainQueries.at(-1)!
      const removePrev = vi.spyOn(prevQuery, 'removeEventListener')
      targetDoc.body.append(root)
      vi.mocked(windows.onDidAdopt).mock.calls.at(-1)![0]()
      expect(removePrev).toHaveBeenCalledWith('change', expect.any(Function))
      expect(onSuspend).toHaveBeenCalledTimes(1)
      expect(host.owner).toBe(target)
      expect(host.app!.renderer.resolution).toBe(2)
      expect(popoutMedia).toHaveBeenLastCalledWith('(resolution: 2dppx)')

      const removePopout = vi.spyOn(popoutQueries.at(-1)!, 'removeEventListener')
      host.dispose()
      disposed = true
      expect(removePopout).toHaveBeenCalledWith('change', expect.any(Function))
      expect(onFailed).not.toHaveBeenCalled()
    } finally {
      if (!disposed) host.dispose()
      root.remove()
      await popout.happyDOM.close()
      mainDpr.mockRestore()
      popoutDpr.mockRestore()
      mainMedia.mockRestore()
      popoutMedia.mockRestore()
      mainRaf.mockRestore()
      popoutRaf.mockRestore()
    }
  })

  it('pauses on workspace hide, resumes via registerPixiSurface, and enforces ignoreZeroSize & backing-store fallback', async () => {
    const layer = document.createElement('div')
    layer.setAttribute('data-workspace', 'ssis')
    const root = document.createElement('div')
    const size = { width: 1200, height: 600 }
    Object.defineProperty(root, 'clientWidth', { get: () => size.width })
    Object.defineProperty(root, 'clientHeight', { get: () => size.height })
    layer.append(root)
    document.body.append(layer)

    const dpr = vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(3)
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const cancelRaf = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    gpu.limit = 16384

    const onResize = vi.fn()
    const onFailed = vi.fn()
    const onCancelFrame = vi.fn()

    const host = new PixiCanvasHost({
      root,
      ignoreZeroSize: true,
      onReady() {},
      onResize,
      onDraw() {},
      onFailed,
      onCancelFrame
    })

    try {
      await Promise.resolve()
      expect(host.app!.renderer.resolution).toBe(3)
      expect(onResize).toHaveBeenCalledTimes(1)

      // Zero-size resize is ignored when ignoreZeroSize is true.
      size.width = 0
      size.height = 0
      host.resize()
      expect(onResize).toHaveBeenCalledTimes(1)
      expect(host.width).toBe(1200)

      // Workspace hidden pauses ticker, releases WebGL context, cancels frames, and blocks resize.
      size.width = 6000
      size.height = 600
      setWorkspaceHidden('ssis', true)
      expect(host.workspaceHidden).toBe(true)
      expect(host.app).toBeUndefined()
      expect(gpu.tickerStopped).toBeGreaterThanOrEqual(1)
      expect(onCancelFrame).toHaveBeenCalled()
      host.resize()
      expect(onResize).toHaveBeenCalledTimes(1)

      // Workspace visible rehydrates asynchronously and caps resolution to backingLimit (16384 / 6000).
      setWorkspaceHidden('ssis', false)
      expect(host.workspaceHidden).toBe(false)
      await Promise.resolve()
      expect(host.app!.renderer.resolution).toBeCloseTo(16384 / 6000)

      // Silent browser allocation clamp (8192) triggers fallback resize to actual drawingBufferWidth / width.
      gpu.allocatable = 8192
      host.resize()
      expect(host.app!.renderer.resolution).toBeCloseTo(8192 / 6000)
      expect(onFailed).not.toHaveBeenCalled()

      // Unrecoverable allocation mismatch invokes onFailed.
      const gl = (host.app!.renderer as unknown as { gl: { drawingBufferWidth: number } }).gl
      Object.defineProperty(gl, 'drawingBufferWidth', { configurable: true, value: 0 })
      host.resize()
      expect(onFailed).toHaveBeenCalledTimes(1)
    } finally {
      host.dispose()
      layer.remove()
      dpr.mockRestore()
      raf.mockRestore()
      cancelRaf.mockRestore()
    }
  })

  it('invokes onFailed when WebGL initialization fails or context is lost', async () => {
    const root = document.createElement('div')
    const onFailed = vi.fn()
    gpu.initError = new Error('No WebGL')

    const failedHost = new PixiCanvasHost({
      root,
      onReady() {},
      onDraw() {},
      onFailed
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(onFailed).toHaveBeenCalledTimes(1)
    failedHost.dispose()

    // Now succeed init, then dispatch webglcontextlost.
    gpu.initError = null
    const onLost = vi.fn()
    const liveHost = new PixiCanvasHost({
      root,
      onReady() {},
      onDraw() {},
      onFailed: onLost
    })
    await Promise.resolve()
    liveHost.app!.canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }))
    expect(onLost).toHaveBeenCalledTimes(1)
    liveHost.dispose()
  })

  it('all three canvases adopt the shared PixiCanvasHost base and CSP unsafe-eval module', () => {
    const sharedSrc = readFileSync('src/renderer/src/core/pixi-canvas.ts', 'utf8')
    expect(sharedSrc).toContain("import 'pixi.js/unsafe-eval'")
    expect(sharedSrc).toContain('registerPixiSurface')
    expect(sharedSrc).toContain('this.workspaceSurface.sync()')
    expect(sharedSrc).toContain('computeTextResolution')
    expect(sharedSrc).toContain('snapWorldPosition')
    expect(sharedSrc).toContain('placeCrispLabel')
    expect(sharedSrc).toContain('prunePixiTextCache')

    for (const file of [
      'src/renderer/src/ssis-studio/canvas/SsisCanvasEngine.ts',
      'src/renderer/src/agent/FlowCanvas.ts',
      'src/renderer/src/plans/PlanCanvas.ts'
    ]) {
      const src = readFileSync(file, 'utf8')
      expect(src, file).toContain('PixiCanvasHost')
      expect(src, file).toContain('computeTextResolution')
      expect(src, file).toContain('snapWorldPosition')
      expect(src, file).toContain('placeCrispLabel')
      expect(src, file).toContain('prunePixiTextCache')
      expect(src, file).not.toContain("import 'pixi.js/unsafe-eval'")
    }
  })

  it('SsisCanvasEngine rasterizes zoomed-out labels below 1x, snaps world & centered badges to integer pixels, snaps icon sprites, and prunes null text cache entries', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 1200 })
    Object.defineProperty(root, 'clientHeight', { value: 700 })
    const colors: SsisCanvasColors = {
      isDark: true, canvas: '#141518', dots: '#2a2d35', card: '#1c1e24', cardHeader: '#22252d',
      containerBg: '#181a20', overlay: '#22252d', text: '#e6e8ee', textStrong: '#ffffff',
      muted: '#9aa0ae', border: '#313540', borderStrong: '#434857', accent: '#6e7bf2',
      accentSurface: '#262b4d', textAccent: '#9da7ff', selection: '#232844',
      success: '#34c77b', error: '#f05a5a', warning: '#e6a23c', blue: '#4da3ff', purple: '#a78bfa', teal: '#2dd4bf'
    }
    const scene = buildControlFlowScene(
      [
        {
          id: 't1',
          refId: 'Package\\Prepare Staging',
          dtsId: 't1',
          objectName: 'Prepare Staging',
          creationName: 'Microsoft.ExecuteSQLTask',
          kind: 'ExecuteSql',
          isContainer: false,
          disabled: false,
          delayValidation: false,
          hasDataFlow: false,
          dataFlowComponentCount: 0,
          propertyExpressions: [{ name: 'SqlStatementSource', expression: '"SELECT 1"' }],
          executables: [],
          precedenceConstraints: [],
          eventHandlers: []
        }
      ],
      [],
      { nodes: { 'Package\\Prepare Staging': { x: 100.4, y: 80.6, width: 228, height: 64 } }, annotations: [] }
    )
    const engine = new SsisCanvasEngine({
      root,
      scene,
      colors,
      selectedNodes: new Set(),
      selectedConstraints: new Set(),
      camera: { x: 25.3, y: 17.7, scale: 0.65 },
      interactionMode: 'select',
      onSelectNodes() {},
      onSelectConstraint() {},
      onToggleContainerCollapse() {},
      onPreviewDrag() {},
      onCommitDrag() {},
      onConnect() {},
      onDoubleClickNode() {},
      onDoubleClickConstraint() {},
      onCameraChanged() {},
      onFailed() { throw new Error('SsisCanvasEngine failed unexpectedly') }
    })
    type EngineInternals = {
      draw(): void
      world: { position: { x: number; y: number }; scale: { x: number } }
      app: { renderer: { resolution: number; canvasText: { _activeTextures: Record<string, unknown> } } }
      pool: { active: Map<string, { resolution: number; roundPixels: boolean; anchor: { x: number; y: number }; position: { x: number; y: number } }> }
      iconPool: { get(key: string): { texture: Texture; position: { x: number; y: number }; width: number; height: number; roundPixels: boolean } }
      iconTextures: { entries: Map<string, { state: 'ready'; texture: Texture }> }
    }
    const internals = engine as unknown as EngineInternals
    try {
      await Promise.resolve()
      // Inject a ready icon texture and a stale null entry in Pixi's text cache.
      const iconUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2f0AAAAASUVORK5CYII='
      const fakeTex = new Texture()
      internals.iconTextures.entries.set(iconUrl, { state: 'ready', texture: fakeTex })
      engine.update(scene, new Set(), new Set(), 'select', { t1: 'succeeded' }, () => iconUrl)
      internals.app.renderer.canvasText._activeTextures = { stale: null, live: { texture: {}, usageCount: 1 } }

      internals.draw()

      // 1. World position snapped to physical device pixel grid (res=1 -> integer 25, 18).
      expect(internals.world.position.x).toBe(25)
      expect(internals.world.position.y).toBe(18)
      expect(internals.world.scale.x).toBe(0.65)

      // 2. Every label rasterizes at exact 0.65 (NOT clamped to 1!), keeps anchor (0, 0), roundPixels=true, and integer coords.
      expect(internals.pool.active.size).toBeGreaterThanOrEqual(4) // title, sub, fx badge, OK status badge
      for (const sprite of internals.pool.active.values()) {
        expect(sprite.resolution).toBeCloseTo(0.65)
        expect(sprite.roundPixels).toBe(true)
        expect(sprite.anchor.x).toBe(0)
        expect(sprite.anchor.y).toBe(0)
        expect(Number.isInteger(sprite.position.x)).toBe(true)
        expect(Number.isInteger(sprite.position.y)).toBe(true)
      }

      // 3. Component icon sprite uses roundPixels=true and integer coordinates.
      const iconSprite = internals.iconPool.get('cfic:t1')
      expect(iconSprite.roundPixels).toBe(true)
      expect(Number.isInteger(iconSprite.position.x)).toBe(true)
      expect(Number.isInteger(iconSprite.position.y)).toBe(true)

      // 4. Null entries in Pixi 8's text cache were pruned.
      expect('stale' in internals.app.renderer.canvasText._activeTextures).toBe(false)
      expect('live' in internals.app.renderer.canvasText._activeTextures).toBe(true)

      // 5. Passing renamingNodeId suppresses WebGL title label (`t:t1`) while keeping subtitle (`s:t1`), then restores it on null.
      expect(internals.pool.active.has('t:t1')).toBe(true)
      expect(internals.pool.active.has('s:t1')).toBe(true)
      engine.update(scene, new Set(), new Set(), 'select', { t1: 'succeeded' }, () => iconUrl, undefined, undefined, undefined, 't1')
      internals.draw()
      expect(internals.pool.active.has('t:t1')).toBe(false)
      expect(internals.pool.active.has('s:t1')).toBe(true)
      engine.update(scene, new Set(), new Set(), 'select', { t1: 'succeeded' }, () => iconUrl, undefined, undefined, undefined, null)
      internals.draw()
      expect(internals.pool.active.has('t:t1')).toBe(true)
    } finally {
      engine.dispose()
      raf.mockRestore()
    }
  })

  it('SsisCanvasEngine writes a disabled task in the contrast theme\'s gray instead of fading it, and draws each badge over every line', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 1200 })
    Object.defineProperty(root, 'clientHeight', { value: 700 })
    const task = (id: string, disabled: boolean) => ({
      id, refId: `Package\\${id}`, dtsId: id, objectName: id, creationName: 'Microsoft.ExecuteSQLTask', kind: 'ExecuteSql' as const, isContainer: false, disabled, delayValidation: false,
      hasDataFlow: false, dataFlowComponentCount: 0, propertyExpressions: [], executables: [], precedenceConstraints: [], eventHandlers: []
    })
    const after = (toId: string) => ({
      id: `to ${toId}`, refId: toId, dtsId: toId, objectName: toId, fromId: 'Load', toId, fromRefId: 'Package\\Load', toRefId: `Package\\${toId}`, value: 'Failure' as const, evalOp: 'Constraint' as const, logicalAnd: true, disabled: false
    })
    const scene = buildControlFlowScene([task('Load', false), task('On', false), task('Off', true)], [after('On'), after('Off')], { nodes: {}, annotations: [] }, 'Package', undefined, true)
    const system = ssisSystemColors({ text: 'rgb(1, 1, 1)', canvas: 'rgb(2, 2, 2)', gray: 'rgb(3, 3, 3)', highlight: 'rgb(4, 4, 4)' })
    const engine = new SsisCanvasEngine({
      root, scene, colors: system, selectedNodes: new Set(), selectedConstraints: new Set(), camera: { x: 0, y: 0, scale: 1 }, interactionMode: 'select',
      onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {}, onPreviewDrag() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {},
      onFailed() { throw new Error('SsisCanvasEngine failed unexpectedly') }
    })
    const internals = engine as unknown as {
      draw(): void
      drawConstraint(...args: unknown[]): void
      drawConstraintBadge(...args: unknown[]): void
      pool: { active: Map<string, { alpha: number; style: { fill: string } }> }
    }
    try {
      await Promise.resolve()
      const lines = vi.spyOn(internals, 'drawConstraint'), badges = vi.spyOn(internals, 'drawConstraintBadge')
      internals.draw()
      const title = (id: string) => { const { alpha, style } = internals.pool.active.get(`t:${id}`)!; return { alpha, fill: style.fill } }
      expect([title('On'), title('Off')]).toEqual([{ alpha: 1, fill: system.text }, { alpha: 1, fill: system.faded!.text }])
      expect([lines.mock.calls.length, badges.mock.calls.length]).toEqual([2, 2])
      expect(Math.max(...lines.mock.invocationCallOrder)).toBeLessThan(Math.min(...badges.mock.invocationCallOrder))
      engine.colors({ ...system, faded: undefined })
      internals.draw()
      expect(title('Off').fill).toBe(system.text)
      expect(title('Off').alpha).toBeLessThan(1)
    } finally {
      engine.dispose()
      raf.mockRestore()
    }
  })

  /** What an SSIS canvas in the system colors strokes and writes, for what `options` say. */
  const contrastDrawing = async (options: Partial<SsisCanvasOptions>, scale = 1) => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 1200 })
    Object.defineProperty(root, 'clientHeight', { value: 700 })
    const engine = new SsisCanvasEngine({
      root, scene: buildControlFlowScene([], [], { nodes: {}, annotations: [] }), colors: contrast, selectedNodes: new Set(), selectedConstraints: new Set(), camera: { x: 0, y: 0, scale }, interactionMode: 'select',
      onSelectNodes() {}, onSelectConstraint() {}, onToggleContainerCollapse() {}, onCommitDrag() {}, onConnect() {}, onDoubleClickNode() {}, onDoubleClickConstraint() {}, onCameraChanged() {},
      onFailed() { throw new Error('SsisCanvasEngine failed unexpectedly') }, ...options
    })
    const stroke = vi.spyOn(Graphics.prototype, 'stroke')
    try {
      await Promise.resolve()
      const { draw, pool } = engine as unknown as { draw(): void; pool: { active: Map<string, { text: string; style: { fill: string } }> } }
      stroke.mockClear()
      draw.call(engine)
      return { strokes: stroke.mock.calls.map(([style]) => style as { color: string; width: number; alpha?: number }), labels: new Map([...pool.active].map(([key, { text, style }]) => [key, { text, fill: style.fill }])) }
    } finally {
      stroke.mockRestore()
      engine.dispose()
      raf.mockRestore()
    }
  }
  const contrast = ssisSystemColors({ text: 'rgb(1, 1, 1)', canvas: 'rgb(2, 2, 2)', gray: 'rgb(3, 3, 3)', highlight: 'rgb(4, 4, 4)' })
  const contrastTask = (id: string, more: object = {}) => ({
    id, refId: `Package\\${id}`, dtsId: id, objectName: id, creationName: 'Microsoft.ExecuteSQLTask', kind: 'ExecuteSql' as const, isContainer: false, disabled: false, delayValidation: false,
    hasDataFlow: false, dataFlowComponentCount: 0, propertyExpressions: [], executables: [], precedenceConstraints: [], eventHandlers: [], ...more
  })
  const contrastConstraint = (value: 'Success' | 'Failure' | 'Completion', disabled = false) => ({
    id: 'c', refId: 'c', dtsId: 'c', objectName: 'c', fromId: 'Load', toId: 'Next', fromRefId: 'Package\\Load', toRefId: 'Package\\Next', value, evalOp: 'Constraint' as const, logicalAnd: true, disabled
  })
  const heat = { Load: { nodeId: 'Load', durationMs: 5, durationShare: 1, intensity: 1, heatTier: 'critical' as const, isCriticalPath: true, executionCount: 1, status: 'succeeded' } }
  const rings = (strokes: readonly { color: string; width: number; alpha?: number }[]) => strokes.filter(({ width }) => width === 3).map(({ color, alpha }) => [color, alpha])

  it('SsisCanvasEngine rings the selected card in the contrast theme\'s solid selection color, whatever its status, change or heat', async () => {
    const states: Partial<SsisCanvasOptions>[] = [
      {}, ...(['running', 'succeeded', 'failed', 'skipped'] as const).map(status => ({ nodeExecutionStatuses: { Load: status } })),
      ...(['added', 'modified', 'removed'] as const).map(change => ({ diffOverlays: { Load: change } })), { heatMapMetrics: heat }
    ]
    const solid = [[contrast.accent, 1]]
    for (const more of [{}, { kind: 'Sequence', isContainer: true, executables: [contrastTask('Inner')] }]) {
      const scene = buildControlFlowScene([contrastTask('Load', more), contrastTask('Next')], [], { nodes: {}, annotations: [] })
      for (const state of states) {
        expect(rings((await contrastDrawing({ ...state, scene, selectedNodes: new Set(['Load']) })).strokes), JSON.stringify([more, state])).toEqual(solid)
        // Nothing else takes the selection's color for its frame.
        expect((await contrastDrawing({ ...state, scene })).strokes.filter(({ color }) => color === contrast.accent), JSON.stringify([more, state])).toEqual([])
      }
    }
    const component = (id: string) => ({ id, refId: id, name: id, componentClassId: '', role: 'Transform', kind: 'Sort', displayLabel: 'Sort', inputs: [], outputs: [], columns: [], properties: [], connections: [] }) as unknown as SsisDataFlowComponentDto
    const flow = buildDataFlowScene([component('Load'), component('Next')], [], { nodes: {}, annotations: [] })
    const wrong = { ...flow, components: flow.components.map(placed => ({ ...placed, errorCount: 1 })) }
    for (const state of [{ scene: flow }, { scene: wrong }, { scene: flow, diffOverlays: { Load: 'modified' } }, { scene: flow, heatMapMetrics: heat }]) {
      const dataFlow = { selectedComponents: new Set(['Load']), selectedPaths: new Set(), activeLineage: null, selectedLineageId: null, ...state } as unknown as SsisCanvasOptions['dataFlow']
      expect(rings((await contrastDrawing({ dataFlow })).strokes), Object.keys(state).join()).toEqual(solid)
    }
  })

  it('SsisCanvasEngine draws what is disabled or beside the traced column in the contrast theme\'s gray, and no type in the selection\'s color', async () => {
    const nodes = [contrastTask('Load', { kind: 'DataFlow' }), contrastTask('Next')]
    const line = async (disabled: boolean) => (await contrastDrawing({ scene: buildControlFlowScene(nodes, [contrastConstraint('Success', disabled)], { nodes: {}, annotations: [] }) })).strokes.filter(({ width }) => width === 1.9).map(({ color, alpha }) => `${color} ${alpha}`)
    expect(new Set(await line(false))).toEqual(new Set([`${contrast.text} 1`]))
    expect(new Set(await line(true))).toEqual(new Set([`${contrast.faded!.text} 1`]))

    // Every type of task, since the theme gives some of them its accent.
    for (const kind of ssisExecutableKinds) {
      const { strokes } = await contrastDrawing({ scene: buildControlFlowScene([contrastTask('Load', { kind })], [], { nodes: {}, annotations: [] }) })
      expect(strokes.filter(({ color }) => color === contrast.accent), kind).toEqual([])
    }

    const component = (id: string) => ({ id, refId: id, name: id, componentClassId: '', role: 'Transform', kind: 'Sort', displayLabel: 'Sort', inputs: [], outputs: [], columns: [], properties: [], connections: [] }) as unknown as SsisDataFlowComponentDto
    const path = { id: 'p', refId: 'p', name: 'p', sourceComponentId: 'Load', targetComponentId: 'Next', isErrorOutput: false, carriedLineageIds: [] } as unknown as SsisDataFlowPathDto
    const traced = { scene: buildDataFlowScene([component('Load'), component('Next')], [path], { nodes: {}, annotations: [] }), selectedComponents: new Set(), selectedPaths: new Set(), selectedLineageId: '1' }
    const paths = async (activeLineage: object | null) => (await contrastDrawing({ dataFlow: { ...traced, activeLineage } as unknown as SsisCanvasOptions['dataFlow'] })).strokes.filter(({ width }) => width === 1.9).map(({ color, alpha }) => [color, alpha])
    expect(await paths(null)).toEqual([[contrast.text, 1]])
    expect(await paths({ highlightedComponentIds: ['Load'], highlightedPathIds: [], errorBranchPathIds: [], highlightedLineageIds: ['1'] })).toEqual([[contrast.faded!.text, 1]])
  })

  it('SsisCanvasEngine keeps the word of an outcome at every zoom in a contrast theme, and drops the other badges far out', async () => {
    const badge = async (value: 'Success' | 'Failure' | 'Completion', logicalAnd: boolean, colors = contrast) =>
      (await contrastDrawing({ colors, scene: buildControlFlowScene([contrastTask('Load'), contrastTask('Next')], [{ ...contrastConstraint(value), logicalAnd }], { nodes: {}, annotations: [] }, 'Package', undefined, !!colors.faded) }, 0.2)).labels.get('eb:c')?.text
    expect([await badge('Failure', true), await badge('Completion', true), await badge('Success', false)]).toEqual(['Failure', 'Completion', undefined])
    expect(await badge('Failure', false, { ...contrast, faded: undefined })).toBeUndefined()
  })

  it('DeadlockCanvas draws every arrow and badge at full strength in forced colors, keeping line width to mark the selected process', async () => {
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1)
    const root = document.createElement('div')
    Object.defineProperty(root, 'clientWidth', { value: 1200 })
    Object.defineProperty(root, 'clientHeight', { value: 700 })
    const graph: DeadlockGraph = {
      victimIds: ['p1'],
      processes: [
        { id: 'p1', spid: 51, isVictim: true, frames: [], inputBuffer: '' },
        { id: 'p2', spid: 52, isVictim: false, frames: [], inputBuffer: '' }
      ],
      resources: [
        { id: 'r1', kind: 'keylock', rawKind: 'keylock', displayName: 'dbo.Orders' },
        { id: 'r2', kind: 'keylock', rawKind: 'keylock', displayName: 'dbo.Lines' }
      ],
      edges: [
        { id: 'e1', kind: 'owner', processId: 'p1', resourceId: 'r1', mode: 'X' },
        { id: 'e2', kind: 'waiter', processId: 'p2', resourceId: 'r1', mode: 'U' },
        { id: 'e3', kind: 'owner', processId: 'p2', resourceId: 'r2', mode: 'X' },
        { id: 'e4', kind: 'waiter', processId: 'p1', resourceId: 'r2', mode: 'U' }
      ],
      notices: []
    }
    const layout = layoutDeadlockGraph(graph)
    const systemColors = deadlockSystemColors({ text: 'rgb(255, 255, 255)', canvas: 'rgb(0, 0, 0)', gray: 'rgb(63, 242, 63)', highlight: 'rgb(26, 235, 255)' })
    const canvas = new DeadlockCanvas({
      root, graph, layout, colors: systemColors, forcedColors: false, selectedId: 'p1',
      select() {}, cameraChanged() {}, failed() { throw new Error('DeadlockCanvas failed unexpectedly') }
    })
    const stroke = vi.spyOn(Graphics.prototype, 'stroke')
    const fill = vi.spyOn(Graphics.prototype, 'fill')
    try {
      await Promise.resolve()
      const internals = canvas as unknown as {
        draw(): void
        edgesGfx: Graphics
        badgesGfx: Graphics
        pool: { active: Map<string, { alpha: number }> }
      }
      const edgeDraws = () => {
        stroke.mockClear()
        fill.mockClear()
        internals.draw()
        const edgeStrokes = stroke.mock.calls.filter((_, i) => stroke.mock.contexts[i] === internals.edgesGfx).map(([s]) => s as { width: number; alpha?: number })
        const edgeFills = fill.mock.calls.filter((_, i) => fill.mock.contexts[i] === internals.edgesGfx).map(([s]) => s as { alpha?: number })
        const edgeBadgeFills = fill.mock.calls.filter((_, i) => fill.mock.contexts[i] === internals.badgesGfx).slice(0, 4).map(([s]) => s as { alpha?: number })
        const edgeBadgeStrokes = stroke.mock.calls.filter((_, i) => stroke.mock.contexts[i] === internals.badgesGfx).slice(0, 4).map(([s]) => s as { alpha?: number })
        const badgeLabels = [...internals.pool.active].filter(([key]) => key.startsWith('edge:')).map(([, sprite]) => sprite.alpha)
        return { edgeStrokes, edgeFills, edgeBadgeFills, edgeBadgeStrokes, badgeLabels }
      }
      // Without forcedColors, edges not touching selected p1 fade to 0.32 and their badges/labels to 0.35/0.55.
      const normal = edgeDraws()
      expect(normal.edgeStrokes.map(({ alpha }) => alpha).sort()).toEqual([0.32, 0.32, 0.95, 0.95])
      expect(normal.edgeBadgeFills.map(({ alpha }) => alpha).sort()).toEqual([0.55, 0.55, 0.98, 0.98])
      expect(normal.edgeBadgeStrokes.map(({ alpha }) => alpha).sort()).toEqual([0.35, 0.35, 0.85, 0.85])
      expect(normal.badgeLabels.sort()).toEqual([0.55, 0.55, 1, 1])

      // With forcedColors, every edge, arrowhead, badge fill/outline and badge label draws at alpha 1, while line width still marks p1's edges.
      canvas.setColors(systemColors, true)
      const forced = edgeDraws()
      expect(forced.edgeStrokes.map(({ alpha }) => alpha)).toEqual([1, 1, 1, 1])
      expect(forced.edgeStrokes.map(({ width }) => width).sort()).toEqual([1.5, 1.5, 2, 2.4])
      expect(forced.edgeFills.map(({ alpha }) => alpha)).toEqual([1, 1, 1, 1])
      expect(forced.edgeBadgeFills.map(({ alpha }) => alpha)).toEqual([1, 1, 1, 1])
      expect(forced.edgeBadgeStrokes.map(({ alpha }) => alpha)).toEqual([1, 1, 1, 1])
      expect(forced.badgeLabels).toEqual([1, 1, 1, 1])
    } finally {
      stroke.mockRestore()
      fill.mockRestore()
      canvas.dispose()
      raf.mockRestore()
    }
  })
})
