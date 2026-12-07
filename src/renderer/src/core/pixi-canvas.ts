// Shared PixiJS WebGL viewport, lifecycle, and crisp-text rendering base used by SsisCanvasEngine, FlowCanvas, and PlanCanvas.
// Importing 'pixi.js/unsafe-eval' once here replaces generated shader/accessor functions to preserve Varia's strict CSP.
import 'pixi.js/unsafe-eval'
import { Application, CanvasTextMetrics, Container, Text, TextStyle, TexturePool } from 'pixi.js'
import type { Camera } from '../plans/geometry'
import { LabelPool } from '../plans/labels'
import { isSurfaceWorkspaceHidden, registerPixiSurface, type PixiSurfaceHandle } from './pixi-lifecycle'
import type { Disposable } from './types'
import { observeIntersection, observeResize, windowOf, windows } from './windows'

export type MeasureTextWidth = (text: string, style: TextStyle) => number

export interface PixiWorldLike {
  readonly position: { set(x: number, y: number): void }
  readonly scale: { set(x: number, y?: number): void }
}

const defaultMeasureTextWidth: MeasureTextWidth = (text, style) => CanvasTextMetrics.measureText(text, style).width

/**
 * Computes the 2D canvas rasterization resolution for crisp text at any display scale and zoom level.
 * Never clamps `< 1` zoom scales up to `1`: letting the 2D font hinter rasterize directly at
 * `rendererResolution * cameraScale` avoids WebGL bilinear downscaling blur when zoomed out.
 */
export function computeTextResolution(rendererResolution: number, cameraScale: number): number {
  const raw = rendererResolution * cameraScale
  if (!Number.isFinite(raw) || raw <= 0) return 0.25
  return Math.max(0.25, Math.min(4, raw))
}

const zoomResolutionBuckets = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const

/**
 * Quantizes the text rasterization resolution to a small set of coarse buckets during active
 * interactive zooming so wheel/pinch gestures reuse cached label textures instead of re-rasterizing
 * every visible label on every frame. Callers revert to exact `computeTextResolution` once zoom settles.
 */
export function quantizeTextResolution(rendererResolution: number, cameraScale: number): number {
  const exact = computeTextResolution(rendererResolution, cameraScale)
  let best: number = zoomResolutionBuckets[0]
  let bestDelta = Math.abs(exact - best)
  for (let i = 1; i < zoomResolutionBuckets.length; i++) {
    const candidate = zoomResolutionBuckets[i]
    const delta = Math.abs(exact - candidate)
    if (delta < bestDelta) { best = candidate; bestDelta = delta }
  }
  return best
}

/**
 * Applies the camera transform to a Pixi world container while snapping its translation to exact
 * physical device pixels (`Math.round(offset * res) / res`) so thin lines, icons, and labels stay razor-sharp.
 */
export function snapWorldPosition(world: PixiWorldLike, camera: Camera, rendererResolution: number): void {
  const res = Number.isFinite(rendererResolution) && rendererResolution > 0 ? rendererResolution : 1
  world.position.set(Math.round(camera.x * res) / res, Math.round(camera.y * res) / res)
  world.scale.set(camera.scale)
}

/** Creates a bounded `LabelPool<Text>` with `roundPixels: true` attached to `layer`. */
export function createCrispLabelPool(layer: Container, defaultStyle: TextStyle, maxSize = 128): LabelPool<Text> {
  return new LabelPool<Text>(
    () => {
      const sprite = new Text({ text: '', style: defaultStyle, roundPixels: true })
      layer.addChild(sprite)
      return sprite
    },
    sprite => { sprite.visible = false },
    sprite => sprite.destroy(),
    maxSize
  )
}

/**
 * Places a pooled Pixi `Text` sprite cleanly on integer coordinates with `roundPixels: true` and `anchor (0, 0)`.
 * Centered/right-aligned labels compute their left edge using `measureWidth` and `Math.round(...)` instead of
 * fractional anchors so odd-width labels never land on `.5 px` boundaries.
 */
export function placeCrispLabel(
  sprite: Text,
  text: string,
  x: number,
  y: number,
  style: TextStyle,
  textResolution: number,
  anchorX = 0,
  measureWidth: MeasureTextWidth = defaultMeasureTextWidth,
  alpha = 1
): void {
  if (!sprite.roundPixels) sprite.roundPixels = true
  const anchor = (sprite as { anchor?: { x: number; y: number; set(x: number, y?: number): void } }).anchor
  if (anchor && (anchor.x !== 0 || anchor.y !== 0)) anchor.set(0, 0)
  if (sprite.alpha !== alpha) sprite.alpha = alpha
  if (sprite.text !== text) sprite.text = text
  if (sprite.style !== style) sprite.style = style
  if (sprite.resolution !== textResolution) sprite.resolution = textResolution
  const offsetX = anchorX ? measureWidth(text, style) * anchorX : 0
  sprite.position.set(Math.round(x - offsetX), Math.round(y))
  sprite.visible = true
}

/**
 * Pixi 8 keeps a `null` entry in `canvasText._activeTextures` for every released text/style/resolution key,
 * so zooming or live counter updates would otherwise leave unbounded null keys until disposal.
 */
export function prunePixiTextCache(app: { readonly renderer?: unknown }): void {
  const cache = (app.renderer as { canvasText?: { _activeTextures?: Record<string, unknown> | null } } | undefined)?.canvasText?._activeTextures
  if (!cache) return
  for (const key in cache) if (cache[key] === null) delete cache[key]
}

export interface PixiCanvasHostOptions {
  readonly root: HTMLElement
  /** When true, resize() returns early if root.clientWidth <= 0 || root.clientHeight <= 0. */
  readonly ignoreZeroSize?: boolean
  /** Called once WebGL init succeeds and the canvas is appended to `root`, before the first resize(). */
  readonly onReady: (app: Application) => void
  /** Called from requestAnimationFrame when the host is visible, active, and invalidated. */
  readonly onDraw: () => void
  /** Called if WebGL init fails, context is lost, or the drawing buffer cannot be allocated. */
  readonly onFailed: () => void
  /** Optional hook called right before resize applies new dimensions. */
  readonly onBeforeResize?: () => void
  /** Optional hook called after resize succeeds with the new CSS dimensions. Return false to skip automatic invalidate(). */
  readonly onResize?: (width: number, height: number) => boolean | void
  /** Optional hook called once after the first successful resize completes. */
  readonly onInitialized?: () => void
  /** Optional hook called whenever scheduled animation frames are cancelled. */
  readonly onCancelFrame?: () => void
  /** Optional hook called when the surface is hidden, paused, adopted to another window, or loses WebGL context. */
  readonly onSuspend?: () => void
}

/**
 * Manages the shared PixiJS WebGL Application lifecycle across Varia's interactive canvases:
 * WebGL init, `devicePixelRatio` media-query watching, popout-window adoption (`windows.onDidAdopt`),
 * resize & intersection observers, workspace visibility pause/resume (`registerPixiSurface`),
 * WebGL backing-store limit probing and allocation fallback, and on-demand rAF scheduling.
 */
export class PixiCanvasHost {
  readonly app = new Application()
  width = 1
  height = 1

  private _ready = false
  private _disposed = false
  private _visible = true
  private _workspaceHidden = false
  private frame = 0
  private backingLimit = Infinity
  private initializedNotified = false
  private _owner: Window
  private _ownerDocument: Document
  private pixelRatioQuery?: MediaQueryList
  private readonly size: Disposable
  private readonly visibility: Disposable
  private readonly workspaceSurface: PixiSurfaceHandle
  private readonly adoption: Disposable

  constructor(private readonly options: PixiCanvasHostOptions) {
    this._owner = windowOf(options.root)
    this._ownerDocument = options.root.ownerDocument
    this._ownerDocument.addEventListener('visibilitychange', this.visibilityChanged)
    this.watchPixelRatio()

    this.adoption = windows.onDidAdopt(() => {
      const doc = options.root.ownerDocument
      if (this._ownerDocument === doc) {
        this.workspaceSurface.sync()
        return
      }
      this.cancelFrame()
      this.options.onSuspend?.()
      this._ownerDocument.removeEventListener('visibilitychange', this.visibilityChanged)
      this._owner = windowOf(options.root)
      this._ownerDocument = doc
      doc.addEventListener('visibilitychange', this.visibilityChanged)
      this.watchPixelRatio()
      this.workspaceSurface.sync()
      if (!this._workspaceHidden) this.resize()
    })

    this.size = observeResize(options.root, () => {
      if (!this._workspaceHidden) this.resize()
    })
    this.visibility = observeIntersection(options.root, entries => {
      this._visible = entries.some(entry => entry.isIntersecting)
      if (this._visible && !this._workspaceHidden) this.resize()
      else {
        this.options.onSuspend?.()
        this.cancelFrame()
      }
    })

    this._workspaceHidden = isSurfaceWorkspaceHidden(options.root)
    this.workspaceSurface = registerPixiSurface(options.root, {
      pause: () => {
        this._workspaceHidden = true
        this.options.onSuspend?.()
        this.cancelFrame()
        if (this._ready) this.app.ticker?.stop()
      },
      resume: () => {
        this._workspaceHidden = false
        if (this._visible) this.resize()
      }
    })

    void this.initialize()
  }

  get ready(): boolean { return this._ready }
  get disposed(): boolean { return this._disposed }
  get visible(): boolean { return this._visible }
  get workspaceHidden(): boolean { return this._workspaceHidden }
  get owner(): Window { return this._owner }
  get ownerDocument(): Document { return this._ownerDocument }
  get active(): boolean {
    return this._ready && !this._disposed && this._visible && !this._workspaceHidden && !this._ownerDocument.hidden
  }
  get backingStoreLimit(): number { return this.backingLimit }

  private async initialize(): Promise<void> {
    try {
      await this.app.init({
        preference: 'webgl',
        autoStart: false,
        sharedTicker: false,
        antialias: true,
        backgroundAlpha: 0,
        resolution: this._owner.devicePixelRatio || 1,
        autoDensity: true
      })
      this._ready = true
      if (this._disposed) {
        this.app.destroy(true, { children: true, texture: true, textureSource: true })
        TexturePool.clear(true)
        return
      }
      this.app.canvas.setAttribute('aria-hidden', 'true')
      this.app.canvas.addEventListener('webglcontextlost', this.contextLost)
      this.options.root.append(this.app.canvas)
      this.options.onReady(this.app)

      const gl = this.gl
      if (gl) {
        const limits = [
          gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
          gl.getParameter(gl.MAX_TEXTURE_SIZE),
          ...Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS) as ArrayLike<number> | null ?? [])
        ]
        const valid = limits.filter((value): value is number => typeof value === 'number' && value > 0)
        if (valid.length > 0) this.backingLimit = Math.min(...valid)
      }

      if (!this._workspaceHidden) this.resize()
    } catch {
      try { this.app.destroy(true, { children: true }) } catch { /* Initialization may have failed before a renderer exists. */ }
      this._ready = false
      if (!this._disposed) this.options.onFailed()
    }
  }

  private get gl(): WebGLRenderingContext | undefined {
    return (this.app.renderer as { gl?: WebGLRenderingContext }).gl
  }

  // A collapsed root at a low zoom factor rounds to a 0-pixel canvas, which still has a 1-pixel drawing buffer.
  private backed(gl: WebGLRenderingContext): boolean {
    return gl.drawingBufferWidth === Math.max(1, this.app.canvas.width)
      && gl.drawingBufferHeight === Math.max(1, this.app.canvas.height)
  }

  private contextLost = (event: Event) => {
    event.preventDefault()
    this.options.onSuspend?.()
    this.cancelFrame()
    this.options.onFailed()
  }

  private visibilityChanged = () => {
    if (this._ownerDocument.hidden) {
      this.options.onSuspend?.()
      this.cancelFrame()
    } else if (!this._workspaceHidden) {
      this.resize()
    }
  }

  // A new display scale (another monitor or changed OS DPI) redraws at the new ratio so text stays sharp.
  private watchPixelRatio(): void {
    this.pixelRatioQuery?.removeEventListener('change', this.pixelRatioChanged)
    if (typeof this._owner.matchMedia !== 'function') {
      this.pixelRatioQuery = undefined
      return
    }
    this.pixelRatioQuery = this._owner.matchMedia(`(resolution: ${this._owner.devicePixelRatio || 1}dppx)`)
    this.pixelRatioQuery.addEventListener('change', this.pixelRatioChanged, { once: true })
  }

  private pixelRatioChanged = () => {
    if (this._disposed) return
    this.watchPixelRatio()
    if (!this._workspaceHidden) this.resize()
  }

  resize(): void {
    if (this._disposed || !this._ready || this._workspaceHidden) return
    const clientW = this.options.root.clientWidth
    const clientH = this.options.root.clientHeight
    if (this.options.ignoreZeroSize && (clientW <= 0 || clientH <= 0)) return
    this.options.onBeforeResize?.()
    this.width = Math.max(1, clientW)
    this.height = Math.max(1, clientH)

    // Full DPI when the backing store fits; otherwise the highest resolution the device can allocate.
    // Labels follow renderer.resolution, so they rasterize at the effective value too.
    this.app.renderer.resize(
      this.width,
      this.height,
      Math.min(this._owner.devicePixelRatio || 1, this.backingLimit / this.width, this.backingLimit / this.height)
    )
    const gl = this.gl
    if (gl && !gl.isContextLost() && !this.backed(gl)) {
      // Browsers may allocate less than the advertised limits and clamp silently. Follow what was allocated.
      const resolution = Math.min(gl.drawingBufferWidth / this.width, gl.drawingBufferHeight / this.height)
      if (resolution > 0) this.app.renderer.resize(this.width, this.height, resolution)
      if (!(resolution > 0) || !this.backed(gl)) {
        this.cancelFrame()
        this.options.onFailed()
        return
      }
    }

    const shouldInvalidate = this.options.onResize?.(this.width, this.height)
    if (!this.initializedNotified) {
      this.initializedNotified = true
      this.options.onInitialized?.()
    }
    if (shouldInvalidate !== false) this.invalidate()
  }

  syncSurface(): void {
    this.workspaceSurface.sync()
    if (!this._workspaceHidden && this._visible) this.resize()
  }

  cancelFrame(): void {
    if (this.frame) this._owner.cancelAnimationFrame(this.frame)
    this.frame = 0
    this.options.onCancelFrame?.()
  }

  invalidate(): void {
    if (!this.frame && this.active) {
      this.frame = this._owner.requestAnimationFrame(() => {
        this.frame = 0
        if (!this._disposed) this.options.onDraw()
      })
    }
  }

  dispose(): void {
    if (this._disposed) return
    this._disposed = true
    this.cancelFrame()
    this.workspaceSurface.dispose()
    this.adoption.dispose()
    this.size.dispose()
    this.visibility.dispose()
    this._ownerDocument.removeEventListener('visibilitychange', this.visibilityChanged)
    this.pixelRatioQuery?.removeEventListener('change', this.pixelRatioChanged)
    this.pixelRatioQuery = undefined
    if (this._ready) {
      this.app.canvas.removeEventListener('webglcontextlost', this.contextLost)
      this.app.destroy(true, { children: true, texture: true, textureSource: true })
    }
    TexturePool.clear(true)
  }
}
