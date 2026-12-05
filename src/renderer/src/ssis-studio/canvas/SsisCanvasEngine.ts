// PixiJS WebGL engine for SSIS Studio Control Flow & Event Handlers (PR 3A).
// Imports 'pixi.js/unsafe-eval' to preserve Varia's strict CSP (matching PlanCanvas.ts & FlowCanvas.ts).
import 'pixi.js/unsafe-eval'
import { Application, CanvasTextMetrics, Container, Graphics, GraphicsPath, Text, TextStyle, TexturePool } from 'pixi.js'
import type { Platform } from '../../../../shared/commands/keybindings'
import { iconStroke, svgIcons } from '../../../../shared/icons'
import { toolboxItemForKind } from '../../../../shared/ssis-studio/graph'
import { radii, typeScale } from '../../../../shared/theme/metrics'
import { gesturesFor } from '../../core/gestures'
import { isSurfaceWorkspaceHidden, registerPixiSurface, type PixiSurfaceHandle } from '../../core/pixi-lifecycle'
import type { Disposable } from '../../core/types'
import { observeIntersection, observeResize, windowOf, windows } from '../../core/windows'
import { uiFontFamily } from '../../fonts'
import { pressButton } from '../../grid/selection'
import { fit, zoomAt, type Camera } from '../../plans/geometry'
import { LabelPool } from '../../plans/labels'
import {
  CONTAINER_HEADER_HEIGHT,
  PORT_RADIUS,
  hitTestScene,
  nodesInMarquee,
  type CanvasHitTarget,
  type ControlFlowScene,
  type PlacedConstraint,
  type PlacedControlFlowNode,
  type Point
} from './ControlFlowGraph'

export interface SsisCanvasColors {
  readonly isDark: boolean
  readonly canvas: string
  readonly dots: string
  readonly card: string
  readonly cardHeader: string
  readonly containerBg: string
  readonly overlay: string
  readonly text: string
  readonly textStrong: string
  readonly muted: string
  readonly border: string
  readonly borderStrong: string
  readonly accent: string
  readonly accentSurface: string
  readonly textAccent: string
  readonly selection: string
  readonly success: string
  readonly error: string
  readonly warning: string
  readonly blue: string
  readonly purple: string
  readonly teal: string
}

export interface SsisCanvasOptions {
  readonly root: HTMLElement
  scene: ControlFlowScene
  colors: SsisCanvasColors
  selectedNodes: ReadonlySet<string>
  selectedConstraints: ReadonlySet<string>
  camera?: Camera
  interactionMode: 'select' | 'pan'
  readonly platform?: Platform
  onSelectNodes(ids: ReadonlySet<string>): void
  onSelectConstraint(id: string | null): void
  onToggleContainerCollapse(containerId: string): void
  onPreviewDrag(dx: number, dy: number): void
  onCommitDrag(dx: number, dy: number): void
  onConnect(fromNodeId: string, toNodeId: string): void
  onDoubleClickNode(nodeId: string): void
  onDoubleClickConstraint(constraintId: string): void
  onCameraChanged(camera: Camera, viewportWidth: number, viewportHeight: number, userInitiated: boolean): void
  onFailed(): void
}

const iconPaths = new Map(Object.entries(svgIcons).map(([key, icon]) => [key, new GraphicsPath(icon.path)]))
const gridPitch = 18
const gridDotRadius = 1.15
const dashLen = 6
const dashGap = 4

export class SsisCanvasEngine {
  private readonly app = new Application()
  private readonly world = new Container()
  private readonly grid = new Graphics()
  private readonly containersLayer = new Graphics()
  private readonly edgesLayer = new Graphics()
  private readonly cardsLayer = new Graphics()
  private readonly labelsLayer = new Container()
  private readonly overlayLayer = new Graphics()

  private readonly styles = {
    title: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.sm.size, fontWeight: '600' }),
    sub: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.xs.size }),
    badge: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.xs.size, fontWeight: '700' }),
    containerTitle: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.sm.size, fontWeight: '600' })
  }
  private readonly toned = new Map<string, TextStyle>()
  private readonly fitted = new Map<string, string>()
  private readonly pool = new LabelPool<Text>(() => {
    const sprite = new Text({ text: '', style: this.styles.sub, roundPixels: true })
    this.labelsLayer.addChild(sprite)
    return sprite
  }, sprite => { sprite.visible = false }, sprite => sprite.destroy(), 256)

  private camera: Camera
  private cameraRequested: boolean
  private placed = false
  private ready = false
  private disposed = false
  private visible = true
  private workspaceHidden = false
  private frame = 0
  private width = 1
  private height = 1
  private backingLimit = Infinity

  private hoveredNodeId: string | null = null
  private hoveredConstraintId: string | null = null
  private hoveredPort: { readonly nodeId: string; readonly port: 'in' | 'out' } | null = null

  private panDrag?: { readonly id: number; x: number; y: number; moved: boolean }
  private nodeDrag?: { readonly id: number; startWorld: Point; lastDx: number; lastDy: number; moved: boolean }
  private marqueeDrag?: { readonly id: number; startWorld: Point; curWorld: Point; additive: boolean }
  private connectDrag?: { readonly id: number; readonly fromNodeId: string; x: number; y: number; overNodeId: string | null }
  private dragOffset: Point = { x: 0, y: 0 }

  private owner: Window
  private ownerDocument: Document
  private pixelRatioQuery?: MediaQueryList
  private readonly sizeObserver: Disposable
  private readonly intersectionObserver: Disposable
  private readonly workspaceSurface: PixiSurfaceHandle
  private readonly adoption: Disposable

  constructor(private readonly options: SsisCanvasOptions) {
    this.camera = options.camera ?? { x: 0, y: 0, scale: 1 }
    this.cameraRequested = !!options.camera
    this.owner = windowOf(options.root)
    this.ownerDocument = options.root.ownerDocument
    this.ownerDocument.addEventListener('visibilitychange', this.visibilityChanged)
    this.watchPixelRatio()

    this.adoption = windows.onDidAdopt(() => {
      const doc = options.root.ownerDocument
      if (this.ownerDocument === doc) {
        this.workspaceSurface.sync()
        return
      }
      this.cancelFrame()
      this.ownerDocument.removeEventListener('visibilitychange', this.visibilityChanged)
      this.owner = windowOf(options.root)
      this.ownerDocument = doc
      this.ownerDocument.addEventListener('visibilitychange', this.visibilityChanged)
      this.watchPixelRatio()
      this.workspaceSurface.sync()
      if (!this.workspaceHidden) this.resize()
    })

    this.sizeObserver = observeResize(options.root, () => {
      if (!this.workspaceHidden) this.resize()
    })
    this.intersectionObserver = observeIntersection(options.root, entries => {
      this.visible = entries.some(entry => entry.isIntersecting)
      if (this.visible && !this.workspaceHidden) this.resize()
      else this.cancelFrame()
    })
    this.workspaceHidden = isSurfaceWorkspaceHidden(options.root)
    this.workspaceSurface = registerPixiSurface(options.root, {
      pause: () => {
        this.workspaceHidden = true
        this.cancelFrame()
        if (this.ready) this.app.ticker?.stop()
      },
      resume: () => {
        this.workspaceHidden = false
        if (this.visible) this.resize()
      }
    })

    options.root.addEventListener('wheel', this.onWheel, { passive: false })
    options.root.addEventListener('pointerdown', this.onPointerDown)
    options.root.addEventListener('pointermove', this.onPointerMove)
    options.root.addEventListener('pointerup', this.onPointerUp)
    options.root.addEventListener('pointercancel', this.onPointerCancel)
    options.root.addEventListener('lostpointercapture', this.onPointerCancel)
    options.root.addEventListener('pointerleave', this.onPointerLeave)
    options.root.addEventListener('dblclick', this.onDoubleClick)

    void this.initialize()
  }

  private async initialize(): Promise<void> {
    try {
      await this.app.init({
        preference: 'webgl',
        autoStart: false,
        sharedTicker: false,
        antialias: true,
        backgroundAlpha: 0,
        resolution: this.owner.devicePixelRatio || 1,
        autoDensity: true
      })
      this.ready = true
      if (this.disposed) {
        this.app.destroy(true, { children: true })
        return
      }
      this.app.canvas.setAttribute('aria-hidden', 'true')
      this.app.canvas.addEventListener('webglcontextlost', this.contextLost)
      this.options.root.append(this.app.canvas)
      this.world.addChild(this.containersLayer, this.edgesLayer, this.cardsLayer, this.labelsLayer, this.overlayLayer)
      this.app.stage.addChild(this.grid, this.world)

      const gl = this.gl
      if (gl) {
        const limits = [
          gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
          gl.getParameter(gl.MAX_TEXTURE_SIZE),
          ...Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS) as ArrayLike<number> | null ?? [])
        ]
        this.backingLimit = Math.min(...limits.filter((value): value is number => typeof value === 'number' && value > 0))
      }

      if (!this.workspaceHidden) this.resize()
    } catch {
      try { this.app.destroy(true, { children: true }) } catch { /* Failed before renderer existed. */ }
      this.ready = false
      if (!this.disposed) this.options.onFailed()
    }
  }

  private get gl(): WebGLRenderingContext | undefined {
    return (this.app.renderer as { gl?: WebGLRenderingContext }).gl
  }

  private backed(gl: WebGLRenderingContext): boolean {
    return gl.drawingBufferWidth === Math.max(1, this.app.canvas.width)
      && gl.drawingBufferHeight === Math.max(1, this.app.canvas.height)
  }

  private contextLost = (event: Event) => {
    event.preventDefault()
    this.cancelFrame()
    this.options.onFailed()
  }

  private visibilityChanged = () => {
    if (this.ownerDocument.hidden) this.cancelFrame()
    else if (!this.workspaceHidden) this.resize()
  }

  private watchPixelRatio(): void {
    this.pixelRatioQuery?.removeEventListener('change', this.pixelRatioChanged)
    this.pixelRatioQuery = this.owner.matchMedia(`(resolution: ${this.owner.devicePixelRatio || 1}dppx)`)
    this.pixelRatioQuery.addEventListener('change', this.pixelRatioChanged, { once: true })
  }

  private pixelRatioChanged = () => {
    if (this.disposed) return
    this.watchPixelRatio()
    if (!this.workspaceHidden) this.resize()
  }

  /** Resizes WebGL backing store; refuses `0×0` resize while hidden or collapsed. */
  private resize(): void {
    if (this.disposed || !this.ready || this.workspaceHidden) return
    const clientW = this.options.root.clientWidth
    const clientH = this.options.root.clientHeight
    if (clientW <= 0 || clientH <= 0) return

    this.width = clientW
    this.height = clientH
    const dpr = Math.min(this.owner.devicePixelRatio || 1, this.backingLimit / this.width, this.backingLimit / this.height)
    this.app.renderer.resize(this.width, this.height, Math.max(0.5, dpr))

    const gl = this.gl
    if (gl && !gl.isContextLost() && !this.backed(gl)) {
      const resolution = Math.min(gl.drawingBufferWidth / this.width, gl.drawingBufferHeight / this.height)
      if (resolution > 0) this.app.renderer.resize(this.width, this.height, resolution)
      if (!(resolution > 0) || !this.backed(gl)) {
        this.cancelFrame()
        this.options.onFailed()
        return
      }
    }

    if (!this.placed && this.width > 1 && this.height > 1) {
      this.placed = true
      if (this.cameraRequested) this.moveCamera(this.camera, true, false)
      else this.zoomToFit(false)
    } else {
      this.options.onCameraChanged({ ...this.camera }, this.width, this.height, false)
      this.invalidate()
    }
  }

  private cancelFrame(): void {
    if (this.frame) this.owner.cancelAnimationFrame(this.frame)
    this.frame = 0
  }

  private invalidate(): void {
    if (!this.frame && this.ready && !this.disposed && this.visible && !this.workspaceHidden && !this.ownerDocument.hidden) {
      this.frame = this.owner.requestAnimationFrame(() => {
        this.frame = 0
        this.draw()
      })
    }
  }

  // --- Public API ------------------------------------------------------------------------------------------------------

  syncSurface(): void {
    this.workspaceSurface.sync()
    if (!this.workspaceHidden && this.visible) this.resize()
  }

  update(
    scene: ControlFlowScene,
    selectedNodes: ReadonlySet<string>,
    selectedConstraints: ReadonlySet<string>,
    interactionMode: 'select' | 'pan'
  ): void {
    this.options.scene = scene
    this.options.selectedNodes = selectedNodes
    this.options.selectedConstraints = selectedConstraints
    this.options.interactionMode = interactionMode
    this.invalidate()
  }

  colors(colors: SsisCanvasColors): void {
    this.options.colors = colors
    this.invalidate()
  }

  getCamera(): Camera {
    return { ...this.camera }
  }

  getViewportSize(): { readonly width: number; readonly height: number } {
    return { width: this.width, height: this.height }
  }

  setCamera(camera: Camera, notify = true): void {
    this.cameraRequested = true
    this.moveCamera(camera, notify, true)
  }

  zoom(factor: number): void {
    this.zoomAbout(this.width / 2, this.height / 2, factor)
  }

  resetZoom(): void {
    this.zoomAbout(this.width / 2, this.height / 2, 1 / this.camera.scale)
  }

  zoomToFit(userInitiated = true): void {
    const fitted = fit(this.options.scene.bounds, Math.max(120, this.width), Math.max(120, this.height))
    const clampedScale = Math.max(0.2, Math.min(1.0, fitted.scale))
    const b = this.options.scene.bounds
    this.moveCamera({
      scale: clampedScale,
      x: Math.round((this.width - b.width * clampedScale) / 2 - b.x * clampedScale),
      y: Math.round((this.height - b.height * clampedScale) / 2 - b.y * clampedScale)
    }, true, userInitiated)
  }

  clientToWorld(clientX: number, clientY: number): Point {
    const rect = this.options.root.getBoundingClientRect()
    return {
      x: (clientX - rect.left - this.camera.x) / this.camera.scale,
      y: (clientY - rect.top - this.camera.y) / this.camera.scale
    }
  }

  hitTestClient(clientX: number, clientY: number): CanvasHitTarget {
    const world = this.clientToWorld(clientX, clientY)
    return hitTestScene(this.options.scene, world.x, world.y)
  }

  private zoomAbout(screenX: number, screenY: number, factor: number): void {
    const nextScale = Math.max(0.15, Math.min(2.5, this.camera.scale * factor))
    this.moveCamera(zoomAt(this.camera, screenX, screenY, nextScale / this.camera.scale), true, true)
  }

  private moveCamera(camera: Camera, notify: boolean, userInitiated = true): void {
    if (![camera.x, camera.y, camera.scale].every(Number.isFinite) || camera.scale <= 0) return
    this.camera = {
      x: camera.x,
      y: camera.y,
      scale: Math.max(0.15, Math.min(2.5, camera.scale))
    }
    if (notify) this.options.onCameraChanged({ ...this.camera }, this.width, this.height, userInitiated)
    this.invalidate()
  }

  // --- Pointer ---------------------------------------------------------------------------------------------------------

  private onWheel = (event: WheelEvent) => {
    event.preventDefault()
    const gestures = gesturesFor(this.options.platform ?? 'win32')
    const rect = this.options.root.getBoundingClientRect()
    const mult = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1
    if (gestures.matches('global.wheelZoom', event)) {
      this.zoomAbout(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * mult * 0.0045))
    } else {
      const horizontal = gestures.matches('grid.extendSelection', event)
      const dx = (horizontal && !event.deltaX ? event.deltaY : event.deltaX) * mult
      const dy = (horizontal ? 0 : event.deltaY) * mult
      this.moveCamera({ ...this.camera, x: this.camera.x - dx, y: this.camera.y - dy }, true, true)
    }
  }

  private onPointerDown = (event: PointerEvent) => {
    if (this.panDrag || this.nodeDrag || this.marqueeDrag || this.connectDrag) return
    const world = this.clientToWorld(event.clientX, event.clientY)
    const hit = hitTestScene(this.options.scene, world.x, world.y)
    const press = pressButton(event, this.options.platform ?? 'win32')

    // Secondary click (right-click / macOS Ctrl+click): select clicked target so MenuService acts on it!
    if (press === 'secondary') {
      if (hit.kind === 'node') {
        if (!this.options.selectedNodes.has(hit.nodeId)) {
          this.options.onSelectNodes(new Set([hit.nodeId]))
        }
      } else if (hit.kind === 'constraint') {
        this.options.onSelectConstraint(hit.constraintId)
      }
      return
    }

    if (press !== 'primary' && event.button !== 1) return
    event.preventDefault()
    this.options.root.focus({ preventScroll: true })
    this.options.root.setPointerCapture(event.pointerId)

    // Middle-button or explicit Pan mode always pans
    if (event.button === 1 || (this.options.interactionMode === 'pan' && hit.kind === 'canvas')) {
      this.panDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false }
      this.options.root.style.cursor = 'grabbing'
      return
    }

    if (hit.kind === 'collapseButton') {
      this.options.onToggleContainerCollapse(hit.nodeId)
      if (this.options.root.hasPointerCapture(event.pointerId)) this.options.root.releasePointerCapture(event.pointerId)
      return
    }

    if (hit.kind === 'port' && hit.port === 'out') {
      this.connectDrag = { id: event.pointerId, fromNodeId: hit.nodeId, x: world.x, y: world.y, overNodeId: null }
      this.invalidate()
      return
    }

    if (hit.kind === 'node') {
      const gestures = gesturesFor(this.options.platform ?? 'win32')
      const multiKey = gestures.matches('grid.addToSelection', event) || gestures.matches('grid.extendSelection', event)
      if (multiKey) {
        const next = new Set(this.options.selectedNodes)
        if (next.has(hit.nodeId)) next.delete(hit.nodeId)
        else next.add(hit.nodeId)
        this.options.onSelectNodes(next)
      } else if (!this.options.selectedNodes.has(hit.nodeId)) {
        this.options.onSelectNodes(new Set([hit.nodeId]))
      }
      this.nodeDrag = { id: event.pointerId, startWorld: world, lastDx: 0, lastDy: 0, moved: false }
      this.dragOffset = { x: 0, y: 0 }
      return
    }

    if (hit.kind === 'constraint') {
      this.options.onSelectConstraint(hit.constraintId)
      if (this.options.root.hasPointerCapture(event.pointerId)) this.options.root.releasePointerCapture(event.pointerId)
      return
    }

    // Empty canvas: Select mode draws marquee selection box (or clears selection on click); Pan mode pans.
    if (this.options.interactionMode === 'select') {
      const gestures = gesturesFor(this.options.platform ?? 'win32')
      const additive = gestures.matches('grid.addToSelection', event) || gestures.matches('grid.extendSelection', event)
      this.marqueeDrag = { id: event.pointerId, startWorld: world, curWorld: world, additive }
      this.invalidate()
    } else {
      this.panDrag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false }
      this.options.root.style.cursor = 'grabbing'
    }
  }

  private onPointerMove = (event: PointerEvent) => {
    if (this.panDrag?.id === event.pointerId) {
      const dx = event.clientX - this.panDrag.x
      const dy = event.clientY - this.panDrag.y
      if (Math.abs(dx) + Math.abs(dy) > 2) this.panDrag.moved = true
      if (this.panDrag.moved) {
        this.moveCamera({ ...this.camera, x: this.camera.x + dx, y: this.camera.y + dy }, true)
        this.panDrag.x = event.clientX
        this.panDrag.y = event.clientY
      }
      return
    }

    if (this.connectDrag?.id === event.pointerId) {
      const world = this.clientToWorld(event.clientX, event.clientY)
      const hit = hitTestScene(this.options.scene, world.x, world.y)
      let over: string | null = null
      if ((hit.kind === 'node' || hit.kind === 'port') && hit.nodeId !== this.connectDrag.fromNodeId) {
        const fromNode = this.options.scene.nodeById.get(this.connectDrag.fromNodeId)
        const targetNode = this.options.scene.nodeById.get(hit.nodeId)
        if (fromNode && targetNode && fromNode.scopeKey === targetNode.scopeKey) {
          over = targetNode.id
        }
      }
      this.connectDrag = { ...this.connectDrag, x: world.x, y: world.y, overNodeId: over }
      this.invalidate()
      return
    }

    if (this.nodeDrag?.id === event.pointerId) {
      const world = this.clientToWorld(event.clientX, event.clientY)
      const dx = Math.round(world.x - this.nodeDrag.startWorld.x)
      const dy = Math.round(world.y - this.nodeDrag.startWorld.y)
      if (!this.nodeDrag.moved && Math.hypot(dx, dy) * this.camera.scale >= 3) {
        this.nodeDrag.moved = true
      }
      if (this.nodeDrag.moved && (dx !== this.nodeDrag.lastDx || dy !== this.nodeDrag.lastDy)) {
        this.nodeDrag.lastDx = dx
        this.nodeDrag.lastDy = dy
        this.dragOffset = { x: dx, y: dy }
        this.options.onPreviewDrag(dx, dy)
        this.invalidate()
      }
      return
    }

    if (this.marqueeDrag?.id === event.pointerId) {
      const world = this.clientToWorld(event.clientX, event.clientY)
      this.marqueeDrag = { ...this.marqueeDrag, curWorld: world }
      this.invalidate()
      return
    }

    // Hover feedback
    if (!event.buttons && event.pointerType !== 'touch') {
      const world = this.clientToWorld(event.clientX, event.clientY)
      const hit = hitTestScene(this.options.scene, world.x, world.y)
      const nextNode = hit.kind === 'node' ? hit.nodeId : null
      const nextConstraint = hit.kind === 'constraint' ? hit.constraintId : null
      const nextPort = hit.kind === 'port' ? { nodeId: hit.nodeId, port: hit.port } : null

      if (this.options.interactionMode === 'pan') {
        this.options.root.style.cursor = hit.kind === 'port' ? 'crosshair' : hit.kind === 'collapseButton' ? 'pointer' : 'grab'
      } else if (hit.kind === 'port') {
        this.options.root.style.cursor = 'crosshair'
      } else if (hit.kind === 'node' || hit.kind === 'collapseButton' || hit.kind === 'constraint') {
        this.options.root.style.cursor = 'pointer'
      } else {
        this.options.root.style.cursor = ''
      }

      if (
        nextNode !== this.hoveredNodeId
        || nextConstraint !== this.hoveredConstraintId
        || nextPort?.nodeId !== this.hoveredPort?.nodeId
        || nextPort?.port !== this.hoveredPort?.port
      ) {
        this.hoveredNodeId = nextNode
        this.hoveredConstraintId = nextConstraint
        this.hoveredPort = nextPort
        this.invalidate()
      }
    }
  }

  private onPointerUp = (event: PointerEvent) => {
    if (this.options.root.hasPointerCapture(event.pointerId)) {
      this.options.root.releasePointerCapture(event.pointerId)
    }

    if (this.panDrag?.id === event.pointerId) {
      const moved = this.panDrag.moved
      this.panDrag = undefined
      this.options.root.style.cursor = this.options.interactionMode === 'pan' ? 'grab' : ''
      if (!moved) {
        this.options.onSelectNodes(new Set())
        this.options.onSelectConstraint(null)
      }
      return
    }

    if (this.connectDrag?.id === event.pointerId) {
      const { fromNodeId, overNodeId } = this.connectDrag
      this.connectDrag = undefined
      this.invalidate()
      if (overNodeId) this.options.onConnect(fromNodeId, overNodeId)
      return
    }

    if (this.nodeDrag?.id === event.pointerId) {
      const { moved, lastDx, lastDy } = this.nodeDrag
      this.nodeDrag = undefined
      this.dragOffset = { x: 0, y: 0 }
      if (moved && (lastDx !== 0 || lastDy !== 0)) {
        this.options.onCommitDrag(lastDx, lastDy)
      }
      this.invalidate()
      return
    }

    if (this.marqueeDrag?.id === event.pointerId) {
      const { startWorld, curWorld, additive } = this.marqueeDrag
      this.marqueeDrag = undefined
      const dx = curWorld.x - startWorld.x
      const dy = curWorld.y - startWorld.y
      if (Math.hypot(dx, dy) * this.camera.scale >= 4) {
        const hitIds = nodesInMarquee(this.options.scene, { x: startWorld.x, y: startWorld.y, width: dx, height: dy })
        const next = additive ? new Set([...this.options.selectedNodes, ...hitIds]) : new Set(hitIds)
        this.options.onSelectNodes(next)
      } else if (!additive) {
        this.options.onSelectNodes(new Set())
        this.options.onSelectConstraint(null)
      }
      this.invalidate()
    }
  }

  private onPointerCancel = (event: PointerEvent) => {
    if (this.panDrag?.id === event.pointerId) this.panDrag = undefined
    if (this.connectDrag?.id === event.pointerId) this.connectDrag = undefined
    if (this.nodeDrag?.id === event.pointerId) {
      this.nodeDrag = undefined
      this.dragOffset = { x: 0, y: 0 }
      this.options.onPreviewDrag(0, 0)
    }
    if (this.marqueeDrag?.id === event.pointerId) this.marqueeDrag = undefined
    this.invalidate()
  }

  private onPointerLeave = () => {
    if (this.hoveredNodeId || this.hoveredConstraintId || this.hoveredPort) {
      this.hoveredNodeId = null
      this.hoveredConstraintId = null
      this.hoveredPort = null
      this.invalidate()
    }
  }

  private onDoubleClick = (event: MouseEvent) => {
    const world = this.clientToWorld(event.clientX, event.clientY)
    const hit = hitTestScene(this.options.scene, world.x, world.y)
    if (hit.kind === 'node') this.options.onDoubleClickNode(hit.nodeId)
    else if (hit.kind === 'constraint') this.options.onDoubleClickConstraint(hit.constraintId)
  }

  // --- Rendering -------------------------------------------------------------------------------------------------------

  private accentColorFor(accent: ReturnType<typeof toolboxItemForKind>['accent']): string {
    const c = this.options.colors
    switch (accent) {
      case 'accent': return c.accent
      case 'blue': return c.blue
      case 'purple': return c.purple
      case 'teal': return c.teal
      case 'warning': return c.warning
      case 'success': return c.success
      default: return c.muted
    }
  }

  private styled(base: TextStyle, fill: string): TextStyle {
    const key = `${base.fontSize}:${base.fontWeight}:${fill}`
    let style = this.toned.get(key)
    if (!style) {
      style = base.clone()
      style.fill = fill
      this.toned.set(key, style)
    }
    return style
  }

  private measure(text: string, style: TextStyle): number {
    return CanvasTextMetrics.measureText(text, style).width
  }

  private fitText(text: string, maxWidth: number, style: TextStyle): string {
    const key = `${style.fontSize}:${style.fontWeight}:${Math.floor(maxWidth)}:${text}`
    const cached = this.fitted.get(key)
    if (cached !== undefined) return cached
    let clean = text.replace(/\s+/g, ' ').trim()
    if (this.measure(clean, style) > maxWidth) {
      const chars = Array.from(clean)
      let lo = 0
      let hi = chars.length - 1
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        const candidate = chars.slice(0, mid).join('') + '…'
        if (this.measure(candidate, style) <= maxWidth) lo = mid
        else hi = mid - 1
      }
      clean = chars.slice(0, lo).join('') + '…'
    }
    if (this.fitted.size >= 2048) this.fitted.delete(this.fitted.keys().next().value!)
    this.fitted.set(key, clean)
    return clean
  }

  private drawDotGrid(): void {
    const c = this.options.colors
    this.grid.clear()
    const step = gridPitch * this.camera.scale
    if (step < 8) return
    const ox = ((this.camera.x % step) + step) % step
    const oy = ((this.camera.y % step) + step) % step
    for (let x = ox; x < this.width; x += step) {
      for (let y = oy; y < this.height; y += step) {
        this.grid.circle(x, y, gridDotRadius)
      }
    }
    this.grid.fill({ color: c.dots, alpha: c.isDark ? 0.55 : 0.65 })
  }

  private drawDashedPolyline(g: Graphics, points: readonly Point[], color: string, width: number, alpha: number): void {
    let carry = 0
    let drawing = true
    for (let i = 1; i < points.length; i++) {
      let x0 = points[i - 1]!.x
      let y0 = points[i - 1]!.y
      const x1 = points[i]!.x
      const y1 = points[i]!.y
      let remaining = Math.hypot(x1 - x0, y1 - y0)
      if (remaining < 1e-4) continue
      const ux = (x1 - x0) / remaining
      const uy = (y1 - y0) / remaining
      while (remaining > 0) {
        const segMax = drawing ? dashLen : dashGap
        const step = Math.min(remaining, segMax - carry)
        const nx = x0 + ux * step
        const ny = y0 + uy * step
        if (drawing) {
          g.moveTo(x0, y0).lineTo(nx, ny)
        }
        x0 = nx
        y0 = ny
        remaining -= step
        carry += step
        if (carry >= segMax - 1e-4) {
          carry = 0
          drawing = !drawing
        }
      }
    }
    g.stroke({ color, width, alpha, cap: 'round' })
  }

  private drawDashedRoundRect(g: Graphics, x: number, y: number, w: number, h: number, color: string, width: number, alpha: number): void {
    const pts: Point[] = [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h },
      { x, y }
    ]
    this.drawDashedPolyline(g, pts, color, width, alpha)
  }

  private draw(): void {
    const c = this.options.colors
    const { scene, selectedNodes, selectedConstraints } = this.options
    const textResolution = Math.max(1, Math.min(4, this.app.renderer.resolution * this.camera.scale))

    this.drawDotGrid()
    this.world.position.set(this.camera.x, this.camera.y)
    this.world.scale.set(this.camera.scale)

    this.containersLayer.clear()
    this.edgesLayer.clear()
    this.cardsLayer.clear()
    this.overlayLayer.clear()
    this.pool.begin()

    const putLabel = (key: string, text: string, x: number, y: number, style: TextStyle, anchorX = 0, alpha = 1) => {
      const sprite = this.pool.get(key)
      if (sprite.text !== text) sprite.text = text
      if (sprite.style !== style) sprite.style = style
      if (sprite.resolution !== textResolution) sprite.resolution = textResolution
      sprite.anchor.set(anchorX, 0)
      sprite.alpha = alpha
      sprite.position.set(x, y)
      sprite.visible = true
    }

    // 1. Containers (back-to-front by depth)
    for (const node of scene.nodes) {
      if (!node.isContainer) continue
      this.drawContainerCard(node, selectedNodes.has(node.id), this.hoveredNodeId === node.id, putLabel)
    }

    // 2. Precedence Constraints
    for (const edge of scene.constraints) {
      this.drawConstraint(edge, selectedConstraints.has(edge.id), this.hoveredConstraintId === edge.id, putLabel)
    }

    // 3. Task Cards
    for (const node of scene.nodes) {
      if (node.isContainer) continue
      this.drawTaskCard(node, selectedNodes.has(node.id), this.hoveredNodeId === node.id, putLabel)
    }

    // 4. Live Port Connecting Wire
    if (this.connectDrag) {
      const from = scene.nodeById.get(this.connectDrag.fromNodeId)
      if (from) {
        const p0 = from.outputPort
        const p3 = { x: this.connectDrag.x, y: this.connectDrag.y }
        const bend = Math.max(32, Math.abs(p3.y - p0.y) * 0.45)
        this.overlayLayer
          .moveTo(p0.x, p0.y)
          .bezierCurveTo(p0.x, p0.y + bend, p3.x, p3.y - bend, p3.x, p3.y)
          .stroke({ color: this.connectDrag.overNodeId ? c.success : c.accent, width: 2.2, alpha: 0.9 })
        this.overlayLayer.circle(p3.x, p3.y, 4.5).fill(this.connectDrag.overNodeId ? c.success : c.accent)
        if (this.connectDrag.overNodeId) {
          const target = scene.nodeById.get(this.connectDrag.overNodeId)
          if (target) {
            this.overlayLayer
              .roundRect(target.x - 3, target.y - 3, target.width + 6, target.height + 6, radii.lg.px + 3)
              .stroke({ color: c.success, width: 2, alpha: 0.85 })
          }
        }
      }
    }

    // 5. Marquee Selection Box
    if (this.marqueeDrag) {
      const x = Math.min(this.marqueeDrag.startWorld.x, this.marqueeDrag.curWorld.x)
      const y = Math.min(this.marqueeDrag.startWorld.y, this.marqueeDrag.curWorld.y)
      const w = Math.abs(this.marqueeDrag.curWorld.x - this.marqueeDrag.startWorld.x)
      const h = Math.abs(this.marqueeDrag.curWorld.y - this.marqueeDrag.startWorld.y)
      if (w > 2 || h > 2) {
        this.overlayLayer
          .rect(x, y, w, h)
          .fill({ color: c.accent, alpha: 0.12 })
          .stroke({ color: c.accent, width: 1.25 / this.camera.scale, alpha: 0.85 })
      }
    }

    if (this.pool.end()) TexturePool.clear(true)
    this.app.render()
    this.pruneTextCache()
    void this.dragOffset
  }

  private drawContainerCard(
    node: PlacedControlFlowNode,
    selected: boolean,
    hovered: boolean,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): void {
    const c = this.options.colors
    const g = this.containersLayer
    const spec = toolboxItemForKind(node.executable.kind)
    const accent = this.accentColorFor(spec.accent)
    const alpha = node.executable.disabled ? 0.52 : 1
    const r = radii.lg.px

    if (selected) {
      g.roundRect(node.x - 3, node.y - 3, node.width + 6, node.height + 6, r + 3)
        .stroke({ color: c.accent, width: 3, alpha: 0.28 })
    }

    // Container body
    g.roundRect(node.x, node.y, node.width, node.height, r)
      .fill({ color: c.containerBg, alpha: c.isDark ? 0.78 * alpha : 0.9 * alpha })

    // Header band
    const hdrH = node.collapsed ? node.height : CONTAINER_HEADER_HEIGHT
    g.roundRect(node.x + 1, node.y + 1, node.width - 2, hdrH - 1, r - 1)
      .fill({ color: c.cardHeader, alpha: 0.92 * alpha })

    // Top accent bar (3px Calm Pro stripe)
    g.roundRect(node.x + 1, node.y + 1, node.width - 2, 3, 2)
      .fill({ color: accent, alpha: 0.9 * alpha })

    if (!node.collapsed) {
      g.moveTo(node.x + 1, node.y + CONTAINER_HEADER_HEIGHT)
        .lineTo(node.x + node.width - 1, node.y + CONTAINER_HEADER_HEIGHT)
        .stroke({ color: c.border, width: 1, alpha })
    }

    // Outer border (dashed when disabled)
    const strokeColor = selected ? c.accent : hovered ? c.borderStrong : c.borderStrong
    if (node.executable.disabled) {
      this.drawDashedRoundRect(g, node.x, node.y, node.width, node.height, strokeColor, selected ? 2 : 1.5, alpha)
    } else {
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .stroke({ color: strokeColor, width: selected ? 2 : 1.5, alpha })
    }

    // Header icon
    const iconPath = iconPaths.get(spec.icon)
    if (iconPath) {
      g.context.save()
        .setTransform(0.95, 0, 0, 0.95, node.x + 10, node.y + Math.round((hdrH - 15) / 2) + 1)
        .path(iconPath)
        .stroke({ color: accent, width: iconStroke / 0.95, alpha })
        .restore()
    }

    // Collapse / Expand chevron button
    if (node.collapseButtonRect) {
      const btn = node.collapseButtonRect
      g.roundRect(btn.x, btn.y, btn.width, btn.height, 4)
        .fill({ color: c.overlay, alpha: 0.85 })
        .stroke({ color: c.borderStrong, width: 1 })
      const cx = btn.x + btn.width / 2
      const cy = btn.y + btn.height / 2
      if (node.collapsed) {
        // Right/expand chevron
        g.moveTo(cx - 2, cy - 3.5).lineTo(cx + 2.5, cy).lineTo(cx - 2, cy + 3.5)
          .stroke({ color: c.text, width: 1.4, cap: 'round', join: 'round' })
      } else {
        // Down/collapse chevron
        g.moveTo(cx - 3.5, cy - 2).lineTo(cx, cy + 2.5).lineTo(cx + 3.5, cy - 2)
          .stroke({ color: c.text, width: 1.4, cap: 'round', join: 'round' })
      }
    }

    // Badges on right of header (collapsed child count + fx indicator)
    let rightCursor = (node.collapseButtonRect?.x ?? (node.x + node.width - 10)) - 6
    if (node.executable.propertyExpressions.length > 0) {
      const fxW = 22
      rightCursor -= fxW
      g.roundRect(rightCursor, node.y + Math.round((hdrH - 16) / 2), fxW, 16, 4)
        .fill(c.accentSurface)
        .stroke({ color: c.accent, width: 1, alpha: 0.45 })
      putLabel(`fx:${node.id}`, 'fx', rightCursor + fxW / 2, node.y + Math.round((hdrH - 13) / 2), this.styled(this.styles.badge, c.textAccent), 0.5, alpha)
      rightCursor -= 6
    }

    if (node.collapsed && node.descendantCount > 0) {
      const countText = `${node.descendantCount} ${node.descendantCount === 1 ? 'task' : 'tasks'}`
      const badgeStyle = this.styled(this.styles.badge, c.muted)
      const countW = Math.ceil(this.measure(countText, badgeStyle)) + 10
      rightCursor -= countW
      g.roundRect(rightCursor, node.y + Math.round((hdrH - 16) / 2), countW, 16, 8)
        .fill(c.overlay)
        .stroke({ color: c.border, width: 1 })
      putLabel(`cnt:${node.id}`, countText, rightCursor + countW / 2, node.y + Math.round((hdrH - 13) / 2), badgeStyle, 0.5, alpha)
      rightCursor -= 6
    }

    // Container Title
    if (this.camera.scale >= 0.25) {
      const titleStyle = this.styled(this.styles.containerTitle, node.executable.disabled ? c.muted : c.textStrong)
      const titleMaxW = Math.max(40, rightCursor - (node.x + 32))
      putLabel(
        `ct:${node.id}`,
        this.fitText(node.executable.objectName, titleMaxW, titleStyle),
        node.x + 32,
        node.y + Math.round((hdrH - 16) / 2),
        titleStyle,
        0,
        alpha
      )
    }

    // Ports on container (top input, bottom output)
    this.drawPorts(g, node, selected || hovered)
  }

  private drawTaskCard(
    node: PlacedControlFlowNode,
    selected: boolean,
    hovered: boolean,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): void {
    const c = this.options.colors
    const g = this.cardsLayer
    const spec = toolboxItemForKind(node.executable.kind)
    const accent = this.accentColorFor(spec.accent)
    const alpha = node.executable.disabled ? 0.52 : 1
    const r = radii.lg.px

    // Subtle elevation shadow & selection ring
    if (selected) {
      g.roundRect(node.x - 3, node.y - 3, node.width + 6, node.height + 6, r + 3)
        .stroke({ color: c.accent, width: 3, alpha: 0.3 })
    } else {
      g.roundRect(node.x + 1, node.y + 2, node.width, node.height, r)
        .fill({ color: c.borderStrong, alpha: c.isDark ? 0.28 : 0.14 })
    }

    // Card background
    g.roundRect(node.x, node.y, node.width, node.height, r)
      .fill({ color: selected ? c.selection : c.card, alpha })

    // Top 3px type accent stripe
    g.roundRect(node.x + 1, node.y + 1, node.width - 2, 3, 2)
      .fill({ color: accent, alpha })

    // Border (dashed when disabled)
    const borderColor = selected ? c.accent : hovered ? c.accent : c.borderStrong
    if (node.executable.disabled) {
      this.drawDashedRoundRect(g, node.x, node.y, node.width, node.height, borderColor, selected ? 2 : 1.5, alpha)
    } else {
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .stroke({ color: borderColor, width: selected ? 2 : 1.5, alpha })
    }

    // Icon badge (24x24 rounded)
    const iconBoxX = node.x + 10
    const iconBoxY = node.y + 14
    g.roundRect(iconBoxX, iconBoxY, 26, 26, 5)
      .fill({ color: accent, alpha: c.isDark ? 0.16 * alpha : 0.12 * alpha })
      .stroke({ color: accent, width: 1, alpha: 0.35 * alpha })
    const iconPath = iconPaths.get(spec.icon)
    if (iconPath) {
      g.context.save()
        .setTransform(1, 0, 0, 1, iconBoxX + 5, iconBoxY + 5)
        .path(iconPath)
        .stroke({ color: accent, width: iconStroke, alpha })
        .restore()
    }

    // Optional fx badge on right
    let rightLimit = node.x + node.width - 10
    if (node.executable.propertyExpressions.length > 0) {
      const fxW = 24
      rightLimit -= fxW
      g.roundRect(rightLimit, node.y + 14, fxW, 17, 4)
        .fill(c.accentSurface)
        .stroke({ color: c.accent, width: 1, alpha: 0.45 })
      putLabel(`fx:${node.id}`, 'fx', rightLimit + fxW / 2, node.y + 16, this.styled(this.styles.badge, c.textAccent), 0.5, alpha)
      rightLimit -= 6
    }

    if (this.camera.scale >= 0.25) {
      const textX = iconBoxX + 34
      const textMaxW = Math.max(40, rightLimit - textX)
      const titleStyle = this.styled(this.styles.title, node.executable.disabled ? c.muted : c.textStrong)
      const subStyle = this.styled(this.styles.sub, c.muted)

      putLabel(
        `t:${node.id}`,
        this.fitText(node.executable.objectName, textMaxW, titleStyle),
        textX,
        node.y + 13,
        titleStyle,
        0,
        alpha
      )

      const subText = node.executable.disabled
        ? `${spec.label} · Disabled`
        : node.executable.kind === 'DataFlow' && node.executable.dataFlowComponentCount > 0
          ? `${spec.label} · ${node.executable.dataFlowComponentCount} comps`
          : (node.executable.description?.trim() || spec.label)
      putLabel(
        `s:${node.id}`,
        this.fitText(subText, Math.max(40, node.x + node.width - 10 - textX), subStyle),
        textX,
        node.y + 31,
        subStyle,
        0,
        alpha
      )
    }

    // Input & output ports
    this.drawPorts(g, node, selected || hovered)
  }

  private drawPorts(g: Graphics, node: PlacedControlFlowNode, emphasize: boolean): void {
    const c = this.options.colors
    const inHover = this.hoveredPort?.nodeId === node.id && this.hoveredPort.port === 'in'
    const outHover = this.hoveredPort?.nodeId === node.id && this.hoveredPort.port === 'out'
    const show = emphasize || inHover || outHover || !!this.connectDrag

    // Always draw subtle bottom output port handle; show both prominently on hover/select/connect
    const inRadius = inHover ? PORT_RADIUS + 1.5 : PORT_RADIUS - 1
    const outRadius = outHover ? PORT_RADIUS + 1.5 : PORT_RADIUS - 0.5
    if (show) {
      g.circle(node.inputPort.x, node.inputPort.y, inRadius)
        .fill(c.card)
        .stroke({ color: inHover ? c.accent : c.borderStrong, width: inHover ? 2 : 1.25 })
    }
    g.circle(node.outputPort.x, node.outputPort.y, outRadius)
      .fill(outHover ? c.success : c.card)
      .stroke({ color: outHover ? c.success : emphasize ? c.success : c.borderStrong, width: outHover ? 2 : 1.4 })
  }

  private drawConstraint(
    edge: PlacedConstraint,
    selected: boolean,
    hovered: boolean,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): void {
    const c = this.options.colors
    const g = this.edgesLayer
    const pc = edge.constraint
    const baseColor = pc.value === 'Failure' ? c.error : pc.value === 'Completion' ? c.blue : c.success
    const color = selected ? c.accent : baseColor
    const alpha = pc.disabled ? 0.35 : 1
    const width = selected ? 2.8 : hovered ? 2.4 : 1.9

    // Dashed line for OR (LogicalAnd === false) or disabled constraints
    if (!pc.logicalAnd || pc.disabled) {
      this.drawDashedPolyline(g, edge.samples, color, width, alpha)
    } else {
      g.moveTo(edge.p0.x, edge.p0.y)
        .bezierCurveTo(edge.cp1.x, edge.cp1.y, edge.cp2.x, edge.cp2.y, edge.p3.x, edge.p3.y)
        .stroke({ color, width, alpha, cap: 'round' })
    }

    // Crisp filled arrowhead at target port
    const tip = edge.p3
    const len = 8.5
    const spread = 0.44
    const ax1 = tip.x - len * Math.cos(edge.endAngle - spread)
    const ay1 = tip.y - len * Math.sin(edge.endAngle - spread)
    const ax2 = tip.x - len * Math.cos(edge.endAngle + spread)
    const ay2 = tip.y - len * Math.sin(edge.endAngle + spread)
    g.poly([tip.x, tip.y, ax1, ay1, ax2, ay2]).fill({ color, alpha })

    // Midpoint badge pill for fx / OR expressions
    if (edge.badgeText && this.camera.scale >= 0.3) {
      const style = this.styled(this.styles.badge, selected ? c.textAccent : color)
      const bw = Math.ceil(this.measure(edge.badgeText, style)) + 14
      const bh = 18
      const bx = edge.mid.x - bw / 2
      const by = edge.mid.y - bh / 2
      g.roundRect(bx, by, bw, bh, 9)
        .fill({ color: selected ? c.accentSurface : c.overlay, alpha: 0.96 })
        .stroke({ color, width: selected ? 1.5 : 1.1, alpha })
      putLabel(`eb:${edge.id}`, edge.badgeText, edge.mid.x, by + 2.5, style, 0.5, alpha)
    }
  }

  private pruneTextCache(): void {
    const cache = (this.app.renderer as unknown as { canvasText?: { _activeTextures?: Record<string, unknown> | null } }).canvasText?._activeTextures
    if (cache) for (const key in cache) if (cache[key] === null) delete cache[key]
  }

  dispose(): void {
    this.disposed = true
    this.cancelFrame()
    this.workspaceSurface.dispose()
    this.adoption.dispose()
    this.sizeObserver.dispose()
    this.intersectionObserver.dispose()

    const root = this.options.root
    root.removeEventListener('wheel', this.onWheel)
    root.removeEventListener('pointerdown', this.onPointerDown)
    root.removeEventListener('pointermove', this.onPointerMove)
    root.removeEventListener('pointerup', this.onPointerUp)
    root.removeEventListener('pointercancel', this.onPointerCancel)
    root.removeEventListener('lostpointercapture', this.onPointerCancel)
    root.removeEventListener('pointerleave', this.onPointerLeave)
    root.removeEventListener('dblclick', this.onDoubleClick)

    this.ownerDocument.removeEventListener('visibilitychange', this.visibilityChanged)
    this.pixelRatioQuery?.removeEventListener('change', this.pixelRatioChanged)

    this.pool.dispose()
    this.fitted.clear()
    if (this.ready) {
      this.app.canvas.removeEventListener('webglcontextlost', this.contextLost)
      this.app.destroy(true, { children: true, texture: true, textureSource: true })
    }
    TexturePool.clear(true)
    for (const style of [...Object.values(this.styles), ...this.toned.values()]) style.destroy()
    this.toned.clear()
  }
}
