// Shared PixiJS WebGL viewport, lifecycle, Path A WebGLContextBudget integration, and crisp-text rendering base
// used by SsisCanvasEngine, FlowCanvas, and PlanCanvas.
// Importing 'pixi.js/unsafe-eval' once here replaces generated shader/accessor functions to preserve Varia's strict CSP.
import 'pixi.js/unsafe-eval'
import { Application, TexturePool } from 'pixi.js'
import { hasActiveWebGLContexts, isSurfaceWorkspaceHidden, registerPixiSurface, webglContextBudget, type PixiSurfaceHandle, type WebGLBudgetParticipant } from './pixi-lifecycle'
import { bindHostInteractionListeners, captureWebGLSnapshot, destroyPixiApp, getWebGLContext, readWebGLBackingLimit } from './pixi-host-utils'
import type { Disposable } from './types'
import { observeIntersection, observeResize, windowOf, windows } from './windows'

export { computeTextResolution, quantizeTextResolution, snapWorldPosition, createCrispLabelPool, placeCrispLabel, prunePixiTextCache, type MeasureTextWidth, type PixiWorldLike } from './pixi-text'

/** Clears Pixi's global idle TexturePool only when zero live or initializing PixiCanvasHost contexts remain. */
export function clearPixiTexturePoolIfIdle(): void {
  if (!hasActiveWebGLContexts()) TexturePool.clear(true)
}

export type PixiHostState = 'deferred' | 'initializing' | 'live' | 'evicted' | 'failed' | 'disposed'

export interface PixiCanvasHostOptions {
  readonly root: HTMLElement
  /** When true, resize() returns early if root.clientWidth <= 0 || root.clientHeight <= 0. */
  readonly ignoreZeroSize?: boolean
  /** Whether the hosting sub-tab/view starts active (default `true`). When `false`, WebGL init is deferred until `setActive(true)`. */
  readonly initialActive?: boolean
  /** Called once WebGL init or rehydration succeeds, before resize(). Allocate/attach Pixi scene objects here. */
  readonly onReady: (app: Application) => void
  /** Called right before an intentional WebGL context release/eviction/dispose so consumers can detach pools & clear scene refs. */
  readonly onRelease?: () => void
  /** Called from requestAnimationFrame (and synchronously before 2D snapshot capture) when the host is live. */
  readonly onDraw: () => void
  /** Called if WebGL init fails, context is lost unexpectedly, or the drawing buffer cannot be allocated. */
  readonly onFailed: () => void
  /** Optional hook called right before resize applies new dimensions. */
  readonly onBeforeResize?: (width: number, height: number) => void
  /** Optional hook called after resize succeeds with the new CSS dimensions. Return false to skip automatic invalidate(). */
  readonly onResize?: (width: number, height: number) => boolean | void
  /** Optional hook called once after the first successful resize completes. */
  readonly onInitialized?: () => void
  /** Optional hook called whenever scheduled animation frames are cancelled. */
  readonly onCancelFrame?: () => void
  /** Optional hook called when the surface is hidden, paused, adopted to another window, or loses WebGL context. */
  readonly onSuspend?: () => void
}

const HOVER_REHYDRATE_DELAY_MS = 150

/**
 * Manages the shared PixiJS WebGL Application lifecycle across Varia's interactive canvases:
 * Path A `WebGLContextBudget` (release-when-inactive + 3-tier focus/telemetry/LRU cap of 10),
 * race-safe `initEpoch` state machine, non-blank 2D snapshot fallback on release/eviction,
 * `devicePixelRatio` watching, popout adoption (`windows.onDidAdopt`), resize/intersection observers,
 * workspace visibility release/rehydration (`registerPixiSurface`), and on-demand rAF scheduling.
 */
export class PixiCanvasHost {
  width = 1
  height = 1

  private _app: Application | undefined
  private _state: PixiHostState = 'deferred'
  private _ready = false
  private _disposed = false
  private _visible = true
  private _surfaceActive: boolean
  private _workspaceHidden = false
  private _liveTelemetry = false
  private _dragging = false
  private _releasing = false
  private initEpoch = 0
  private inFlightEpoch = 0
  private frame = 0
  private backingLimit = Infinity
  private initializedNotified = false
  private everLive = false
  private _owner: Window
  private _ownerDocument: Document
  private pixelRatioQuery?: MediaQueryList
  private snapshotCanvas?: HTMLCanvasElement
  private hoverTimer?: ReturnType<typeof setTimeout>
  private readonly size: Disposable
  private readonly visibility: Disposable
  private readonly workspaceSurface: PixiSurfaceHandle
  private readonly adoption: Disposable
  private readonly interactions: Disposable
  private readonly budgetRegistration: Disposable
  private readonly participant: WebGLBudgetParticipant

  constructor(private readonly options: PixiCanvasHostOptions) {
    this._surfaceActive = options.initialActive ?? true
    this._owner = windowOf(options.root)
    this._ownerDocument = options.root.ownerDocument
    this._ownerDocument.addEventListener('visibilitychange', this.visibilityChanged)
    this._owner.addEventListener('blur', this.ownerWindowBlur)
    this.watchPixelRatio()
    this.interactions = bindHostInteractionListeners(options.root, {
      onPointerDown: this.onRootPointerDown,
      onDragEnd: this.onRootDragEnd,
      onInteract: this.onRootInteract,
      onHoverIntent: this.onRootHoverIntent,
      onHoverLeave: this.onRootHoverLeave
    })

    this.participant = {
      root: options.root,
      getOwnerWindow: () => this._owner,
      getOwnerDocument: () => this._ownerDocument,
      isFocused: () => this.isFocused(),
      isDragging: () => this._dragging,
      hasLiveTelemetry: () => this._liveTelemetry,
      shouldBeLive: () => this.shouldBeLive(),
      evictSync: () => this.releaseContext('evicted', true),
      rehydrateFromQueue: auto => {
        if (this.shouldBeLive() && (this._state === 'deferred' || this._state === 'evicted')) {
          this.acquireAndInitialize(auto)
        }
      }
    }
    this.budgetRegistration = webglContextBudget.register(this.participant)

    this.adoption = windows.onDidAdopt(() => {
      const doc = options.root.ownerDocument
      if (this._ownerDocument === doc) {
        this.workspaceSurface.sync()
        if (this.shouldBeLive() && (this._state === 'deferred' || this._state === 'evicted')) {
          this.acquireAndInitialize(false)
        }
        return
      }
      this.cancelFrame()
      this.clearHoverTimer()
      this._dragging = false
      this.options.onSuspend?.()
      this._ownerDocument.removeEventListener('visibilitychange', this.visibilityChanged)
      this._owner.removeEventListener('blur', this.ownerWindowBlur)
      this._owner = windowOf(options.root)
      this._ownerDocument = doc
      doc.addEventListener('visibilitychange', this.visibilityChanged)
      this._owner.addEventListener('blur', this.ownerWindowBlur)
      this.watchPixelRatio()
      this.workspaceSurface.sync()
      if (this._state === 'live') {
        if (!this._workspaceHidden) this.resize()
      } else if (this.shouldBeLive()) {
        this.acquireAndInitialize(false)
      }
    })

    this.size = observeResize(options.root, () => {
      if (this._disposed || this._workspaceHidden) return
      const clientW = this.options.root.clientWidth
      const clientH = this.options.root.clientHeight
      // Skip transient 0x0 notifications when a live surface collapses via display:none before IntersectionObserver fires.
      if (this.width > 1 && this.height > 1 && clientW === 0 && clientH === 0 && this.options.root.getClientRects().length === 0) {
        return
      }
      this.resumeOrResize(true)
    })

    this.visibility = observeIntersection(options.root, entries => {
      this._visible = entries.some(entry => entry.isIntersecting)
      if (this._visible) this.resumeOrResize(true)
      else this.suspendAndRelease('evicted', true)
    })

    this._workspaceHidden = isSurfaceWorkspaceHidden(options.root)
    this.workspaceSurface = registerPixiSurface(options.root, {
      pause: () => {
        this._workspaceHidden = true
        this.suspendAndRelease('evicted', true)
      },
      resume: () => {
        this._workspaceHidden = false
        this.resumeOrResize(false)
      }
    })

    if (this.shouldBeLive()) {
      this.acquireAndInitialize(false)
    }
  }

  get app(): Application | undefined { return this._app }
  get state(): PixiHostState { return this._state }
  get ready(): boolean { return this._ready }
  get disposed(): boolean { return this._disposed }
  get visible(): boolean { return this._visible }
  get workspaceHidden(): boolean { return this._workspaceHidden }
  get surfaceActive(): boolean { return this._surfaceActive }
  get owner(): Window { return this._owner }
  get ownerDocument(): Document { return this._ownerDocument }
  get active(): boolean {
    return this._ready && !this._disposed && this._surfaceActive && this._visible && !this._workspaceHidden && !this._ownerDocument.hidden
  }
  get backingStoreLimit(): number { return this.backingLimit }

  private shouldBeLive(): boolean {
    return !this._disposed
      && this._state !== 'failed'
      && this._surfaceActive
      && this._visible
      && !this._workspaceHidden
      && !this._ownerDocument.hidden
  }

  private isFocused(): boolean {
    const activeEl = windows.activeElement?.() ?? this._ownerDocument.activeElement
    return !!activeEl && this.options.root.contains(activeEl)
  }

  private clearHoverTimer(): void {
    if (this.hoverTimer !== undefined) {
      clearTimeout(this.hoverTimer)
      this.hoverTimer = undefined
    }
  }

  private clearSnapshot(): void {
    if (this.snapshotCanvas) {
      this.snapshotCanvas.remove()
      this.snapshotCanvas = undefined
    }
  }

  private onRootPointerDown = (event: PointerEvent) => {
    this._dragging = event.button === 0 || event.button === 1
    this.requestRehydrate()
  }

  private onRootDragEnd = () => {
    this._dragging = false
  }

  private ownerWindowBlur = () => {
    this._dragging = false
  }

  private onRootInteract = () => {
    this.requestRehydrate()
  }

  private onRootHoverIntent = () => {
    if (!this.shouldBeLive() || (this._state !== 'deferred' && this._state !== 'evicted')) return
    if (this.hoverTimer !== undefined) return
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = undefined
      if (this.shouldBeLive() && (this._state === 'deferred' || this._state === 'evicted')) {
        this.acquireAndInitialize(true)
      }
    }, HOVER_REHYDRATE_DELAY_MS)
  }

  private onRootHoverLeave = () => {
    this.clearHoverTimer()
  }

  private suspendAndRelease(targetState: 'deferred' | 'evicted', keepSnapshot: boolean): void {
    this.options.onSuspend?.()
    this.cancelFrame()
    this.clearHoverTimer()
    this._dragging = false
    this.releaseContext(targetState, keepSnapshot)
  }

  private resumeOrResize(autoRehydrate: boolean): void {
    if (!this.shouldBeLive()) return
    if (this._state === 'live') this.resize()
    else this.acquireAndInitialize(autoRehydrate)
  }

  /** Marks the hosting sub-tab/view active or inactive. Inactive surfaces release WebGL immediately to a 2D snapshot. */
  setActive(active: boolean): void {
    if (this._disposed || this._surfaceActive === active) return
    this._surfaceActive = active
    if (!active) this.suspendAndRelease('deferred', true)
    else this.resumeOrResize(false)
  }

  /** Promotes or demotes this surface between Tier 2 (live telemetry / animation) and Tier 3 (idle LRU). */
  setLiveTelemetry(active: boolean): void {
    if (this._disposed || this._liveTelemetry === active) return
    this._liveTelemetry = active
    if (active) {
      webglContextBudget.touch(this.participant, false)
      if (this.shouldBeLive() && (this._state === 'deferred' || this._state === 'evicted')) {
        this.acquireAndInitialize(false)
      }
    }
  }

  /** Requests immediate rehydration on programmatic camera mutations when the surface is otherwise eligible to be live. */
  requestRehydrate(): void {
    if (this._disposed) return
    webglContextBudget.touch(this.participant, true)
    this.clearHoverTimer()
    if (this.shouldBeLive() && (this._state === 'deferred' || this._state === 'evicted')) {
      this.acquireAndInitialize(false)
    }
  }

  private acquireAndInitialize(autoRehydrate: boolean): void {
    if (this._disposed || this._state === 'failed' || this._state === 'live' || this._state === 'initializing') return
    if (!this.shouldBeLive()) return

    const outcome = webglContextBudget.acquire(this.participant, { autoRehydrate })
    if (outcome !== 'granted') return

    const epoch = ++this.initEpoch
    this.inFlightEpoch = epoch
    const app = new Application()
    this._app = app
    this._ready = false
    this._state = 'initializing'
    void this.runInitialize(app, epoch)
  }

  private async runInitialize(app: Application, epoch: number): Promise<void> {
    let slotSettled = false
    try {
      await app.init({
        preference: 'webgl', autoStart: false, sharedTicker: false, antialias: true, backgroundAlpha: 0,
        resolution: this._owner.devicePixelRatio || 1, autoDensity: true
      })

      const superseded = epoch !== this.initEpoch || this._disposed || !this.shouldBeLive() || this._app !== app
      if (superseded) {
        destroyPixiApp(app, this.contextLost)
        if (this._app === app) this._app = undefined
        if (!this._disposed && this._state === 'initializing') {
          this._state = this.everLive ? 'evicted' : 'deferred'
        }
        return
      }

      const wasRehydrating = this.everLive
      this._ready = true
      this._state = 'live'
      this.everLive = true
      this.inFlightEpoch = 0
      this.backingLimit = readWebGLBackingLimit(getWebGLContext(app))
      webglContextBudget.markLive(this.participant)
      slotSettled = true

      app.canvas.setAttribute('aria-hidden', 'true')
      app.canvas.addEventListener('webglcontextlost', this.contextLost)

      if (this.snapshotCanvas?.parentNode) {
        this.options.onReady(app)
        this.resize()
        if (!this._disposed && this._ready && this._app === app) {
          this.options.onDraw()
          this.snapshotCanvas.replaceWith(app.canvas)
          this.snapshotCanvas = undefined
        }
      } else {
        this.clearSnapshot()
        this.options.root.append(app.canvas)
        this.options.onReady(app)
        if (!this._workspaceHidden) this.resize()
        if (wasRehydrating && !this._disposed && this._ready && this._app === app) {
          this.options.onDraw()
        }
      }
    } catch {
      const stale = epoch !== this.initEpoch || this._disposed
      if (!stale) {
        if (this._app !== app) destroyPixiApp(app, this.contextLost)
        this.enterFailedState()
        slotSettled = true
      } else {
        destroyPixiApp(app, this.contextLost)
        if (this._app === app) this._app = undefined
        this._ready = false
      }
    } finally {
      if (!slotSettled && this.inFlightEpoch === epoch) {
        this.inFlightEpoch = 0
        webglContextBudget.markReleased(this.participant, { preservePending: true })
        clearPixiTexturePoolIfIdle()
      }
    }
  }

  private enterFailedState(): void {
    if (this._state === 'failed') return
    this.initEpoch++
    this.inFlightEpoch = 0
    this._state = 'failed'
    this._dragging = false
    this.cancelFrame()
    this.clearHoverTimer()
    this.clearSnapshot()
    this.interactions.dispose()
    const app = this._app
    const wasReady = this._ready
    this._ready = false
    this._app = undefined
    if (app) {
      this._releasing = true
      try {
        if (wasReady) {
          try { app.canvas?.removeEventListener('webglcontextlost', this.contextLost) } catch { /* noop */ }
          this.options.onRelease?.()
        }
        destroyPixiApp(app, this.contextLost)
      } finally {
        this._releasing = false
      }
    }
    webglContextBudget.markReleased(this.participant)
    clearPixiTexturePoolIfIdle()
    this.options.onFailed()
  }

  private releaseContext(targetState: 'deferred' | 'evicted' | 'disposed', keepSnapshot: boolean): void {
    if (this._releasing) return
    this.initEpoch++
    this.cancelFrame()
    webglContextBudget.cancelPending(this.participant)

    if (this._state === 'initializing' || this.inFlightEpoch !== 0) {
      // Mark state so the in-flight runInitialize() destroys its context and releases its budget slot on resolve.
      if (this._state !== 'failed' && this._state !== 'disposed') this._state = targetState
      this._ready = false
      this._app = undefined
      if (!keepSnapshot) this.clearSnapshot()
      return
    }

    const app = this._app
    if (!app || !this._ready) {
      this._app = undefined
      this._ready = false
      if (this._state !== 'failed' && this._state !== 'disposed') this._state = targetState
      if (!keepSnapshot) this.clearSnapshot()
      webglContextBudget.markReleased(this.participant)
      return
    }

    this._releasing = true
    try {
      const snapshot = keepSnapshot
        ? captureWebGLSnapshot(app, this._ownerDocument, this.width, this.height, this.options.onDraw)
        : undefined
      const gl = getWebGLContext(app)
      const loseCtx = gl?.getExtension?.('WEBGL_lose_context')

      app.canvas.removeEventListener('webglcontextlost', this.contextLost)
      app.ticker?.stop()

      if (snapshot) {
        if (app.canvas.parentNode) app.canvas.replaceWith(snapshot)
        else this.options.root.append(snapshot)
        this.snapshotCanvas = snapshot
      } else {
        app.canvas.remove()
        if (!keepSnapshot) this.clearSnapshot()
      }

      this.options.onRelease?.()
      this._ready = false
      this._app = undefined
      this._state = targetState

      try {
        app.destroy(true, { children: true, texture: true, textureSource: true })
      } catch { /* Already destroyed. */ }
      try {
        loseCtx?.loseContext()
      } catch { /* Extension unavailable or already lost. */ }

      webglContextBudget.markReleased(this.participant)
      clearPixiTexturePoolIfIdle()
    } finally {
      this._releasing = false
    }
  }

  private get gl(): WebGLRenderingContext | undefined {
    return getWebGLContext(this._app)
  }

  // A collapsed root at a low zoom factor rounds to a 0-pixel canvas, which still has a 1-pixel drawing buffer.
  private backed(gl: WebGLRenderingContext, app: Application): boolean {
    return gl.drawingBufferWidth === Math.max(1, app.canvas.width)
      && gl.drawingBufferHeight === Math.max(1, app.canvas.height)
  }

  private contextLost = (event: Event) => {
    if (this._releasing || !this._ready || !this._app || event.target !== this._app.canvas) return
    event.preventDefault()
    this.options.onSuspend?.()
    this.cancelFrame()
    this.enterFailedState()
  }

  private visibilityChanged = () => {
    if (this._ownerDocument.hidden) this.suspendAndRelease('evicted', true)
    else this.resumeOrResize(false)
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
    if (this._disposed || !this._ready || !this._app || !this.shouldBeLive()) return
    const clientW = this.options.root.clientWidth
    const clientH = this.options.root.clientHeight
    if (this.options.ignoreZeroSize && (clientW <= 0 || clientH <= 0)) return
    const app = this._app
    this.options.onBeforeResize?.(clientW, clientH)
    this.width = Math.max(1, clientW)
    this.height = Math.max(1, clientH)

    // Full DPI when the backing store fits; otherwise the highest resolution the device can allocate.
    // Labels follow renderer.resolution, so they rasterize at the effective value too.
    app.renderer.resize(
      this.width,
      this.height,
      Math.min(this._owner.devicePixelRatio || 1, this.backingLimit / this.width, this.backingLimit / this.height)
    )
    const gl = this.gl
    if (gl && !gl.isContextLost() && !this.backed(gl, app)) {
      // Browsers may allocate less than the advertised limits and clamp silently. Follow what was allocated.
      const resolution = Math.min(gl.drawingBufferWidth / this.width, gl.drawingBufferHeight / this.height)
      if (resolution > 0) app.renderer.resize(this.width, this.height, resolution)
      if (!(resolution > 0) || !this.backed(gl, app)) {
        this.cancelFrame()
        webglContextBudget.markReleased(this.participant)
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
    this.resumeOrResize(false)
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
        if (!this._disposed && this._ready && this._app) this.options.onDraw()
      })
    }
  }

  dispose(): void {
    if (this._disposed) return
    this._disposed = true
    this._dragging = false
    this.clearHoverTimer()
    this.interactions.dispose()
    this.workspaceSurface.dispose()
    this.adoption.dispose()
    this.size.dispose()
    this.visibility.dispose()
    this._ownerDocument.removeEventListener('visibilitychange', this.visibilityChanged)
    this._owner.removeEventListener('blur', this.ownerWindowBlur)
    this.pixelRatioQuery?.removeEventListener('change', this.pixelRatioChanged)
    this.pixelRatioQuery = undefined
    this.releaseContext('disposed', false)
    this.budgetRegistration.dispose()
    clearPixiTexturePoolIfIdle()
  }
}
