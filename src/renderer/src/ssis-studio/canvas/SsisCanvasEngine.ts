// PixiJS WebGL engine for SSIS Studio Control Flow & Event Handlers (PR 3A).
// Shares WebGL lifecycle, CSP unsafe-eval setup, and crisp text/camera helpers via core/pixi-canvas.ts.
import { CanvasTextMetrics, Container, Graphics, GraphicsPath, ImageSource, Sprite, Text, TextStyle, Texture, TilingSprite } from 'pixi.js'
import type { Platform } from '../../../../shared/commands/keybindings'
import { iconStroke, svgIcons } from '../../../../shared/icons'
import { toolboxItemForKind, type SsisExecutableDto } from '../../../../shared/ssis-studio/graph'
import { dataFlowToolboxItemForKind, type SsisColumnTraceDto, type SsisDataFlowComponentDto } from '../../../../shared/ssis-studio/dataflow'
import { ComponentIconTextureCache } from './component-icon-textures'
import type { SsisNodeExecutionStatus, SsisPathRowCountUpdate } from '../../../../shared/ssis-studio/execution'
import type { SsisDiffOverlayKind } from '../../../../shared/ssis-studio/diff'
import type { SsisPortabilityTier } from '../../../../shared/ssis-studio/portability'
import {
  formatDeltaPercent,
  formatPerfDuration,
  formatRowsPerSec,
  type SsisNodeHeatMetric,
} from '../../../../shared/ssis-studio/perf'
import { radii, typeScale } from '../../../../shared/theme/metrics'
import { gesturesFor } from '../../core/gestures'
import {
  PixiCanvasHost,
  computeTextResolution,
  createCrispLabelPool,
  placeCrispLabel,
  prunePixiTextCache,
  quantizeTextResolution,
  snapWorldPosition
} from '../../core/pixi-canvas'
import { uiFontFamily } from '../../fonts'
import { pressButton } from '../../grid/selection'
import { intersects, viewport, zoomAt, type Rect } from '../../plans/geometry'
import { LabelPool } from '../../plans/labels'
import { areClear, CANVAS_TOP_INSET, computeFitCamera, computeKeepInViewCamera, computeResetCamera, computeRevealCamera, computeRevealItemsCamera, cutShare, isOnCanvas, isSameRect, MIN_FIT_SCALE, MIN_READABLE_SCALE, needsRefit, unionRect, withRoom, type CanvasCamera, type CanvasOverlays } from './canvas-overlays'
import { canvasStatusLabels } from '../run-status-labels'
import {
  CARD_BADGE_HEIGHT,
  CARD_FIRST_BADGE_MIDDLE,
  CARD_SECOND_BADGE_MIDDLE,
  CONTAINER_HEADER_HEIGHT,
  CONTAINER_ICON_LEFT,
  CONTAINER_TITLE_LEFT,
  PORT_RADIUS,
  collectDescendantIds,
  hitTestScene,
  nodesInMarquee,
  resolveDropTargetContainer,
  secondBadgeFits,
  type CanvasHitTarget,
  type ControlFlowScene,
  type DragReparentTarget,
  type PlacedCanvasAnnotation,
  type PlacedConstraint,
  type PlacedControlFlowNode,
  type Point
} from './ControlFlowGraph'
import {
  DF_CARD_HEADER_HEIGHT,
  DF_PORT_RADIUS,
  buildLineageHighlightSets,
  lineageDims,
  componentsInMarquee,
  hitTestDataFlowScene,
  pathPillRoom,
  PATH_PILL_HEIGHT,
  placePathPill,
  type DataFlowHitTarget,
  type DataFlowScene,
  type PlacedDataFlowComponent,
  type PlacedDataFlowPath
} from './DataFlowGraph'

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
  /** Set in the system colors of a contrast theme only: the same in its gray, for what a theme shows through. */
  readonly faded?: SsisCanvasColors
}

/** Red stays for what failed: the slowest item of a run that succeeded is amber, told from the next ones by its fuller meter and tint. */
export function heatColor({ heatTier, status }: Pick<SsisNodeHeatMetric, 'heatTier' | 'status'>, colors: SsisCanvasColors): string {
  if (status === 'failed') return colors.error
  return heatTier === 'critical' || heatTier === 'hot' ? colors.warning : heatTier === 'warm' ? colors.blue : colors.teal
}

export interface SsisDataFlowEngineOptions {
  scene: DataFlowScene
  selectedComponents: ReadonlySet<string>
  selectedPaths: ReadonlySet<string>
  activeLineage: SsisColumnTraceDto | null
  selectedLineageId: string | null
  pathRowCounts?: Readonly<Record<string, SsisPathRowCountUpdate>>
  attachedViewerPathIds?: ReadonlySet<string>
  diffOverlays?: Readonly<Record<string, SsisDiffOverlayKind>>
  heatMapMetrics?: Readonly<Record<string, SsisNodeHeatMetric>>
  portabilityTiers?: Readonly<Record<string, SsisPortabilityTier>>
  resolveComponentIcon?: (component: SsisDataFlowComponentDto) => string | undefined
  onSelectComponents(ids: ReadonlySet<string>): void
  onSelectPath(id: string | null): void
  onClickColumnPill(componentId: string, lineageId: string): void
  onConnectPath(fromComponentId: string, isErrorOutput: boolean, toComponentId: string): void
  onDoubleClickComponent(componentId: string): void
}

export interface SsisCanvasOptions {
  readonly root: HTMLElement
  scene: ControlFlowScene
  dataFlow?: SsisDataFlowEngineOptions
  colors: SsisCanvasColors
  selectedNodes: ReadonlySet<string>
  selectedConstraints: ReadonlySet<string>
  nodeExecutionStatuses?: Readonly<Record<string, SsisNodeExecutionStatus>>
  diffOverlays?: Readonly<Record<string, SsisDiffOverlayKind>>
  heatMapMetrics?: Readonly<Record<string, SsisNodeHeatMetric>>
  portabilityTiers?: Readonly<Record<string, SsisPortabilityTier>>
  resolveTaskIcon?: (executable: SsisExecutableDto) => string | undefined
  renamingNodeId?: string | null
  fitTopInset?: number
  /** Zoom-to-fit leaves out most of the margin around the diagram, for a canvas that is always low. */
  readonly fitTight?: boolean
  /** What floats over the canvas now, so zoom-to-fit and kept-in-view items stay clear of it. */
  overlays?(): CanvasOverlays
  camera?: CanvasCamera
  interactionMode: 'select' | 'pan'
  readonly platform?: Platform
  /** Whether the hosting sub-tab starts active (default `true`). When `false`, WebGL allocation is deferred until `setActive(true)`. */
  readonly initialActive?: boolean
  onSelectNodes(ids: ReadonlySet<string>): void
  onSelectConstraint(id: string | null): void
  onToggleContainerCollapse(containerId: string): void
  onPreviewDrag?(dx: number, dy: number): void
  onCommitDrag(dx: number, dy: number, reparentTarget?: DragReparentTarget, draggedIds?: ReadonlySet<string>): void
  onConnect(fromNodeId: string, toNodeId: string): void
  onDoubleClickNode(nodeId: string): void
  onDoubleClickConstraint(constraintId: string): void
  onCameraChanged(camera: CanvasCamera, viewportWidth: number, viewportHeight: number, userInitiated: boolean): void
  onInitialized?(): void
  /** After each drawing, in its frame. */
  onDrawn?(): void
  onFailed(): void
}

const iconPaths = new Map(Object.entries(svgIcons).map(([key, icon]) => [key, new GraphicsPath(icon.path)]))
const gridPitch = 18
const gridDotRadius = 1.15
const gridTileSize = 36
const zoomSettleMs = 140
/** The height of capitals in a UI font, as a share of its size. */
const CAP_HEIGHT = 0.7
const minCardTitleWidth = 64
const dashLen = 6
const dashGap = 4

function rectContains(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x
    && inner.y >= outer.y
    && inner.x + inner.width <= outer.x + outer.width
    && inner.y + inner.height <= outer.y + outer.height
}

function scaleBandOf(scale: number): number {
  if (scale < 0.25) return 0
  if (scale < 0.3) return 1
  if (scale < 0.35) return 2
  return 3
}

export class SsisCanvasEngine {
  private readonly host: PixiCanvasHost
  private world?: Container
  private gridSprite?: TilingSprite
  private gridTexture: Texture = Texture.EMPTY
  private gridTextureKey = ''
  private containersLayer?: Graphics
  private edgesLayer?: Graphics
  private cardsLayer?: Graphics
  private iconsLayer?: Container
  private overlayLayer?: Graphics

  private readonly styles = {
    title: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.sm.size, fontWeight: '600' }),
    sub: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.xs.size }),
    badge: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.xs.size, fontWeight: '700' }),
    pill: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.xs.size, fontWeight: '500' }),
    pillLit: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.xs.size, fontWeight: '600' }),
    containerTitle: new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.sm.size, fontWeight: '600' })
  }
  private readonly toned = new Map<string, TextStyle>()
  private readonly fitted = new Map<string, string>()
  private readonly measured = new Map<string, number>()
  /** Where the drawn paths' pills are, in world coordinates. */
  private readonly pathPills = new Map<string, Rect>()
  private readonly ascents = new Map<string, number>()
  private pool?: LabelPool<Text>
  private readonly iconTextures = new ComponentIconTextureCache({
    onTextureReady: () => {
      this.sceneDirty = true
      this.invalidate()
    },
    onTextureEvicted: evicted => {
      if (this.iconsLayer) {
        for (const child of this.iconsLayer.children) {
          if (child instanceof Sprite && child.texture === evicted) {
            child.texture = Texture.EMPTY
            child.visible = false
          }
        }
      }
      this.sceneDirty = true
    }
  })
  private iconPool?: LabelPool<Sprite>

  private camera: CanvasCamera
  private cameraRequested: boolean
  private placed = false
  private disposed = false

  // P1-33: Dirty flags, viewport culling cache, and interactive wheel-zoom text resolution quantization
  private sceneDirty = true
  private overlayDirty = true
  private lastSceneCullRect: Rect | null = null
  private lastSceneTextRes = 0
  private lastSceneScaleBand = -1
  private zoomInteractive = false
  private zoomSettleTimer: ReturnType<typeof setTimeout> | null = null

  private hoveredNodeId: string | null = null
  private hoveredConstraintId: string | null = null
  private hoveredPort: { readonly nodeId: string; readonly port: 'in' | 'out' | 'dataOut' | 'errorOut' } | null = null
  private hoveredPill: { readonly componentId: string; readonly lineageId: string } | null = null

  private panDrag?: { readonly id: number; readonly isMiddleButton: boolean; x: number; y: number; moved: boolean }
  private nodeDrag?: {
    readonly id: number
    readonly startWorld: Point
    readonly clickedNodeId: string
    readonly draggedIds: ReadonlySet<string>
    readonly multiKey: boolean
    lastDx: number
    lastDy: number
    moved: boolean
    reparentTarget?: DragReparentTarget
  }
  private marqueeDrag?: { readonly id: number; startWorld: Point; curWorld: Point; additive: boolean }
  private connectDrag?: { readonly id: number; readonly fromNodeId: string; readonly isErrorOutput?: boolean; x: number; y: number; overNodeId: string | null }

  /** The container that takes what is dragged over the canvas from outside it, such as from the Toolbox. */
  private dropContainerId: string | null = null

  private lastSize?: { readonly width: number; readonly height: number }
  private runRevealPending = false
  private runActive = false
  /** The user's own view, or the fitted one, and the canvas size it was for, while the camera differs only to show what they follow. `run`: a package ran since. */
  private roomier?: { readonly camera: CanvasCamera; readonly width: number; readonly height: number; readonly run?: boolean }
  /** The canvas a restored `roomier` was left in, until its diagram is loaded and the camera adjusted to the canvas as it is now. */
  private restoredFrom?: { readonly width: number; readonly height: number }

  constructor(private readonly options: SsisCanvasOptions) {
    this.camera = options.camera ?? { x: 0, y: 0, scale: 1 }
    this.cameraRequested = !!options.camera
    this.takeRoomier(this.camera)

    options.root.addEventListener('wheel', this.onWheel, { passive: false })
    options.root.addEventListener('pointerdown', this.onPointerDown)
    options.root.addEventListener('pointermove', this.onPointerMove)
    options.root.addEventListener('pointerup', this.onPointerUp)
    options.root.addEventListener('pointercancel', this.onPointerCancel)
    options.root.addEventListener('lostpointercapture', this.onPointerCancel)
    options.root.addEventListener('pointerleave', this.onPointerLeave)
    options.root.addEventListener('dblclick', this.onDoubleClick)

    this.host = new PixiCanvasHost({
      root: options.root,
      ignoreZeroSize: true,
      initialActive: options.initialActive ?? true,
      onReady: app => {
        this.iconTextures.reset()
        this.world = new Container()
        this.gridSprite = new TilingSprite({ texture: Texture.EMPTY, width: 1, height: 1 })
        this.gridTexture = Texture.EMPTY
        this.gridTextureKey = ''
        this.containersLayer = new Graphics()
        this.edgesLayer = new Graphics()
        this.cardsLayer = new Graphics()
        const iconsLayer = new Container()
        const labelsLayer = new Container()
        this.iconsLayer = iconsLayer
        this.overlayLayer = new Graphics()
        this.pool = createCrispLabelPool(labelsLayer, this.styles.sub, 256)
        this.iconPool = new LabelPool<Sprite>(() => {
          const sprite = new Sprite(Texture.EMPTY)
          sprite.roundPixels = true
          iconsLayer.addChild(sprite)
          return sprite
        }, sprite => {
          sprite.visible = false
          sprite.texture = Texture.EMPTY
        }, sprite => {
          sprite.texture = Texture.EMPTY
          sprite.destroy()
        }, 256)
        this.sceneDirty = true
        this.overlayDirty = true
        this.lastSceneCullRect = null
        this.lastSceneTextRes = 0
        this.lastSceneScaleBand = -1
        this.world.addChild(this.containersLayer, this.edgesLayer, this.cardsLayer, iconsLayer, labelsLayer, this.overlayLayer)
        app.stage.addChild(this.gridSprite, this.world)
      },
      onRelease: () => {
        this.pool?.dispose()
        this.pool = undefined
        this.iconPool?.dispose()
        this.iconPool = undefined
        this.iconTextures.reset()
        if (this.gridSprite) this.gridSprite.texture = Texture.EMPTY
        if (this.gridTexture !== Texture.EMPTY) {
          this.gridTexture.destroy(true)
          this.gridTexture = Texture.EMPTY
        }
        this.gridTextureKey = ''
        this.world = undefined
        this.gridSprite = undefined
        this.containersLayer = undefined
        this.edgesLayer = undefined
        this.cardsLayer = undefined
        this.iconsLayer = undefined
        this.overlayLayer = undefined
      },
      onResize: (width, height) => {
        const before = this.lastSize
        this.lastSize = { width, height }
        if (!this.placed && width > 1 && height > 1) {
          this.placed = true
          if (this.cameraRequested) this.moveCamera(this.camera, true, false)
          else this.zoomToFit(false)
          this.refit()
          this.adjustRestored()
          return false
        }
        if (this.refit()) return false
        if (before && !this.restoredFrom && (before.width !== width || before.height !== height) && (this.roomier ? this.keepRoomier(this.roomier, before) : this.keepInView(before))) return false
        this.options.onCameraChanged(this.getCamera(), width, height, false)
      },
      onInitialized: () => {
        this.options.onInitialized?.()
      },
      onSuspend: () => {
        this.clearZoomSettleTimer()
        this.zoomInteractive = false
      },
      onDraw: () => this.draw(),
      onFailed: () => this.options.onFailed()
    })
    this.syncLiveTelemetry()
  }

  private get app() { return this.host.app }
  private get width(): number { return this.host.width }
  private get height(): number { return this.host.height }
  private invalidate(): void { this.host.invalidate() }
  /** Draws once more, changed or not. */
  redraw(): void { this.invalidate() }

  private syncLiveTelemetry(): void {
    const cfRunning = Boolean(
      this.options.nodeExecutionStatuses
      && Object.values(this.options.nodeExecutionStatuses).some(status => status === 'running')
    )
    const dfRunning = Boolean(
      this.options.dataFlow?.pathRowCounts
      && Object.values(this.options.dataFlow.pathRowCounts).some(update => update.active)
    )
    this.host.setLiveTelemetry(cfRunning || dfRunning)
  }

  private clearZoomSettleTimer(): void {
    if (this.zoomSettleTimer !== null) {
      clearTimeout(this.zoomSettleTimer)
      this.zoomSettleTimer = null
    }
  }

  private markZoomInteractive(): void {
    this.zoomInteractive = true
    this.clearZoomSettleTimer()
    this.zoomSettleTimer = setTimeout(() => {
      this.zoomSettleTimer = null
      if (this.disposed) return
      this.zoomInteractive = false
      this.sceneDirty = true
      this.invalidate()
    }, zoomSettleMs)
  }

  // --- Public API ------------------------------------------------------------------------------------------------------

  isReady(): boolean {
    return this.placed && !this.disposed
  }

  /** Whether a drawing comes by itself. A canvas without a WebGL context, such as one over the budget, waits for the user. */
  canDraw(): boolean {
    return this.host.state === 'initializing' || this.host.state === 'live'
  }

  setActive(active: boolean): void {
    this.host.setActive(active)
  }

  setLiveTelemetry(active: boolean): void {
    this.host.setLiveTelemetry(active)
  }

  syncSurface(): void {
    this.host.syncSurface()
  }

  update(
    scene: ControlFlowScene,
    selectedNodes: ReadonlySet<string>,
    selectedConstraints: ReadonlySet<string>,
    interactionMode: 'select' | 'pan',
    nodeExecutionStatuses?: Readonly<Record<string, SsisNodeExecutionStatus>>,
    resolveTaskIcon?: (executable: SsisExecutableDto) => string | undefined,
    diffOverlays?: Readonly<Record<string, SsisDiffOverlayKind>>,
    heatMapMetrics?: Readonly<Record<string, SsisNodeHeatMetric>>,
    portabilityTiers?: Readonly<Record<string, SsisPortabilityTier>>,
    renamingNodeId?: string | null
  ): void {
    this.options.scene = scene
    this.options.selectedNodes = selectedNodes
    this.options.selectedConstraints = selectedConstraints
    this.options.interactionMode = interactionMode
    this.options.nodeExecutionStatuses = nodeExecutionStatuses
    this.options.resolveTaskIcon = resolveTaskIcon
    this.options.diffOverlays = diffOverlays
    this.options.heatMapMetrics = heatMapMetrics
    this.options.portabilityTiers = portabilityTiers
    this.options.renamingNodeId = renamingNodeId ?? null
    this.sceneDirty = true
    this.overlayDirty = true
    this.syncLiveTelemetry()
    this.invalidate()
    this.refit()
    this.adjustRestored()
    this.applyRunReveal()
  }

  /** Brings the first task a starting run reaches into view, once, unless the user pans or zooms first. */
  revealNextRunningTask(): void {
    this.runRevealPending = true
  }

  /** Marks the container that would take what is being dragged over the canvas, as for a node that is moved; null for none. */
  setDropContainer(containerId: string | null): void {
    if (this.dropContainerId === containerId) return
    this.dropContainerId = containerId
    this.overlayDirty = true
    this.invalidate()
  }

  cancelRunReveal(): void {
    this.runRevealPending = false
  }

  /** Says whether the package runs. To be set before a pane the run opens takes room from the canvas. */
  setRunActive(active: boolean): void {
    this.runActive = active
    if (active && this.roomier) this.roomier = { ...this.roomier, run: true }
  }

  updateDataFlow(
    scene: DataFlowScene,
    selectedComponents: ReadonlySet<string>,
    selectedPaths: ReadonlySet<string>,
    activeLineage: SsisColumnTraceDto | null,
    selectedLineageId: string | null,
    interactionMode: 'select' | 'pan',
    pathRowCounts?: Readonly<Record<string, SsisPathRowCountUpdate>>,
    resolveComponentIcon?: (component: SsisDataFlowComponentDto) => string | undefined,
    attachedViewerPathIds?: ReadonlySet<string>,
    diffOverlays?: Readonly<Record<string, SsisDiffOverlayKind>>,
    heatMapMetrics?: Readonly<Record<string, SsisNodeHeatMetric>>,
    portabilityTiers?: Readonly<Record<string, SsisPortabilityTier>>,
    renamingNodeId?: string | null
  ): void {
    if (!this.options.dataFlow) return
    this.options.dataFlow.scene = scene
    this.options.dataFlow.selectedComponents = selectedComponents
    this.options.dataFlow.selectedPaths = selectedPaths
    this.options.dataFlow.activeLineage = activeLineage
    this.options.dataFlow.selectedLineageId = selectedLineageId
    this.options.dataFlow.pathRowCounts = pathRowCounts
    this.options.dataFlow.resolveComponentIcon = resolveComponentIcon
    this.options.dataFlow.attachedViewerPathIds = attachedViewerPathIds
    this.options.dataFlow.diffOverlays = diffOverlays
    this.options.dataFlow.heatMapMetrics = heatMapMetrics
    this.options.dataFlow.portabilityTiers = portabilityTiers
    this.options.interactionMode = interactionMode
    this.options.renamingNodeId = renamingNodeId ?? null
    this.sceneDirty = true
    this.overlayDirty = true
    this.syncLiveTelemetry()
    this.invalidate()
    this.refit()
    this.adjustRestored()
  }

  colors(colors: SsisCanvasColors): void {
    this.options.colors = colors
    this.sceneDirty = true
    this.overlayDirty = true
    this.invalidate()
  }

  /** The camera with all it takes to come back to it later, also in a canvas of another size. */
  getCamera(): CanvasCamera {
    const { width, height, roomier } = this
    return { ...this.camera, ...(roomier ? { roomier: { ...roomier, now: { ...this.restoredFrom ?? { width, height }, bounds: { ...this.contentBounds() } } } } : {}) }
  }

  getViewportSize(): { readonly width: number; readonly height: number } {
    return { width: this.width, height: this.height }
  }

  setCamera(camera: CanvasCamera, notify = true): void {
    this.cameraRequested = true
    this.moveCamera(camera, notify, true)
    this.refit()
    // The diagram the camera belongs to may be loaded only after this.
    if (camera.roomier && isSameRect(camera.roomier.now.bounds, this.contentBounds())) this.adjustRestored()
    this.host.requestRehydrate()
  }

  zoom(factor: number): void {
    this.zoomAbout(this.width / 2, this.height / 2, factor)
    this.host.requestRehydrate()
  }

  resetZoom(): void {
    const nodes = this.options.dataFlow ? this.options.dataFlow.scene.components : this.options.scene.nodes
    this.moveCamera(computeResetCamera(this.camera, { width: this.width, height: this.height }, nodes, this.contentBounds(), this.fitOverlays(), this.tightBounds()), true, true)
    this.host.requestRehydrate()
  }

  /** Ends a connector drag. Nothing tracks the hovered port during one, so the port it started on would stay lit. */
  private endConnectDrag(): void {
    this.connectDrag = undefined
    this.hoveredPort = null
  }

  /** Cancels any active pan, node drag, connector drag, or marquee drag (e.g., on Escape). Returns true if an interaction was cancelled. */
  cancelInteraction(): boolean {
    let hadActiveDrag = false
    if (this.panDrag) { this.panDrag = undefined; hadActiveDrag = true }
    if (this.connectDrag) { this.endConnectDrag(); hadActiveDrag = true }
    if (this.nodeDrag) { this.nodeDrag = undefined; hadActiveDrag = true }
    if (this.marqueeDrag) { this.marqueeDrag = undefined; hadActiveDrag = true }
    if (!hadActiveDrag) return false
    this.options.root.style.cursor = this.options.interactionMode === 'pan' ? 'grab' : ''
    this.overlayDirty = true
    this.invalidate()
    return true
  }

  zoomToFit(userInitiated = true): void {
    // The new fit replaces the earlier view, which may even be of the diagram shown before.
    this.roomier = undefined
    this.restoredFrom = undefined
    const bounds = this.contentBounds(), tight = this.tightBounds(), width = this.width, height = this.height
    if (this.isEmpty()) this.moveCamera({ x: 0, y: 0, scale: 1 }, true, userInitiated)
    else this.moveCamera({ ...computeFitCamera(this.options.fitTight ? withRoom(tight) : bounds, width, height, this.fitOverlays(), tight), fit: { width, height, bounds: { ...bounds } } }, true, userInitiated)
    if (userInitiated) this.host.requestRehydrate()
  }

  private fitOverlays(): CanvasOverlays {
    return this.options.overlays?.() ?? { top: this.options.fitTopInset ?? 0 }
  }

  /** The content without the margin of the scene's bounds, which would cost a low canvas much of its size. */
  private tightBounds(): Rect {
    const { dataFlow, scene } = this.options
    const items = dataFlow
      ? [...dataFlow.scene.components, ...dataFlow.scene.paths.map(path => path.bounds), ...pathPillRoom(dataFlow.scene), ...(dataFlow.scene.annotations ?? [])]
      : [...scene.nodes, ...scene.constraints.map(constraint => constraint.bounds), ...(scene.annotations ?? [])]
    return unionRect(items) ?? this.contentBounds()
  }

  private contentBounds(): Rect {
    return this.options.dataFlow ? this.options.dataFlow.scene.bounds : this.options.scene.bounds
  }

  /** An empty scene still has bounds, which are no content to fit: its first item is to appear at 100%. */
  private isEmpty(): boolean {
    const { dataFlow, scene } = this.options
    const items = dataFlow ? dataFlow.scene.components : scene.nodes, annotations = dataFlow ? dataFlow.scene.annotations : scene.annotations
    return items.length === 0 && !annotations?.length
  }

  /** Keeps a fitted diagram fitted when its canvas changes size (a split, a pane, another window). */
  private refit(): boolean {
    if (!this.placed || this.dragging()) return false
    const { fit } = this.camera
    if (!fit || !needsRefit(fit, this.contentBounds(), this.width, this.height)) return false
    this.fitAgain(fit)
    return true
  }

  /** Fits the diagram, which stays large enough to read. What the user follows and saw in the canvas `before` stays in view where that cuts it off. */
  private fitAgain(before: { readonly width: number; readonly height: number }): void {
    const seen = this.followedItems().filter(item => isOnCanvas(item, this.camera, before))
    this.zoomToFit(false)
    this.reveal(seen)
  }

  private dragging(): boolean {
    return !!(this.panDrag || this.nodeDrag || this.marqueeDrag || this.connectDrag)
  }

  /** The tasks running now without the containers around them, or the containers while none of their tasks has started. */
  private runningTasks(): readonly PlacedControlFlowNode[] {
    if (!this.options.nodeExecutionStatuses) return []
    const running = this.options.scene.nodes.filter(node => this.resolveNodeExecStatus(node) === 'running')
    const tasks = running.filter(node => !node.isContainer || node.collapsed)
    return tasks.length > 0 ? tasks : running
  }

  /** What the user is following: what runs, else the selection, else the paths with a Data Viewer: both ends and the row count. */
  private followedItems(): readonly Rect[] {
    const { dataFlow, scene, selectedNodes } = this.options
    if (!dataFlow) {
      const running = this.runningTasks()
      return running.length > 0 ? running : scene.nodes.filter(node => selectedNodes.has(node.id))
    }
    const { components, componentById, paths } = dataFlow.scene
    const selected = components.filter(component => dataFlow.selectedComponents.has(component.id))
    if (selected.length > 0) return selected
    const pills = pathPillRoom(dataFlow.scene)
    return paths.flatMap((edge, index) => this.hasViewer(edge) ? [...[edge.path.sourceComponentId, edge.path.targetComponentId].flatMap(id => componentById.get(id) ?? []), pills[index]!] : [])
  }

  /**
   * What to keep in view from a canvas that had this camera and size: what the user follows and, while the package runs and
   * after that until the view it took is given back, what the run is about. The same goes for a view whose reason is gone, such as
   * a cleared selection. In a Control Flow that is each task and container
   * that was in view, as any of them may run next. In a Data Flow with nothing followed it is all components and row counts.
   */
  private keptItems(camera: CanvasCamera, size: { readonly width: number; readonly height: number }): readonly Rect[] {
    const followed = this.followedItems(), { dataFlow, scene } = this.options
    if (dataFlow) return followed.length === 0 && (this.runActive || this.roomier) ? [...dataFlow.scene.components, ...pathPillRoom(dataFlow.scene)] : followed
    if (!this.runActive && !(this.roomier && (this.roomier.run || followed.length === 0))) return followed
    // A container only when all of it was: a larger one never fits, and would keep its tasks from being shown.
    return [...followed, ...scene.nodes.filter(node => !followed.includes(node) && cutShare(node, camera, size) <= (node.isContainer && !node.collapsed ? 0.01 : 0.5))]
  }

  /** The camera for the canvas as it is now that keeps in view what `camera` showed of the kept items, or null when it still does. */
  private keptCamera(camera: CanvasCamera, before: { readonly width: number; readonly height: number }): CanvasCamera | null {
    const now = { width: this.width, height: this.height }, overlays = this.overlays(), next = computeKeepInViewCamera(this.keptItems(camera, before), camera, before, now, overlays)
    // Where the canvas cannot hold everything, what the user follows goes before the rest.
    const followed = this.followedItems().filter(item => isOnCanvas(item, camera, before))
    return areClear(followed, next ?? camera, now, overlays) ? next : computeKeepInViewCamera(followed, camera, before, now, overlays)
  }

  private hasViewer(edge: PlacedDataFlowPath): boolean {
    const attached = this.options.dataFlow?.attachedViewerPathIds
    return !!attached && (attached.has(edge.id) || (!!edge.path.refId && attached.has(edge.path.refId)))
  }

  /** Pans, or zooms out where that is not enough, so that a pane opening over part of the canvas does not cover what the user is following. */
  private keepInView(before: { readonly width: number; readonly height: number }): boolean {
    if (this.dragging() || (this.width >= before.width && this.height >= before.height)) return false
    const next = this.keptCamera(this.camera, before)
    if (!next) return false
    this.roomier ??= { camera: this.camera, ...before, run: this.runActive }
    this.moveCamera(next, true, false)
    return true
  }

  /**
   * Gives the view from before back where the canvas has room for it. In a canvas still smaller, the camera is worked out
   * from that view again, not from the current one, so a size it passes through on the way leaves it no smaller.
   */
  private keepRoomier(roomier: NonNullable<SsisCanvasEngine['roomier']>, before: { readonly width: number; readonly height: number }): boolean {
    if (this.dragging()) return false
    const now = { width: this.width, height: this.height }
    if (needsRefit(roomier.camera.fit, this.contentBounds(), now.width, now.height)) {
      this.fitAgain(before)
      return true
    }
    // What came into view only since then is to stay there.
    const added = unionRect(this.followedItems().filter(item => isOnCanvas(item, this.camera, before) && !isOnCanvas(item, roomier.camera, roomier)))
    const camera = (added && computeRevealCamera(added, roomier.camera, roomier, this.overlays())) ?? roomier.camera
    if (now.width >= roomier.width && now.height >= roomier.height) {
      this.roomier = undefined
      this.moveCamera(camera, true, false)
      return true
    }
    if (!this.keptItems(camera, roomier).some(item => isOnCanvas(item, camera, roomier))) return false
    this.roomier = { ...roomier, camera }
    this.moveCamera(this.keptCamera(camera, roomier) ?? camera, true, false)
    return true
  }

  /** Treats the time a restored camera was away as one resize, once its diagram is there. */
  private adjustRestored(): void {
    const before = this.restoredFrom
    if (!before || !this.placed || this.isEmpty() || this.dragging()) return
    this.restoredFrom = undefined
    if (this.roomier && (before.width !== this.width || before.height !== this.height)) this.keepRoomier(this.roomier, before)
  }

  private applyRunReveal(): void {
    if (!this.runRevealPending || !this.placed || this.dragging()) return
    const running = this.runningTasks()
    if (running.length === 0) return
    if (running.some(node => !node.isContainer || node.collapsed)) this.runRevealPending = false
    // One that can be seen stays where it is, for the sake of the others in view.
    if (!areClear(running, this.camera, { width: this.width, height: this.height }, this.overlays())) this.reveal(running)
  }

  private reveal(items: readonly Rect[]): void {
    const size = { width: this.width, height: this.height }, next = computeRevealItemsCamera(items, this.camera, size, this.overlays())
    if (!next) return
    if (this.camera.fit) this.roomier = { camera: this.camera, ...size, run: this.runActive }
    this.moveCamera(next, true, false)
  }

  private overlays(): CanvasOverlays {
    return this.options.overlays?.() ?? { top: this.options.fitTopInset ?? CANVAS_TOP_INSET }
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

  hitTestDataFlowClient(clientX: number, clientY: number): DataFlowHitTarget {
    if (!this.options.dataFlow) return { kind: 'canvas' }
    const world = this.clientToWorld(clientX, clientY)
    return hitTestDataFlowScene(this.options.dataFlow.scene, world.x, world.y, this.pathPills)
  }

  private zoomAbout(screenX: number, screenY: number, factor: number): void {
    const nextScale = Math.max(MIN_FIT_SCALE, Math.min(2.5, this.camera.scale * factor))
    this.moveCamera(zoomAt(this.camera, screenX, screenY, nextScale / this.camera.scale), true, true)
  }

  private takeRoomier({ roomier }: CanvasCamera): void {
    this.roomier = roomier && { camera: roomier.camera, width: roomier.width, height: roomier.height, run: roomier.run }
    this.restoredFrom = roomier && { width: roomier.now.width, height: roomier.now.height }
  }

  /** Moves the camera; one without `fit` is a pan or a zoom, which ends refitting. */
  private moveCamera(camera: CanvasCamera, notify: boolean, userInitiated = true): void {
    if (![camera.x, camera.y, camera.scale].every(Number.isFinite) || camera.scale <= 0) return
    if (userInitiated) {
      this.runRevealPending = false
      this.takeRoomier(camera)
    }
    this.camera = {
      x: camera.x,
      y: camera.y,
      scale: Math.max(MIN_FIT_SCALE, Math.min(2.5, camera.scale)),
      ...(camera.fit ? { fit: camera.fit } : {})
    }
    if (notify) this.options.onCameraChanged(this.getCamera(), this.width, this.height, userInitiated)
    this.invalidate()
  }

  // --- Pointer ---------------------------------------------------------------------------------------------------------

  private onWheel = (event: WheelEvent) => {
    event.preventDefault()
    const gestures = gesturesFor(this.options.platform ?? 'win32')
    const rect = this.options.root.getBoundingClientRect()
    const mult = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1
    if (gestures.matches('global.wheelZoom', event)) {
      this.markZoomInteractive()
      this.zoomAbout(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * mult * 0.0045))
    } else {
      const horizontal = gestures.matches('grid.extendSelection', event)
      const dx = (horizontal && !event.deltaX ? event.deltaY : event.deltaX) * mult
      const dy = (horizontal ? 0 : event.deltaY) * mult
      this.moveCamera({ x: this.camera.x - dx, y: this.camera.y - dy, scale: this.camera.scale }, true, true)
    }
  }

  private onPointerDown = (event: PointerEvent) => {
    if (this.panDrag || this.nodeDrag || this.marqueeDrag || this.connectDrag) return
    const world = this.clientToWorld(event.clientX, event.clientY)
    const press = pressButton(event, this.options.platform ?? 'win32')

    if (this.options.dataFlow) {
      this.onDataFlowPointerDown(event, world, press)
      return
    }

    const hit = hitTestScene(this.options.scene, world.x, world.y)

    // Secondary click (right-click / macOS Ctrl+click): select clicked target (including port/collapseButton, M-15)!
    if (press === 'secondary') {
      if (hit.kind === 'node' || hit.kind === 'port' || hit.kind === 'collapseButton') {
        if (!this.options.selectedNodes.has(hit.nodeId)) {
          this.options.onSelectNodes(new Set([hit.nodeId]))
        }
      } else if (hit.kind === 'constraint') {
        this.options.onSelectConstraint(hit.constraintId)
      } else {
        // The background's menu acts on the canvas, so nothing stays selected behind it.
        this.options.onSelectNodes(new Set())
        this.options.onSelectConstraint(null)
      }
      return
    }

    if (press !== 'primary' && event.button !== 1) return
    event.preventDefault()
    // After a text field Chromium would show the ring of a focus moved by script, also for a press of the mouse.
    this.options.root.focus({ preventScroll: true, focusVisible: false })
    this.options.root.setPointerCapture(event.pointerId)

    // Middle-button always pans (without clearing selection on stationary click, P2-27)
    if (event.button === 1) {
      this.panDrag = { id: event.pointerId, isMiddleButton: true, x: event.clientX, y: event.clientY, moved: false }
      this.options.root.style.cursor = 'grabbing'
      return
    }

    if (hit.kind === 'collapseButton') {
      this.options.onToggleContainerCollapse(hit.nodeId)
      if (this.options.root.hasPointerCapture(event.pointerId)) this.options.root.releasePointerCapture(event.pointerId)
      return
    }

    // Explicit Pan mode pans anywhere on the canvas (including over nodes & constraints)
    if (this.options.interactionMode === 'pan') {
      this.panDrag = { id: event.pointerId, isMiddleButton: false, x: event.clientX, y: event.clientY, moved: false }
      this.options.root.style.cursor = 'grabbing'
      return
    }

    if (hit.kind === 'port' && hit.port === 'out') {
      this.connectDrag = { id: event.pointerId, fromNodeId: hit.nodeId, x: world.x, y: world.y, overNodeId: null }
      this.overlayDirty = true
      this.invalidate()
      return
    }

    if (hit.kind === 'node') {
      const gestures = gesturesFor(this.options.platform ?? 'win32')
      const multiKey = gestures.matches('grid.addToSelection', event) || gestures.matches('grid.extendSelection', event)
      let draggedIds: ReadonlySet<string>
      if (multiKey) {
        const next = new Set(this.options.selectedNodes)
        const wasSelected = next.has(hit.nodeId)
        if (wasSelected) next.delete(hit.nodeId)
        else next.add(hit.nodeId)
        this.options.onSelectNodes(next)
        if (wasSelected) {
          if (this.options.root.hasPointerCapture(event.pointerId)) this.options.root.releasePointerCapture(event.pointerId)
          return
        }
        draggedIds = next
      } else if (!this.options.selectedNodes.has(hit.nodeId)) {
        const next = new Set([hit.nodeId])
        this.options.onSelectNodes(next)
        draggedIds = next
      } else {
        draggedIds = new Set(this.options.selectedNodes)
      }
      this.nodeDrag = { id: event.pointerId, startWorld: world, clickedNodeId: hit.nodeId, draggedIds, multiKey, lastDx: 0, lastDy: 0, moved: false }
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
      this.overlayDirty = true
      this.invalidate()
    } else {
      this.panDrag = { id: event.pointerId, isMiddleButton: false, x: event.clientX, y: event.clientY, moved: false }
      this.options.root.style.cursor = 'grabbing'
    }
  }

  private onDataFlowPointerDown(event: PointerEvent, world: Point, press: ReturnType<typeof pressButton>): void {
    const df = this.options.dataFlow!
    const hit = hitTestDataFlowScene(df.scene, world.x, world.y, this.pathPills)

    if (press === 'secondary') {
      if (hit.kind === 'component' || hit.kind === 'columnPill' || hit.kind === 'port') {
        if (!df.selectedComponents.has(hit.componentId)) {
          df.onSelectComponents(new Set([hit.componentId]))
        }
      } else if (hit.kind === 'path') {
        df.onSelectPath(hit.pathId)
      } else {
        df.onSelectComponents(new Set())
        df.onSelectPath(null)
      }
      return
    }

    if (press !== 'primary' && event.button !== 1) return
    event.preventDefault()
    // After a text field Chromium would show the ring of a focus moved by script, also for a press of the mouse.
    this.options.root.focus({ preventScroll: true, focusVisible: false })
    this.options.root.setPointerCapture(event.pointerId)

    if (event.button === 1 || this.options.interactionMode === 'pan') {
      this.panDrag = { id: event.pointerId, isMiddleButton: event.button === 1, x: event.clientX, y: event.clientY, moved: false }
      this.options.root.style.cursor = 'grabbing'
      return
    }

    if (hit.kind === 'columnPill') {
      df.onClickColumnPill(hit.componentId, hit.lineageId)
      if (this.options.root.hasPointerCapture(event.pointerId)) this.options.root.releasePointerCapture(event.pointerId)
      return
    }

    if (hit.kind === 'port' && (hit.port === 'dataOut' || hit.port === 'errorOut')) {
      this.connectDrag = {
        id: event.pointerId,
        fromNodeId: hit.componentId,
        isErrorOutput: hit.port === 'errorOut',
        x: world.x,
        y: world.y,
        overNodeId: null
      }
      this.overlayDirty = true
      this.invalidate()
      return
    }

    if (hit.kind === 'component') {
      const gestures = gesturesFor(this.options.platform ?? 'win32')
      const multiKey = gestures.matches('grid.addToSelection', event) || gestures.matches('grid.extendSelection', event)
      let draggedIds: ReadonlySet<string>
      if (multiKey) {
        const next = new Set(df.selectedComponents)
        const wasSelected = next.has(hit.componentId)
        if (wasSelected) next.delete(hit.componentId)
        else next.add(hit.componentId)
        df.onSelectComponents(next)
        if (wasSelected) {
          if (this.options.root.hasPointerCapture(event.pointerId)) this.options.root.releasePointerCapture(event.pointerId)
          return
        }
        draggedIds = next
      } else if (!df.selectedComponents.has(hit.componentId)) {
        const next = new Set([hit.componentId])
        df.onSelectComponents(next)
        draggedIds = next
      } else {
        draggedIds = new Set(df.selectedComponents)
      }
      this.nodeDrag = { id: event.pointerId, startWorld: world, clickedNodeId: hit.componentId, draggedIds, multiKey, lastDx: 0, lastDy: 0, moved: false }
      return
    }

    if (hit.kind === 'path') {
      df.onSelectPath(hit.pathId)
      if (this.options.root.hasPointerCapture(event.pointerId)) this.options.root.releasePointerCapture(event.pointerId)
      return
    }

    const gestures = gesturesFor(this.options.platform ?? 'win32')
    const additive = gestures.matches('grid.addToSelection', event) || gestures.matches('grid.extendSelection', event)
    this.marqueeDrag = { id: event.pointerId, startWorld: world, curWorld: world, additive }
    this.overlayDirty = true
    this.invalidate()
  }

  private onPointerMove = (event: PointerEvent) => {
    if (this.panDrag?.id === event.pointerId) {
      const dx = event.clientX - this.panDrag.x
      const dy = event.clientY - this.panDrag.y
      if (Math.abs(dx) + Math.abs(dy) > 2) this.panDrag.moved = true
      if (this.panDrag.moved) {
        this.moveCamera({ x: this.camera.x + dx, y: this.camera.y + dy, scale: this.camera.scale }, true)
        this.panDrag.x = event.clientX
        this.panDrag.y = event.clientY
      }
      return
    }

    if (this.connectDrag?.id === event.pointerId) {
      const world = this.clientToWorld(event.clientX, event.clientY)
      let over: string | null = null
      if (this.options.dataFlow) {
        const hit = hitTestDataFlowScene(this.options.dataFlow.scene, world.x, world.y, this.pathPills)
        if ((hit.kind === 'component' || hit.kind === 'port' || hit.kind === 'columnPill') && hit.componentId !== this.connectDrag.fromNodeId) {
          const targetComp = this.options.dataFlow.scene.componentById.get(hit.componentId)
          if (targetComp && targetComp.inputPort) over = targetComp.id
        }
      } else {
        const hit = hitTestScene(this.options.scene, world.x, world.y)
        if ((hit.kind === 'node' || hit.kind === 'port') && hit.nodeId !== this.connectDrag.fromNodeId) {
          const fromNode = this.options.scene.nodeById.get(this.connectDrag.fromNodeId)
          const targetNode = this.options.scene.nodeById.get(hit.nodeId)
          if (fromNode && targetNode && fromNode.scopeKey === targetNode.scopeKey) {
            over = targetNode.id
          }
        }
      }
      this.connectDrag = { ...this.connectDrag, x: world.x, y: world.y, overNodeId: over }
      this.overlayDirty = true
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
        // P1-13 & P1-34: Preview drag translation & SSDT reparent drop target directly on overlayLayer (0 React round-trips!)
        if (!this.options.dataFlow) {
          this.nodeDrag.reparentTarget = resolveDropTargetContainer(
            this.options.scene,
            this.nodeDrag.draggedIds,
            dx,
            dy,
            this.nodeDrag.clickedNodeId
          )
        }
        this.overlayDirty = true
        this.invalidate()
      }
      return
    }

    if (this.marqueeDrag?.id === event.pointerId) {
      const world = this.clientToWorld(event.clientX, event.clientY)
      this.marqueeDrag = { ...this.marqueeDrag, curWorld: world }
      this.overlayDirty = true
      this.invalidate()
      return
    }

    // Hover feedback
    if (!event.buttons && event.pointerType !== 'touch') {
      const world = this.clientToWorld(event.clientX, event.clientY)
      if (this.options.dataFlow) {
        const hit = hitTestDataFlowScene(this.options.dataFlow.scene, world.x, world.y, this.pathPills)
        const nextNode = hit.kind === 'component' ? hit.componentId : (hit.kind === 'columnPill' ? hit.componentId : null)
        const nextConstraint = hit.kind === 'path' ? hit.pathId : null
        const nextPort = hit.kind === 'port' ? { nodeId: hit.componentId, port: hit.port } : null
        const nextPill = hit.kind === 'columnPill' ? { componentId: hit.componentId, lineageId: hit.lineageId } : null

        if (this.options.interactionMode === 'pan') {
          this.options.root.style.cursor = 'grab'
        } else if (hit.kind === 'port') {
          this.options.root.style.cursor = 'crosshair'
        } else if (hit.kind === 'columnPill' || hit.kind === 'component' || hit.kind === 'path') {
          this.options.root.style.cursor = 'pointer'
        } else {
          this.options.root.style.cursor = ''
        }

        if (
          nextNode !== this.hoveredNodeId
          || nextConstraint !== this.hoveredConstraintId
          || nextPort?.nodeId !== this.hoveredPort?.nodeId
          || nextPort?.port !== this.hoveredPort?.port
          || nextPill?.componentId !== this.hoveredPill?.componentId
          || nextPill?.lineageId !== this.hoveredPill?.lineageId
        ) {
          this.hoveredNodeId = nextNode
          this.hoveredConstraintId = nextConstraint
          this.hoveredPort = nextPort
          this.hoveredPill = nextPill
          this.overlayDirty = true
          this.invalidate()
        }
        return
      }
      const hit = hitTestScene(this.options.scene, world.x, world.y)
      const nextNode = hit.kind === 'node' ? hit.nodeId : null
      const nextConstraint = hit.kind === 'constraint' ? hit.constraintId : null
      const nextPort = hit.kind === 'port' ? { nodeId: hit.nodeId, port: hit.port } : null

      if (this.options.interactionMode === 'pan') {
        this.options.root.style.cursor = hit.kind === 'collapseButton' ? 'pointer' : 'grab'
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
        this.overlayDirty = true
        this.invalidate()
      }
    }
  }

  private onPointerUp = (event: PointerEvent) => {
    if (this.options.root.hasPointerCapture(event.pointerId)) {
      this.options.root.releasePointerCapture(event.pointerId)
    }

    if (this.panDrag?.id === event.pointerId) {
      const { moved, isMiddleButton } = this.panDrag
      this.panDrag = undefined
      this.options.root.style.cursor = this.options.interactionMode === 'pan' ? 'grab' : ''
      // P2-27: Preserve selection when middle-clicking without panning.
      if (!moved && !isMiddleButton) {
        if (this.options.dataFlow) {
          this.options.dataFlow.onSelectComponents(new Set())
          this.options.dataFlow.onSelectPath(null)
        } else {
          this.options.onSelectNodes(new Set())
          this.options.onSelectConstraint(null)
        }
      }
      return
    }

    if (this.connectDrag?.id === event.pointerId) {
      const { fromNodeId, isErrorOutput, overNodeId } = this.connectDrag
      this.endConnectDrag()
      this.overlayDirty = true
      this.invalidate()
      if (overNodeId) {
        if (this.options.dataFlow) {
          this.options.dataFlow.onConnectPath(fromNodeId, !!isErrorOutput, overNodeId)
        } else {
          this.options.onConnect(fromNodeId, overNodeId)
        }
      }
      return
    }

    if (this.nodeDrag?.id === event.pointerId) {
      const { moved, lastDx, lastDy, clickedNodeId, draggedIds, multiKey, reparentTarget } = this.nodeDrag
      this.nodeDrag = undefined
      this.overlayDirty = true
      if (moved && (lastDx !== 0 || lastDy !== 0)) {
        this.options.onCommitDrag(lastDx, lastDy, reparentTarget, draggedIds)
      } else if (!moved && !multiKey) {
        // P2-27: Stationary click on one member of a multi-selection narrows selection to that single node.
        if (this.options.dataFlow) {
          if (this.options.dataFlow.selectedComponents.size > 1 && this.options.dataFlow.selectedComponents.has(clickedNodeId)) {
            this.options.dataFlow.onSelectComponents(new Set([clickedNodeId]))
          }
        } else if (this.options.selectedNodes.size > 1 && this.options.selectedNodes.has(clickedNodeId)) {
          this.options.onSelectNodes(new Set([clickedNodeId]))
        }
      }
      this.invalidate()
      return
    }

    if (this.marqueeDrag?.id === event.pointerId) {
      const { startWorld, curWorld, additive } = this.marqueeDrag
      this.marqueeDrag = undefined
      this.overlayDirty = true
      const dx = curWorld.x - startWorld.x
      const dy = curWorld.y - startWorld.y
      if (this.options.dataFlow) {
        const df = this.options.dataFlow
        if (Math.hypot(dx, dy) * this.camera.scale >= 4) {
          const hitIds = componentsInMarquee(df.scene, { x: startWorld.x, y: startWorld.y, width: dx, height: dy })
          const next = additive ? new Set([...df.selectedComponents, ...hitIds]) : new Set(hitIds)
          df.onSelectComponents(next)
        } else if (!additive) {
          df.onSelectComponents(new Set())
          df.onSelectPath(null)
        }
      } else if (Math.hypot(dx, dy) * this.camera.scale >= 4) {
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
    let hadActiveDrag = false
    if (this.panDrag?.id === event.pointerId) { this.panDrag = undefined; hadActiveDrag = true }
    if (this.connectDrag?.id === event.pointerId) { this.endConnectDrag(); hadActiveDrag = true }
    if (this.nodeDrag?.id === event.pointerId) { this.nodeDrag = undefined; hadActiveDrag = true }
    if (this.marqueeDrag?.id === event.pointerId) { this.marqueeDrag = undefined; hadActiveDrag = true }
    if (!hadActiveDrag) return
    // P2-27: Always restore cursor on pointercancel / lostpointercapture so 'grabbing' never sticks.
    this.options.root.style.cursor = this.options.interactionMode === 'pan' ? 'grab' : ''
    this.overlayDirty = true
    this.invalidate()
  }

  private onPointerLeave = () => {
    if (this.hoveredNodeId || this.hoveredConstraintId || this.hoveredPort || this.hoveredPill) {
      this.hoveredNodeId = null
      this.hoveredConstraintId = null
      this.hoveredPort = null
      this.hoveredPill = null
      this.overlayDirty = true
      this.invalidate()
    }
  }

  private onDoubleClick = (event: MouseEvent) => {
    const world = this.clientToWorld(event.clientX, event.clientY)
    if (this.options.dataFlow) {
      const hit = hitTestDataFlowScene(this.options.dataFlow.scene, world.x, world.y, this.pathPills)
      if (hit.kind === 'component') this.options.dataFlow.onDoubleClickComponent(hit.componentId)
      return
    }
    const hit = hitTestScene(this.options.scene, world.x, world.y)
    if (hit.kind === 'node') this.options.onDoubleClickNode(hit.nodeId)
    else if (hit.kind === 'constraint') this.options.onDoubleClickConstraint(hit.constraintId)
  }

  // --- Rendering -------------------------------------------------------------------------------------------------------

  /** The colors and opacity for something a theme shows through (disabled, skipped, beside the traced column). A contrast
   *  theme has a gray for that, which stays readable. */
  private fade(alpha: number): { readonly c: SsisCanvasColors; readonly alpha: number } {
    const c = this.options.colors
    return alpha < 1 && c.faded ? { c: c.faded, alpha: 1 } : { c, alpha }
  }

  /** The ring's opacity: a selected card has a tint too, which a contrast theme lacks, so there its ring is solid. */
  private ringAlpha(selected: boolean, alpha: number): number {
    return selected && this.options.colors.faded ? 1 : alpha
  }

  /** A running card's color: the accent, which in a contrast theme is the selection's alone. */
  private runningColor(c: SsisCanvasColors): string {
    return this.options.colors.faded ? c.text : c.accent
  }

  private accentColorFor(accent: ReturnType<typeof toolboxItemForKind>['accent'], c: SsisCanvasColors): string {
    // In a contrast theme the accent is the selection's color alone.
    if (this.options.colors.faded) return c.text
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
    // M-07: Bounded width cache avoids repeated CanvasTextMetrics.measureText calls across redraws.
    const key = `${style.fontSize}:${style.fontWeight}:${text}`
    const cached = this.measured.get(key)
    if (cached !== undefined) return cached
    const width = CanvasTextMetrics.measureText(text, style).width
    if (this.measured.size >= 4096) this.measured.delete(this.measured.keys().next().value!)
    this.measured.set(key, width)
    return width
  }

  /** Where a label starts so that its capitals are centred on `middle`: a line box has more room above them than below. */
  private labelTop(middle: number, style: TextStyle): number {
    const key = `${style.fontSize}:${style.fontWeight}`
    let ascent = this.ascents.get(key)
    if (ascent === undefined) {
      ascent = CanvasTextMetrics.measureText('H', style).fontProperties.ascent
      this.ascents.set(key, ascent)
    }
    return middle + style.fontSize * CAP_HEIGHT / 2 - ascent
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

  private ensureDotGridTexture(color: string, isDark: boolean, stepMultiplier: number): Texture {
    const key = `${color}:${isDark ? '1' : '0'}:${stepMultiplier}`
    if (this.gridTextureKey === key && this.gridTexture !== Texture.EMPTY) {
      return this.gridTexture
    }
    if (this.gridTexture !== Texture.EMPTY) {
      this.gridTexture.destroy(true)
      this.gridTexture = Texture.EMPTY
    }
    this.gridTextureKey = key
    const doc = this.options.root.ownerDocument
    const tileCanvas = doc.createElement('canvas')
    tileCanvas.width = gridTileSize
    tileCanvas.height = gridTileSize
    const ctx = tileCanvas.getContext?.('2d')
    if (ctx) {
      ctx.clearRect(0, 0, gridTileSize, gridTileSize)
      ctx.fillStyle = color
      ctx.globalAlpha = isDark ? 0.55 : 0.65
      ctx.beginPath()
      // M-03: Divide baked dot radius by stepMultiplier so doubling grid pitch at zoom thresholds
      // (0.889, 0.444, ...) keeps screen dot radius continuous with zero 4x area flash.
      const bakedRadius = (gridDotRadius / stepMultiplier) * (gridTileSize / gridPitch)
      ctx.arc(gridTileSize / 2, gridTileSize / 2, bakedRadius, 0, Math.PI * 2)
      ctx.fill()
    }
    const source = new ImageSource({ resource: tileCanvas, addressMode: 'repeat' })
    this.gridTexture = new Texture({ source })
    return this.gridTexture
  }

  // P1-33 & M-03: O(1) GPU TilingSprite dot grid with continuous radius across zoom thresholds & physical-pixel snap.
  private drawDotGrid(): void {
    const app = this.app
    if (!app || !this.gridSprite) return
    const c = this.options.colors
    let step = gridPitch * this.camera.scale
    if (!Number.isFinite(step) || step <= 0) return
    let mult = 1
    while (step < 16 && mult < 16) {
      step *= 2
      mult *= 2
    }
    const tex = this.ensureDotGridTexture(c.dots, c.isDark, mult)
    if (this.gridSprite.texture !== tex) this.gridSprite.texture = tex
    this.gridSprite.width = this.width
    this.gridSprite.height = this.height
    const scale = step / gridTileSize
    this.gridSprite.tileScale.set(scale, scale)
    const ox = ((this.camera.x % step) + step) % step - step / 2
    const oy = ((this.camera.y % step) + step) % step - step / 2
    // Match snapWorldPosition's physical-pixel grid so dot grid never shimmers relative to cards at 125%/150% HiDPI.
    const res = Math.max(1, app.renderer.resolution || 1)
    this.gridSprite.tilePosition.set(Math.round(ox * res) / res, Math.round(oy * res) / res)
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
    const app = this.app
    if (!this.host.ready || !app || !this.world || !this.containersLayer || !this.edgesLayer || !this.cardsLayer || !this.overlayLayer || !this.pool || !this.iconPool) return
    const pool = this.pool
    const iconPool = this.iconPool
    const c = this.options.colors
    const { scene, selectedNodes, selectedConstraints } = this.options
    // P1-33: Quantize label texture resolution during active wheel zoom, settling to exact resolution once zoom stops.
    const textResolution = this.zoomInteractive
      ? quantizeTextResolution(app.renderer.resolution, this.camera.scale)
      : computeTextResolution(app.renderer.resolution, this.camera.scale)
    const scaleBand = scaleBandOf(this.camera.scale)
    const viewRect = viewport(this.camera, this.width, this.height)

    this.drawDotGrid()
    snapWorldPosition(this.world, this.camera, app.renderer.resolution)

    const needsSceneRebuild = this.sceneDirty
      || textResolution !== this.lastSceneTextRes
      || scaleBand !== this.lastSceneScaleBand
      || !this.lastSceneCullRect
      || !rectContains(this.lastSceneCullRect, viewRect)

    if (needsSceneRebuild) {
      const margin = 240 / Math.max(0.25, this.camera.scale)
      const cullRect: Rect = {
        x: viewRect.x - margin,
        y: viewRect.y - margin,
        width: viewRect.width + margin * 2,
        height: viewRect.height + margin * 2
      }
      this.containersLayer.clear()
      this.edgesLayer.clear()
      this.cardsLayer.clear()
      pool.begin()
      iconPool.begin()

      const putLabel = (key: string, text: string, x: number, y: number, style: TextStyle, anchorX = 0, alpha = 1) => {
        placeCrispLabel(pool.get(key), text, x, y, style, textResolution, anchorX, (t, s) => this.measure(t, s), alpha)
      }

      const putIconSprite = (key: string, texture: Texture, x: number, y: number, size: number, alpha = 1) => {
        const sprite = iconPool.get(key)
        if (sprite.texture !== texture) sprite.texture = texture
        sprite.roundPixels = true
        sprite.position.set(Math.round(x), Math.round(y))
        sprite.width = Math.round(size)
        sprite.height = Math.round(size)
        sprite.alpha = alpha
        sprite.visible = true
      }

      if (this.options.dataFlow) {
        this.drawDataFlowStatic(cullRect, putLabel, putIconSprite)
      } else {
        // 0. Read-only SSDT <AnnotationLayout> notes (behind containers/edges/tasks, L-01)
        if (scene.annotations && scene.annotations.length > 0) {
          for (const ann of scene.annotations) {
            if (!intersects(ann, cullRect)) continue
            this.drawAnnotationNote(ann, 'cf', putLabel)
          }
        }

        // 1. Containers (back-to-front by depth, viewport-culled)
        for (const node of scene.nodes) {
          if (!node.isContainer) continue
          if (!intersects(node, cullRect)) continue
          this.drawContainerCard(node, selectedNodes.has(node.id), putLabel)
        }

        // 2. Precedence Constraints (viewport-culled)
        for (const edge of scene.constraints) {
          if (!intersects(edge.bounds, cullRect)) continue
          this.drawConstraint(edge, selectedConstraints.has(edge.id))
        }
        // Over every line, so that none crosses a badge's words.
        for (const edge of scene.constraints) {
          if (!edge.badgeText || !intersects(edge.bounds, cullRect)) continue
          this.drawConstraintBadge(edge, selectedConstraints.has(edge.id), putLabel)
        }

        // 3. Task Cards (viewport-culled)
        for (const node of scene.nodes) {
          if (node.isContainer) continue
          if (!intersects(node, cullRect)) continue
          this.drawTaskCard(node, selectedNodes.has(node.id), putLabel, putIconSprite)
        }
      }

      pool.end()
      iconPool.end()
      this.lastSceneCullRect = cullRect
      this.lastSceneTextRes = textResolution
      this.lastSceneScaleBand = scaleBand
      this.sceneDirty = false
    }

    if (this.overlayDirty || needsSceneRebuild) {
      this.drawOverlay(c)
      this.overlayDirty = false
    }

    // M-07: Never call global TexturePool.clear(true) during normal draws (evicts textures of sibling PixiJS canvases).
    app.render()
    prunePixiTextCache(app)
    if (this.placed) this.options.onDrawn?.()
  }

  private drawDropContainer(g: Graphics, container: Rect, c: SsisCanvasColors): void {
    g.roundRect(container.x - 3, container.y - 3, container.width + 6, container.height + 6, radii.lg.px + 3)
      .fill({ color: c.success, alpha: c.isDark ? 0.14 : 0.1 })
      .stroke({ color: c.success, width: 2.5, alpha: 0.95 })
  }

  private drawOverlay(c: SsisCanvasColors): void {
    const g = this.overlayLayer
    if (!g) return
    g.clear()
    const r = radii.lg.px

    if (this.options.dataFlow) {
      const df = this.options.dataFlow

      // Hover highlight on Data Flow component, column pill, path, or ports
      if (this.hoveredNodeId && !this.nodeDrag?.moved) {
        const comp = df.scene.componentById.get(this.hoveredNodeId)
        if (comp) {
          g.roundRect(comp.x, comp.y, comp.width, comp.height, r)
            .stroke({ color: c.accent, width: 1.75, alpha: 0.9 })
          if (comp.inputPort) {
            const inHover = this.hoveredPort?.nodeId === comp.id && this.hoveredPort.port === 'in'
            g.circle(comp.inputPort.x, comp.inputPort.y, inHover ? DF_PORT_RADIUS + 1.5 : DF_PORT_RADIUS - 0.5)
              .fill(c.card)
              .stroke({ color: inHover ? c.accent : c.borderStrong, width: inHover ? 2 : 1.3 })
          }
          if (comp.dataOutputPort) {
            const outHover = this.hoveredPort?.nodeId === comp.id && this.hoveredPort.port === 'dataOut'
            g.circle(comp.dataOutputPort.x, comp.dataOutputPort.y, outHover ? DF_PORT_RADIUS + 1.5 : DF_PORT_RADIUS - 0.5)
              .fill(outHover ? c.teal : c.card)
              .stroke({ color: c.teal, width: outHover ? 2 : 1.5 })
          }
          if (comp.errorOutputPort) {
            const errHover = this.hoveredPort?.nodeId === comp.id && this.hoveredPort.port === 'errorOut'
            g.circle(comp.errorOutputPort.x, comp.errorOutputPort.y, errHover ? DF_PORT_RADIUS + 1.5 : DF_PORT_RADIUS - 0.8)
              .fill(errHover ? c.error : c.card)
              .stroke({ color: c.error, width: errHover ? 2 : 1.4 })
          }
        }
      }
      if (this.hoveredPort && !this.nodeDrag?.moved) {
        const comp = df.scene.componentById.get(this.hoveredPort.nodeId)
        if (comp) {
          const pt = this.hoveredPort.port === 'in'
            ? comp.inputPort
            : this.hoveredPort.port === 'errorOut'
              ? comp.errorOutputPort
              : comp.dataOutputPort
          if (pt) {
            const tone = this.hoveredPort.port === 'errorOut' ? c.error : this.hoveredPort.port === 'dataOut' ? c.teal : c.accent
            g.circle(pt.x, pt.y, DF_PORT_RADIUS + 1.5).fill(tone).stroke({ color: c.card, width: 1.5 })
          }
        }
      }
      if (this.hoveredPill && !this.nodeDrag?.moved) {
        const comp = df.scene.componentById.get(this.hoveredPill.componentId)
        const pill = comp?.pills.find(p => (p.isOverflowBadge ? '__overflow__' : p.lineageId) === this.hoveredPill?.lineageId)
        if (pill) {
          g.roundRect(pill.rect.x, pill.rect.y, pill.rect.width, pill.rect.height, 4)
            .stroke({ color: c.accent, width: 1.4, alpha: 0.95 })
        }
      }
      if (this.hoveredConstraintId && !this.nodeDrag?.moved) {
        const edge = df.scene.pathById.get(this.hoveredConstraintId)
        if (edge) {
          const color = edge.path.isErrorOutput ? c.error : c.accent
          if (edge.routedViaSamples && edge.samples.length >= 2) {
            g.moveTo(edge.samples[0]!.x, edge.samples[0]!.y)
            for (let i = 1; i < edge.samples.length; i++) g.lineTo(edge.samples[i]!.x, edge.samples[i]!.y)
            g.stroke({ color, width: 2.8, alpha: 0.75, cap: 'round', join: 'round' })
          } else {
            g.moveTo(edge.p0.x, edge.p0.y)
              .bezierCurveTo(edge.cp1.x, edge.cp1.y, edge.cp2.x, edge.cp2.y, edge.p3.x, edge.p3.y)
              .stroke({ color, width: 2.8, alpha: 0.75, cap: 'round' })
          }
        }
      }

      // P1-34: Engine-side drag translation preview for Data Flow components (zero React round-trips!)
      if (this.nodeDrag?.moved) {
        const { lastDx, lastDy, draggedIds } = this.nodeDrag
        for (const id of draggedIds) {
          const comp = df.scene.componentById.get(id)
          if (!comp) continue
          g.roundRect(comp.x + lastDx, comp.y + lastDy, comp.width, comp.height, r)
            .fill({ color: c.accent, alpha: 0.14 })
            .stroke({ color: c.accent, width: 2, alpha: 0.92 })
        }
      }

      // Live connecting wire (Data Output blue/teal vs Error Output red dashed) + target input ports on overlayLayer (M-23)
      if (this.connectDrag) {
        const from = df.scene.componentById.get(this.connectDrag.fromNodeId)
        if (from) {
          for (const targetComp of df.scene.components) {
            if (targetComp.id === from.id || !targetComp.inputPort) continue
            const isOver = this.connectDrag.overNodeId === targetComp.id
            g.circle(targetComp.inputPort.x, targetComp.inputPort.y, isOver ? DF_PORT_RADIUS + 2 : DF_PORT_RADIUS)
              .fill(isOver ? c.success : c.card)
              .stroke({ color: isOver ? c.success : c.accent, width: isOver ? 2 : 1.5, alpha: 0.95 })
          }
          const isErr = !!this.connectDrag.isErrorOutput
          const p0 = isErr
            ? (from.errorOutputPort ?? { x: from.x + from.width / 2, y: from.y + from.height })
            : (from.dataOutputPort ?? { x: from.x + from.width, y: from.y + DF_CARD_HEADER_HEIGHT / 2 })
          const p3 = { x: this.connectDrag.x, y: this.connectDrag.y }
          const wireColor = this.connectDrag.overNodeId ? c.success : (isErr ? c.error : c.teal)
          if (isErr) {
            this.drawDashedPolyline(g, [p0, p3], wireColor, 2.2, 0.92)
          } else {
            const dx = Math.max(36, Math.abs(p3.x - p0.x) * 0.45)
            g.moveTo(p0.x, p0.y)
              .bezierCurveTo(p0.x + dx, p0.y, p3.x - dx, p3.y, p3.x, p3.y)
              .stroke({ color: wireColor, width: 2.2, alpha: 0.92 })
          }
          g.circle(p3.x, p3.y, 4.5).fill(wireColor)
          if (this.connectDrag.overNodeId) {
            const target = df.scene.componentById.get(this.connectDrag.overNodeId)
            if (target) {
              g.roundRect(target.x - 3, target.y - 3, target.width + 6, target.height + 6, r + 3)
                .stroke({ color: c.success, width: 2, alpha: 0.85 })
            }
          }
        }
      }
    } else {
      const scene = this.options.scene

      // Hover highlight on Control Flow node, constraint, or port
      if (this.hoveredNodeId && !this.nodeDrag?.moved) {
        const node = scene.nodeById.get(this.hoveredNodeId)
        if (node) {
          g.roundRect(node.x, node.y, node.width, node.height, r)
            .stroke({ color: c.accent, width: 1.75, alpha: 0.9 })
          this.drawPorts(g, node, true)
        }
      }
      if (this.hoveredPort && !this.nodeDrag?.moved) {
        const node = scene.nodeById.get(this.hoveredPort.nodeId)
        if (node) this.drawPorts(g, node, true)
      }
      if (this.hoveredConstraintId && !this.nodeDrag?.moved) {
        const edge = scene.constraintById.get(this.hoveredConstraintId)
        if (edge) {
          const pc = edge.constraint
          const color = pc.value === 'Failure' ? c.error : pc.value === 'Completion' ? c.blue : c.success
          g.moveTo(edge.p0.x, edge.p0.y)
            .bezierCurveTo(edge.cp1.x, edge.cp1.y, edge.cp2.x, edge.cp2.y, edge.p3.x, edge.p3.y)
            .stroke({ color, width: 2.8, alpha: 0.78, cap: 'round' })
        }
      }

      const dropContainer = this.dropContainerId ? scene.nodeById.get(this.dropContainerId) : undefined
      if (dropContainer) this.drawDropContainer(g, dropContainer, c)

      // P1-34 + P1-13: Engine-side drag translation preview + SSDT drop-target container highlight (zero React round-trips!)
      if (this.nodeDrag?.moved) {
        const { lastDx, lastDy, draggedIds, reparentTarget } = this.nodeDrag
        if (reparentTarget?.targetContainer) {
          this.drawDropContainer(g, reparentTarget.targetContainer, c)
        } else if (reparentTarget?.leavingContainer) {
          const lc = reparentTarget.leavingContainer
          this.drawDashedRoundRect(g, lc.x - 2, lc.y - 2, lc.width + 4, lc.height + 4, c.warning, 2, 0.85)
        }

        const effectiveIds = new Set<string>(draggedIds)
        for (const id of draggedIds) {
          const placed = scene.nodeById.get(id)
          if (placed) collectDescendantIds(placed.executable, effectiveIds)
        }
        const previewColor = reparentTarget?.targetContainer
          ? c.success
          : reparentTarget?.leavingContainer
            ? c.warning
            : c.accent
        for (const id of effectiveIds) {
          const node = scene.nodeById.get(id)
          if (!node) continue
          g.roundRect(node.x + lastDx, node.y + lastDy, node.width, node.height, r)
            .fill({ color: previewColor, alpha: 0.14 })
            .stroke({ color: previewColor, width: 2, alpha: 0.92 })
        }
      }

      // Live Port Connecting Wire + valid same-scope target input ports on overlayLayer (M-23)
      if (this.connectDrag) {
        const from = scene.nodeById.get(this.connectDrag.fromNodeId)
        if (from) {
          for (const targetNode of scene.nodes) {
            if (targetNode.id === from.id || targetNode.scopeKey !== from.scopeKey) continue
            const isOver = this.connectDrag.overNodeId === targetNode.id
            g.circle(targetNode.inputPort.x, targetNode.inputPort.y, isOver ? PORT_RADIUS + 2 : PORT_RADIUS)
              .fill(isOver ? c.success : c.card)
              .stroke({ color: isOver ? c.success : c.accent, width: isOver ? 2 : 1.5, alpha: 0.95 })
          }
          const p0 = from.outputPort
          const p3 = { x: this.connectDrag.x, y: this.connectDrag.y }
          const bend = Math.max(32, Math.abs(p3.y - p0.y) * 0.45)
          g.moveTo(p0.x, p0.y)
            .bezierCurveTo(p0.x, p0.y + bend, p3.x, p3.y - bend, p3.x, p3.y)
            .stroke({ color: this.connectDrag.overNodeId ? c.success : c.accent, width: 2.2, alpha: 0.9 })
          g.circle(p3.x, p3.y, 4.5).fill(this.connectDrag.overNodeId ? c.success : c.accent)
          if (this.connectDrag.overNodeId) {
            const target = scene.nodeById.get(this.connectDrag.overNodeId)
            if (target) {
              g.roundRect(target.x - 3, target.y - 3, target.width + 6, target.height + 6, r + 3)
                .stroke({ color: c.success, width: 2, alpha: 0.85 })
            }
          }
        }
      }
    }

    // Marquee Selection Box
    if (this.marqueeDrag) {
      const x = Math.min(this.marqueeDrag.startWorld.x, this.marqueeDrag.curWorld.x)
      const y = Math.min(this.marqueeDrag.startWorld.y, this.marqueeDrag.curWorld.y)
      const w = Math.abs(this.marqueeDrag.curWorld.x - this.marqueeDrag.startWorld.x)
      const h = Math.abs(this.marqueeDrag.curWorld.y - this.marqueeDrag.startWorld.y)
      if (w > 2 || h > 2) {
        g.rect(x, y, w, h)
          .fill({ color: c.accent, alpha: 0.12 })
          .stroke({ color: c.accent, width: 1.25 / this.camera.scale, alpha: 0.85 })
      }
    }
  }

  private drawAnnotationNote(
    ann: PlacedCanvasAnnotation,
    prefix: 'cf' | 'df',
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): void {
    const c = this.options.colors
    const g = this.containersLayer
    if (!g) return
    const r = radii.sm.px
    // Calm Pro read-only SSDT annotation sticky card (L-01)
    g.roundRect(ann.x, ann.y, ann.width, ann.height, r)
      .fill({ color: c.card, alpha: c.isDark ? 0.82 : 0.94 })
    g.roundRect(ann.x, ann.y, ann.width, ann.height, r)
      .fill({ color: c.warning, alpha: c.isDark ? 0.1 : 0.12 })
      .stroke({ color: c.warning, width: 1, alpha: c.isDark ? 0.45 : 0.55 })
    g.roundRect(ann.x + 1, ann.y + 1, 3, Math.max(6, ann.height - 2), 1.5)
      .fill({ color: c.warning, alpha: 0.78 })

    if (this.camera.scale < 0.25) return
    const textStyle = this.styled(this.styles.sub, c.text)
    const padX = 12
    const padY = 8
    const lineH = 15
    const maxW = Math.max(40, ann.width - padX * 2)
    const maxLines = Math.max(1, Math.floor((ann.height - padY * 2) / lineH))

    const wrapped: string[] = []
    let truncated = false
    const paras = ann.text.split(/\r?\n/)
    for (let p = 0; p < paras.length; p++) {
      const words = paras[p]!.trim().split(/\s+/).filter(Boolean)
      if (words.length === 0) {
        if (wrapped.length < maxLines) wrapped.push('')
        continue
      }
      if (wrapped.length >= maxLines) {
        truncated = true
        break
      }
      let line = words[0]!
      for (let w = 1; w < words.length; w++) {
        const next = `${line} ${words[w]!}`
        if (this.measure(next, textStyle) <= maxW) {
          line = next
        } else {
          wrapped.push(line)
          line = words[w]!
          if (wrapped.length >= maxLines) {
            truncated = true
            break
          }
        }
      }
      if (!truncated && wrapped.length < maxLines) {
        wrapped.push(line)
      }
    }
    const visibleLines = wrapped.slice(0, maxLines)
    for (let i = 0; i < visibleLines.length; i++) {
      const rawLine = visibleLines[i]!
      if (!rawLine) continue
      const isLast = i === visibleLines.length - 1 && truncated
      const rendered = this.fitText(isLast ? `${rawLine}…` : rawLine, maxW, textStyle)
      putLabel(`ann:${prefix}:${ann.id}:${i}`, rendered, ann.x + padX, ann.y + padY + i * lineH, textStyle, 0, 0.92)
    }
  }

  private drawDataFlowStatic(
    cullRect: Rect,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void,
    putIconSprite: (key: string, texture: Texture, x: number, y: number, size: number, alpha?: number) => void
  ): void {
    const df = this.options.dataFlow!
    const lineageSets = buildLineageHighlightSets(df.activeLineage)
    this.pathPills.clear()

    // 0. Read-only SSDT <AnnotationLayout> notes (behind paths & component cards, L-01)
    if (df.scene.annotations && df.scene.annotations.length > 0) {
      for (const ann of df.scene.annotations) {
        if (!intersects(ann, cullRect)) continue
        this.drawAnnotationNote(ann, 'df', putLabel)
      }
    }

    // 1. Data Flow paths (viewport-culled via precomputed edge.bounds, M-07)
    for (const edge of df.scene.paths) {
      if (!intersects(edge.bounds, cullRect)) continue
      const selected = df.selectedPaths.has(edge.id)
      const lit = lineageSets ? lineageSets.paths.has(edge.id) : false
      const dimmed = lineageDims(lineageSets, lit, selected)
      this.drawDataFlowPath(edge, selected, lit, dimmed, putLabel)
    }

    // 2. Data Flow component cards with clickable column pills (viewport-culled)
    for (const comp of df.scene.components) {
      if (!intersects(comp, cullRect)) continue
      const selected = df.selectedComponents.has(comp.id)
      const lit = lineageSets ? lineageSets.components.has(comp.id) : false
      const dimmed = lineageDims(lineageSets, lit, selected)
      this.drawDataFlowCard(comp, selected, lit, dimmed, lineageSets?.lineageIds ?? null, df.selectedLineageId, putLabel, putIconSprite)
    }
  }

  private drawDataFlowPath(
    edge: PlacedDataFlowPath,
    selected: boolean,
    lit: boolean,
    dimmed: boolean,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): void {
    const { c, alpha } = this.fade(dimmed ? 0.16 : 1)
    const g = this.edgesLayer
    if (!g) return
    const isErr = edge.path.isErrorOutput
    const baseColor = isErr ? c.error : c.teal
    const color = selected ? c.accent : lit ? (isErr ? c.error : c.accent) : baseColor
    const width = lit ? 3.1 : selected ? 2.8 : 1.9

    const strokeEdge = (strokeWidth: number, strokeAlpha: number) => {
      if (edge.routedViaSamples && edge.samples.length >= 2) {
        g.moveTo(edge.samples[0]!.x, edge.samples[0]!.y)
        for (let i = 1; i < edge.samples.length; i++) {
          g.lineTo(edge.samples[i]!.x, edge.samples[i]!.y)
        }
        g.stroke({ color, width: strokeWidth, alpha: strokeAlpha, cap: 'round', join: 'round' })
      } else {
        g.moveTo(edge.p0.x, edge.p0.y)
          .bezierCurveTo(edge.cp1.x, edge.cp1.y, edge.cp2.x, edge.cp2.y, edge.p3.x, edge.p3.y)
          .stroke({ color, width: strokeWidth, alpha: strokeAlpha, cap: 'round' })
      }
    }

    // Glow under highlighted lineage path
    if (lit && !dimmed) {
      strokeEdge(width + 4.5, 0.22)
    }

    if (isErr) {
      this.drawDashedPolyline(g, edge.samples, color, width, alpha)
    } else {
      strokeEdge(width, alpha)
    }

    // Arrowhead
    const tip = edge.p3
    const len = 8.5
    const spread = 0.44
    const ax1 = tip.x - len * Math.cos(edge.endAngle - spread)
    const ay1 = tip.y - len * Math.sin(edge.endAngle - spread)
    const ax2 = tip.x - len * Math.cos(edge.endAngle + spread)
    const ay2 = tip.y - len * Math.sin(edge.endAngle + spread)
    g.poly([tip.x, tip.y, ax1, ay1, ax2, ay2]).fill({ color, alpha })

    // Midpoint path pill (attached Data Viewer badge, live row count during/after local run, or Error output name / column count)
    const liveRowCount = this.resolvePathRowCount(edge)
    const hasViewer = this.hasViewer(edge)
    const pillText = hasViewer
      ? (liveRowCount ? `${liveRowCount.rows.toLocaleString()} rows` : 'Data Viewer')
      : liveRowCount
        ? `${liveRowCount.rows.toLocaleString()} rows`
        : edge.badgeText
    if (pillText && this.camera.scale >= MIN_READABLE_SCALE) {
      const liveColor = hasViewer
        ? c.accent
        : liveRowCount ? (liveRowCount.active ? c.accent : c.success) : undefined
      const style = this.styled(this.styles.badge, liveColor ?? (lit || selected ? c.textAccent : (isErr ? c.error : c.muted)))
      const bw = Math.ceil(this.measure(pillText, style)) + (hasViewer ? 26 : 14)
      const bh = PATH_PILL_HEIGHT
      const pill = placePathPill(this.options.dataFlow!.scene.components, edge.mid, bw, bh, this.pathPills.values())
      this.pathPills.set(edge.id, pill)
      const { x: bx, y: by } = pill, middle = by + bh / 2
      if (middle !== edge.mid.y) {
        // A stem from the path, so a pill beside other paths still says which one it is about.
        g.moveTo(edge.mid.x, edge.mid.y).lineTo(edge.mid.x, middle < edge.mid.y ? by + bh : by).stroke({ color: liveColor ?? color, width: 1, alpha: alpha < 1 ? 0.16 : 0.6 })
      }
      g.roundRect(bx, by, bw, bh, 9)
        .fill({ color: hasViewer ? c.accentSurface : liveRowCount ? (liveRowCount.active ? c.accentSurface : c.overlay) : (lit || selected ? c.accentSurface : c.overlay), alpha: alpha < 1 ? 0.24 : 0.96 })
        .stroke({ color: liveColor ?? (lit || selected ? color : (isErr ? c.error : c.borderStrong)), width: hasViewer || liveRowCount || lit || selected ? 1.5 : 1, alpha: alpha < 1 ? 0.24 : 0.95 })
      if (hasViewer) {
        // The dot says that the path has a Data Viewer once the pill shows its rows.
        g.circle(bx + 10, middle, 3).fill({ color: c.accent, alpha: alpha < 1 ? 0.24 : 1 })
        putLabel(`dfb:${edge.id}`, pillText, edge.mid.x + 5, by + 2.5, style, 0.5, alpha < 1 ? 0.24 : 1)
      } else {
        putLabel(`dfb:${edge.id}`, pillText, edge.mid.x, by + 2.5, style, 0.5, alpha < 1 ? 0.24 : 1)
      }
    }
  }

  private resolvePathRowCount(edge: PlacedDataFlowPath): SsisPathRowCountUpdate | undefined {
    const map = this.options.dataFlow?.pathRowCounts
    if (!map) return undefined
    const df = this.options.dataFlow!
    const fromComp = df.scene.componentById.get(edge.path.sourceComponentId)?.component.name
    const toComp = df.scene.componentById.get(edge.path.targetComponentId)?.component.name
    // P1-33: O(1) lookup via precomputed nonErrorOutCountBySource (replaces O(E^2) path scan!)
    const allowBareSourceFallback = !!(
      fromComp
      && !edge.path.isErrorOutput
      && df.scene.nonErrorOutCountBySource.get(edge.path.sourceComponentId) === 1
    )
    const candidates = [
      edge.id,
      edge.path.refId,
      edge.path.name,
      fromComp && toComp ? `${fromComp}->${toComp}` : undefined,
      allowBareSourceFallback ? fromComp : undefined
    ]
    for (const key of candidates) {
      if (!key) continue
      const found = map[key] ?? map[key.toLowerCase()]
      // Several tasks can have the same path or component names. A saved
      // path ID identifies the specific edge even when a name alias matches.
      if (found?.pathId && found.pathId !== edge.id && found.pathId !== edge.path.id && found.pathId !== edge.path.refId) continue
      if (found) return found
    }
    return undefined
  }

  private resolveNodeExecStatus(node: PlacedControlFlowNode): SsisNodeExecutionStatus | undefined {
    const map = this.options.nodeExecutionStatuses
    if (!map) return undefined
    const candidates = [
      node.id,
      node.executable.dtsId,
      node.executable.refId,
      node.executable.objectName
    ]
    for (const key of candidates) {
      if (!key) continue
      const found = map[key] ?? map[key.toLowerCase()]
      if (found) return found
    }
    return undefined
  }

  private drawExecStatusBadge(
    g: Graphics,
    key: string,
    status: SsisNodeExecutionStatus,
    rightX: number,
    minLeftX: number,
    centerY: number,
    alpha: number,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): number {
    const c = this.options.colors
    const tone = status === 'running'
      ? this.runningColor(c)
      : status === 'succeeded'
        ? c.success
        : status === 'failed'
          ? c.error
          : c.muted
    const label = canvasStatusLabels[status]
    if (!label) return rightX

    const style = this.styled(this.styles.badge, tone)
    const iconSpace = status === 'succeeded' || status === 'failed' || status === 'running' ? 14 : 0
    const bw = Math.ceil(this.measure(label, style)) + 12 + iconSpace
    if (rightX - bw < minLeftX) return rightX
    const bh = CARD_BADGE_HEIGHT
    const bx = rightX - bw
    const by = Math.round(centerY - bh / 2)

    g.roundRect(bx, by, bw, bh, bh / 2)
      .fill({ color: status === 'running' ? c.accentSurface : c.overlay, alpha: Math.min(1, alpha + 0.15) })
      .stroke({ color: tone, width: 1.25, alpha: 0.9 })

    if (status === 'succeeded') {
      const ix = bx + 9
      const iy = centerY
      g.moveTo(ix - 3.5, iy).lineTo(ix - 1, iy + 2.8).lineTo(ix + 3.8, iy - 2.8)
        .stroke({ color: c.success, width: 1.6, cap: 'round', join: 'round' })
    } else if (status === 'failed') {
      const ix = bx + 9
      const iy = centerY
      g.moveTo(ix - 3, iy - 3).lineTo(ix + 3, iy + 3)
        .moveTo(ix + 3, iy - 3).lineTo(ix - 3, iy + 3)
        .stroke({ color: c.error, width: 1.6, cap: 'round' })
    } else if (status === 'running') {
      const ix = bx + 9
      const iy = centerY
      g.circle(ix, iy, 3.2).fill(tone)
      g.circle(ix, iy, 5.2).stroke({ color: tone, width: 1, alpha: 0.45 })
    }

    putLabel(key, label, bx + iconSpace + (bw - iconSpace) / 2, this.labelTop(centerY, style), style, 0.5, 1)
    return bx - 6
  }

  private resolveDiffOverlay(...keys: readonly (string | undefined)[]): SsisDiffOverlayKind | undefined {
    const map = this.options.dataFlow?.diffOverlays ?? this.options.diffOverlays
    if (!map) return undefined
    for (const key of keys) {
      if (!key) continue
      const found = map[key] ?? map[key.toLowerCase()]
      if (found) return found
    }
    return undefined
  }

  private diffOverlayColor(overlay: SsisDiffOverlayKind): string {
    const c = this.options.colors
    if (overlay === 'added') return c.success
    if (overlay === 'modified') return c.warning
    return c.error
  }

  private drawDiffOverlayBadge(
    g: Graphics,
    key: string,
    overlay: SsisDiffOverlayKind,
    rightX: number,
    minLeftX: number,
    centerY: number,
    alpha: number,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): number {
    const tone = this.diffOverlayColor(overlay)
    const label = overlay === 'added' ? '+ Added' : overlay === 'modified' ? '~ Modified' : '- Removed'
    const style = this.styled(this.styles.badge, tone)
    const bw = Math.ceil(this.measure(label, style)) + 12
    if (rightX - bw < minLeftX) return rightX
    const bh = 18
    const bx = rightX - bw
    const by = Math.round(centerY - bh / 2)

    g.roundRect(bx, by, bw, bh, 9)
      .fill({ color: tone, alpha: (this.options.colors.isDark ? 0.2 : 0.14) * Math.max(0.75, alpha) })
      .stroke({ color: tone, width: 1.25, alpha: 0.92 })

    putLabel(key, label, bx + bw / 2, this.labelTop(centerY, style), style, 0.5, 1)
    return bx - 6
  }

  private resolvePortabilityTier(...keys: readonly (string | undefined)[]): SsisPortabilityTier | undefined {
    const map = this.options.dataFlow?.portabilityTiers ?? this.options.portabilityTiers
    if (!map) return undefined
    for (const key of keys) {
      if (!key) continue
      const direct = map[key] ?? map[key.toLowerCase()]
      if (direct) return direct
      const stripped = key.trim().replace(/^\{|\}$/g, '')
      if (stripped && stripped !== key) {
        const hit = map[stripped] ?? map[stripped.toLowerCase()]
        if (hit) return hit
      }
    }
    return undefined
  }

  private drawPortabilityBadge(
    g: Graphics,
    key: string,
    tier: SsisPortabilityTier,
    rightX: number,
    minLeftX: number,
    centerY: number,
    alpha: number,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): number {
    if (tier === 'nativeCrossPlatform') return rightX
    const c = this.options.colors
    const tone = tier === 'missingDependency'
      ? c.error
      : tier === 'windowsRequired'
        ? c.warning
        : c.blue
    const label = tier === 'missingDependency'
      ? 'Blk'
      : tier === 'windowsRequired'
        ? 'Win'
        : '.NET*'
    const style = this.styled(this.styles.badge, tone)
    const bw = Math.ceil(this.measure(label, style)) + 10
    if (rightX - bw < minLeftX) return rightX
    const bh = 16
    const bx = rightX - bw
    const by = Math.round(centerY - bh / 2)

    g.roundRect(bx, by, bw, bh, 4)
      .fill({ color: tone, alpha: (c.isDark ? 0.2 : 0.14) * Math.max(0.75, alpha) })
      .stroke({ color: tone, width: 1, alpha: 0.78 * alpha })
    putLabel(key, label, bx + bw / 2, this.labelTop(centerY, style), style, 0.5, alpha)
    return bx - 5
  }

  private resolveHeatMetric(...keys: readonly (string | undefined)[]): SsisNodeHeatMetric | undefined {
    const map = this.options.dataFlow?.heatMapMetrics ?? this.options.heatMapMetrics
    if (!map) return undefined
    for (const key of keys) {
      if (!key) continue
      const found = map[key] ?? map[key.toLowerCase()]
      if (found) return found
    }
    return undefined
  }

  private formatHeatPillText(metric: SsisNodeHeatMetric, preferThroughput: boolean): string {
    const rps = formatRowsPerSec(metric.rowsPerSec)
    if (preferThroughput && rps) {
      return metric.durationMs > 0 ? `${rps} · ${formatPerfDuration(metric.durationMs)}` : rps
    }
    const dur = formatPerfDuration(metric.durationMs)
    const delta = formatDeltaPercent(metric.deltaPercent, true)
    if (delta) return `${dur} ${delta}`
    if (rps) return `${dur} · ${rps}`
    if (metric.executionCount > 1) return `${dur} (${metric.executionCount}x)`
    return dur
  }

  private drawHeatBadge(
    g: Graphics,
    key: string,
    metric: SsisNodeHeatMetric,
    rightX: number,
    minLeftX: number,
    centerY: number,
    alpha: number,
    preferThroughput: boolean,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): number {
    const tone = heatColor(metric, this.options.colors)
    const label = this.formatHeatPillText(metric, preferThroughput)
    const style = this.styled(this.styles.badge, tone)
    const critDotSpace = metric.isCriticalPath ? 10 : 0
    const bw = Math.ceil(this.measure(label, style)) + 10 + critDotSpace
    if (rightX - bw < minLeftX) return rightX
    const bh = CARD_BADGE_HEIGHT
    const bx = rightX - bw
    const by = Math.round(centerY - bh / 2)

    g.roundRect(bx, by, bw, bh, bh / 2)
      .fill({ color: tone, alpha: (this.options.colors.isDark ? 0.2 : 0.14) * Math.max(0.75, alpha) })
      .stroke({ color: tone, width: metric.isCriticalPath ? 1.4 : 1.1, alpha: 0.92 })

    if (metric.isCriticalPath) {
      g.circle(bx + 7, centerY, 2.6).fill({ color: tone, alpha: 1 })
    }

    putLabel(key, label, bx + critDotSpace + (bw - critDotSpace) / 2, this.labelTop(centerY, style), style, 0.5, 1)
    return bx - 6
  }

  private drawDataFlowCard(
    node: PlacedDataFlowComponent,
    selected: boolean,
    lit: boolean,
    dimmed: boolean,
    highlightedLineageIds: ReadonlySet<string> | null,
    selectedLineageId: string | null,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void,
    putIconSprite: (key: string, texture: Texture, x: number, y: number, size: number, alpha?: number) => void
  ): void {
    const g = this.cardsLayer
    if (!g) return
    const comp = node.component
    const spec = dataFlowToolboxItemForKind(comp.kind, comp.role)
    const diffOverlay = this.resolveDiffOverlay(node.id, comp.refId, comp.name)
    const { c, alpha } = this.fade(dimmed ? 0.24 : diffOverlay === 'removed' ? 0.62 : 1)
    const diffTone = diffOverlay ? this.diffOverlayColor(diffOverlay) : undefined
    const heatMetric = diffOverlay ? undefined : this.resolveHeatMetric(node.id, comp.refId, comp.name)
    const heatTone = heatMetric ? heatColor(heatMetric, c) : undefined
    const accent = diffTone ?? heatTone ?? (comp.role === 'Source'
      ? c.blue
      : comp.role === 'Destination'
        ? c.success
        : this.accentColorFor(spec.accent, c))
    const r = radii.lg.px

    // Selection, diff overlay halo, critical heat halo, or active lineage halo
    if (selected || lit) {
      g.roundRect(node.x - 3, node.y - 3, node.width + 6, node.height + 6, r + 3)
        .stroke({ color: selected ? c.accent : accent, width: 3, alpha: this.ringAlpha(selected, 0.28) })
    } else if (diffOverlay && !dimmed) {
      g.roundRect(node.x - 2.5, node.y - 2.5, node.width + 5, node.height + 5, r + 2.5)
        .stroke({ color: diffTone!, width: 2.5, alpha: c.isDark ? 0.34 : 0.28 })
    } else if (heatMetric?.isCriticalPath && !dimmed) {
      g.roundRect(node.x - 2.5, node.y - 2.5, node.width + 5, node.height + 5, r + 2.5)
        .stroke({ color: heatTone!, width: 2.5, alpha: c.isDark ? 0.36 : 0.28 })
    } else if (!dimmed && !this.options.colors.faded) {
      g.roundRect(node.x + 1, node.y + 2, node.width, node.height, r)
        .fill({ color: c.borderStrong, alpha: c.isDark ? 0.28 : 0.14 })
    }

    // Card surface (subtle diff or heat intensity tint)
    g.roundRect(node.x, node.y, node.width, node.height, r)
      .fill({ color: selected ? c.selection : c.card, alpha })
    if (diffOverlay && !selected) {
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .fill({ color: diffTone!, alpha: c.isDark ? 0.09 : 0.06 })
    } else if (heatMetric && !selected && !dimmed) {
      const heatAlpha = c.isDark ? 0.06 + heatMetric.intensity * 0.14 : 0.04 + heatMetric.intensity * 0.1
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .fill({ color: heatTone!, alpha: heatAlpha })
    }

    // Top 3px role/diff/heat accent stripe
    g.roundRect(node.x + 1, node.y + 1, node.width - 2, 3, 2)
      .fill({ color: accent, alpha })

    // Card border (dashed ghost border when removed)
    const borderColor = diffTone
      ? diffTone
      : heatTone
        ? heatTone
        : node.errorCount > 0 && !dimmed
          ? c.error
          : selected || lit
            ? c.accent
            : c.borderStrong
    if (diffOverlay === 'removed') {
      this.drawDashedRoundRect(g, node.x, node.y, node.width, node.height, borderColor, selected ? 2.2 : 1.8, Math.max(0.75, alpha))
    } else {
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .stroke({ color: borderColor, width: selected || lit || diffOverlay || heatMetric?.isCriticalPath ? 2 : heatMetric ? 1.75 : 1.5, alpha })
    }

    // Compact horizontal heat meter along header divider (non-overlapping with pills or badges)
    if (heatMetric && !dimmed) {
      const barMaxW = Math.max(12, node.width - 16)
      const barW = Math.max(10, Math.round(barMaxW * Math.max(0.08, heatMetric.intensity)))
      g.roundRect(node.x + 8, node.y + DF_CARD_HEADER_HEIGHT - 4, barW, 2.5, 1.25)
        .fill({ color: heatTone!, alpha: 0.9 * alpha })
    }

    // 26x26 Icon box (renders registered component PNG sprite if available, else crisp Calm Pro vector fallback)
    const iconBoxX = node.x + 10
    const iconBoxY = node.y + 14
    const customIconUrl = this.options.dataFlow?.resolveComponentIcon?.(comp)
    const customTexture = customIconUrl ? this.iconTextures.getOrLoad(customIconUrl) : undefined
    if (customTexture) {
      g.roundRect(iconBoxX, iconBoxY, 26, 26, 5)
        .fill({ color: c.isDark ? c.borderStrong : c.overlay, alpha: (c.isDark ? 0.68 : 0.96) * alpha })
        .stroke({ color: accent, width: 1, alpha: 0.45 * alpha })
      putIconSprite(`dfic:${node.id}`, customTexture, iconBoxX + 4, iconBoxY + 4, 18, alpha)
    } else {
      g.roundRect(iconBoxX, iconBoxY, 26, 26, 5)
        .fill({ color: accent, alpha: (c.isDark ? 0.16 : 0.12) * alpha })
        .stroke({ color: accent, width: 1, alpha: 0.35 * alpha })
      const iconPath = iconPaths.get(spec.icon)
      if (iconPath) {
        g.context.save()
          .setTransform(1, 0, 0, 1, iconBoxX + 5, iconBoxY + 5)
          .path(iconPath)
          .stroke({ color: accent, width: iconStroke, alpha })
          .restore()
      }
    }

    // P2-11 & M-23: Prioritize right-side header badges using exact measured widths so they never overlap titles/icons.
    const textX = iconBoxX + 34
    const minRightLimit = textX + minCardTitleWidth
    let rightLimit = node.x + node.width - 10
    const portTier = this.resolvePortabilityTier(node.id, comp.id, comp.refId, comp.name)
    if (diffOverlay) {
      rightLimit = this.drawDiffOverlayBadge(g, `dfdiff:${node.id}`, diffOverlay, rightLimit, minRightLimit, node.y + CARD_FIRST_BADGE_MIDDLE, alpha, putLabel)
    }
    if (node.errorCount > 0) {
      const errText = `! ${node.errorCount}`
      const errStyle = this.styled(this.styles.badge, c.error)
      const bw = Math.ceil(this.measure(errText, errStyle)) + 10
      if (rightLimit - bw >= minRightLimit) {
        rightLimit -= bw
        g.roundRect(rightLimit, node.y + 14, bw, 17, 4)
          .fill({ color: c.error, alpha: 0.16 * alpha })
          .stroke({ color: c.error, width: 1, alpha: 0.65 * alpha })
        putLabel(`dfe:${node.id}`, errText, rightLimit + bw / 2, node.y + 16, errStyle, 0.5, alpha)
        rightLimit -= 5
      }
    }
    if (portTier && portTier !== 'nativeCrossPlatform' && !dimmed && this.camera.scale >= 0.35) {
      rightLimit = this.drawPortabilityBadge(g, `dfport:${node.id}`, portTier, rightLimit, minRightLimit, node.y + CARD_FIRST_BADGE_MIDDLE, alpha, putLabel)
    }
    if (node.errorCount === 0 && (comp.kind === 'DerivedColumn' || comp.kind === 'ConditionalSplit')) {
      const fxW = 22
      if (rightLimit - fxW >= minRightLimit) {
        rightLimit -= fxW
        g.roundRect(rightLimit, node.y + 14, fxW, 17, 4)
          .fill({ color: c.accentSurface, alpha })
          .stroke({ color: c.accent, width: 1, alpha: 0.45 * alpha })
        putLabel(`dffx:${node.id}`, 'fx', rightLimit + fxW / 2, node.y + 16, this.styled(this.styles.badge, c.textAccent), 0.5, alpha)
        rightLimit -= 5
      }
    }

    // Title & subtitle (with non-overlapping bottom-right heat badge when heat map is active)
    if (this.camera.scale >= 0.25) {
      const textMaxW = Math.max(40, rightLimit - textX)
      const titleStyle = this.styled(this.styles.title, c.textStrong)
      const subStyle = this.styled(this.styles.sub, c.muted)
      if (node.id !== this.options.renamingNodeId) {
        putLabel(`dft:${node.id}`, this.fitText(comp.name, textMaxW, titleStyle), textX, node.y + 13, titleStyle, 0, alpha)
      }
      let subRight = node.x + node.width - 10
      if (heatMetric && !dimmed && this.camera.scale >= 0.35) {
        subRight = this.drawHeatBadge(g, `dfheat:${node.id}`, heatMetric, subRight, textX + 42, node.y + CARD_SECOND_BADGE_MIDDLE, alpha, true, putLabel)
      }
      const subText = comp.displayLabel + (comp.columns.length > 0 ? ` · ${comp.columns.length} cols` : '')
      putLabel(`dfs:${node.id}`, this.fitText(subText, Math.max(36, subRight - textX), subStyle), textX, node.y + 31, subStyle, 0, alpha)
    }

    // Clickable column pills section
    if (node.pills.length > 0) {
      g.moveTo(node.x + 8, node.y + DF_CARD_HEADER_HEIGHT)
        .lineTo(node.x + node.width - 8, node.y + DF_CARD_HEADER_HEIGHT)
        .stroke({ color: c.border, width: 1, alpha: 0.85 * alpha })

      for (const pill of node.pills) {
        const isSelectedPill = !pill.isOverflowBadge && selectedLineageId === pill.lineageId
        const isLitPill = !pill.isOverflowBadge && highlightedLineageIds !== null && highlightedLineageIds.has(pill.lineageId)
        const pr = pill.rect

        const pillFill = pill.hasBrokenLineage
          ? c.error
          : isSelectedPill || isLitPill
            ? c.accentSurface
            : c.cardHeader
        const pillFillAlpha = pill.hasBrokenLineage ? 0.18 * alpha : alpha
        const pillStroke = pill.hasBrokenLineage
          ? c.error
          : isSelectedPill || isLitPill
            ? c.accent
            : pill.isErrorColumn
              ? c.error
              : c.border

        g.roundRect(pr.x, pr.y, pr.width, pr.height, 4)
          .fill({ color: pillFill, alpha: pillFillAlpha })
          .stroke({ color: pillStroke, width: isSelectedPill || isLitPill ? 1.3 : 1, alpha: pill.isErrorColumn ? 0.75 * alpha : alpha })

        if (this.camera.scale >= 0.35) {
          const textColor = pill.hasBrokenLineage
            ? c.error
            : isSelectedPill || isLitPill
              ? c.textAccent
              : pill.isOverflowBadge
                ? c.muted
                : c.text
          const pillStyle = this.styled(isSelectedPill || isLitPill ? this.styles.pillLit : this.styles.pill, textColor)
          putLabel(
            `dfp:${node.id}:${pill.lineageId || pill.label}`,
            this.fitText(pill.label, pr.width - 8, pillStyle),
            pr.x + 5,
            pr.y + 2.5,
            pillStyle,
            0,
            alpha
          )
        }
      }
    }

    // Ports: Input (left), Data Output (right, blue/teal), Error Output (bottom, red)
    const emphasize = selected
    if (node.inputPort && emphasize) {
      g.circle(node.inputPort.x, node.inputPort.y, DF_PORT_RADIUS - 0.5)
        .fill(c.card)
        .stroke({ color: c.borderStrong, width: 1.3, alpha })
    }
    if (node.dataOutputPort) {
      g.circle(node.dataOutputPort.x, node.dataOutputPort.y, DF_PORT_RADIUS - 0.5)
        .fill(c.card)
        .stroke({ color: emphasize ? c.teal : c.borderStrong, width: 1.4, alpha })
    }
    if (node.errorOutputPort) {
      g.circle(node.errorOutputPort.x, node.errorOutputPort.y, DF_PORT_RADIUS - 0.8)
        .fill(c.card)
        .stroke({ color: emphasize ? c.error : c.borderStrong, width: 1.3, alpha: 0.9 * alpha })
    }
  }

  private drawContainerCard(
    node: PlacedControlFlowNode,
    selected: boolean,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): void {
    const g = this.containersLayer
    if (!g) return
    const spec = toolboxItemForKind(node.executable.kind)
    const diffOverlay = this.resolveDiffOverlay(node.id, node.executable.dtsId, node.executable.refId)
    const execStatus = this.resolveNodeExecStatus(node)
    const { c, alpha } = this.fade(node.executable.disabled || execStatus === 'skipped' ? 0.46 : diffOverlay === 'removed' ? 0.62 : 1)
    const diffTone = diffOverlay ? this.diffOverlayColor(diffOverlay) : undefined
    const heatMetric = diffOverlay ? undefined : this.resolveHeatMetric(node.id, node.executable.dtsId, node.executable.refId, node.executable.objectName)
    const heatTone = heatMetric ? execStatus === 'failed' ? c.error : heatColor(heatMetric, c) : undefined
    const accent = diffTone ?? heatTone ?? this.accentColorFor(spec.accent, c)
    const r = radii.lg.px

    if (selected || execStatus === 'running') {
      g.roundRect(node.x - 3, node.y - 3, node.width + 6, node.height + 6, r + 3)
        .stroke({ color: selected ? c.accent : this.runningColor(c), width: 3, alpha: this.ringAlpha(selected, execStatus === 'running' ? 0.38 : 0.28) })
    } else if (diffOverlay) {
      g.roundRect(node.x - 2.5, node.y - 2.5, node.width + 5, node.height + 5, r + 2.5)
        .stroke({ color: diffTone!, width: 2.5, alpha: c.isDark ? 0.32 : 0.26 })
    } else if (heatMetric?.isCriticalPath) {
      g.roundRect(node.x - 2.5, node.y - 2.5, node.width + 5, node.height + 5, r + 2.5)
        .stroke({ color: heatTone!, width: 2.5, alpha: c.isDark ? 0.34 : 0.26 })
    }

    // Container body
    g.roundRect(node.x, node.y, node.width, node.height, r)
      .fill({ color: c.containerBg, alpha: c.isDark ? 0.78 * alpha : 0.9 * alpha })
    if (diffOverlay) {
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .fill({ color: diffTone!, alpha: c.isDark ? 0.08 : 0.05 })
    } else if (heatMetric) {
      const heatAlpha = c.isDark ? 0.04 + heatMetric.intensity * 0.09 : 0.03 + heatMetric.intensity * 0.07
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .fill({ color: heatTone!, alpha: heatAlpha })
    }

    // Header band
    const hdrH = node.collapsed ? node.height : CONTAINER_HEADER_HEIGHT
    // The toggle, the icon, the title and the badges share this line.
    const middle = node.y + Math.round(hdrH / 2)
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

    // Container heat intensity bar under header
    if (heatMetric) {
      const barMaxW = Math.max(16, node.width - 16)
      const barW = Math.max(12, Math.round(barMaxW * Math.max(0.08, heatMetric.intensity)))
      g.roundRect(node.x + 8, node.y + hdrH - 3.5, barW, 2.5, 1.25)
        .fill({ color: heatTone!, alpha: 0.92 * alpha })
    }

    // Outer border (dashed when disabled, skipped, or diff-removed ghost)
    const strokeColor = diffTone
      ? diffTone
      : heatTone
        ? heatTone
        : execStatus === 'failed'
          ? c.error
          : execStatus === 'succeeded'
            ? c.success
            : selected
              ? c.accent
              : execStatus === 'running'
                ? this.runningColor(c)
                : c.borderStrong
    if (node.executable.disabled || execStatus === 'skipped' || diffOverlay === 'removed') {
      this.drawDashedRoundRect(g, node.x, node.y, node.width, node.height, strokeColor, selected || diffOverlay ? 2 : 1.5, Math.max(0.75, alpha))
    } else {
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .stroke({ color: strokeColor, width: selected || execStatus === 'running' || diffOverlay || heatMetric?.isCriticalPath ? 2 : heatMetric ? 1.75 : 1.5, alpha })
    }

    // Header icon
    const iconPath = iconPaths.get(spec.icon)
    if (iconPath) {
      g.context.save()
        .setTransform(0.95, 0, 0, 0.95, node.x + CONTAINER_ICON_LEFT, middle - 0.95 * 8)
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

    // P2-11 & M-23: Prioritize & budget right-side header badges using exact measured widths.
    const titleLeft = node.x + CONTAINER_TITLE_LEFT
    const minRightCursor = titleLeft + minCardTitleWidth
    let rightCursor = node.x + node.width - 10
    const portTier = this.resolvePortabilityTier(node.id, node.executable.dtsId, node.executable.refId, node.executable.objectName)
    if (diffOverlay) {
      rightCursor = this.drawDiffOverlayBadge(g, `cfdiff:${node.id}`, diffOverlay, rightCursor, minRightCursor, middle, alpha, putLabel)
    }
    if (execStatus) {
      rightCursor = this.drawExecStatusBadge(g, `ex:${node.id}`, execStatus, rightCursor, minRightCursor, middle, alpha, putLabel)
    }
    if (portTier && portTier !== 'nativeCrossPlatform' && this.camera.scale >= 0.35) {
      rightCursor = this.drawPortabilityBadge(g, `cfport:${node.id}`, portTier, rightCursor, minRightCursor, middle, alpha, putLabel)
    }
    if (heatMetric && this.camera.scale >= 0.35) {
      rightCursor = this.drawHeatBadge(g, `cfheat:${node.id}`, heatMetric, rightCursor, minRightCursor, middle, alpha, false, putLabel)
    }
    if (node.executable.propertyExpressions.length > 0 && rightCursor - 22 >= minRightCursor) {
      const fxW = 22
      rightCursor -= fxW
      g.roundRect(rightCursor, middle - 8, fxW, 16, 4)
        .fill(c.accentSurface)
        .stroke({ color: c.accent, width: 1, alpha: 0.45 })
      const fxStyle = this.styled(this.styles.badge, c.textAccent)
      putLabel(`fx:${node.id}`, 'fx', rightCursor + fxW / 2, this.labelTop(middle, fxStyle), fxStyle, 0.5, alpha)
      rightCursor -= 6
    }

    if (node.collapsed && node.descendantCount > 0) {
      const countText = `${node.descendantCount} ${node.descendantCount === 1 ? 'task' : 'tasks'}`
      const badgeStyle = this.styled(this.styles.badge, c.muted)
      const countW = Math.ceil(this.measure(countText, badgeStyle)) + 10
      if (rightCursor - countW >= minRightCursor) {
        rightCursor -= countW
        g.roundRect(rightCursor, middle - 8, countW, 16, 8)
          .fill(c.overlay)
          .stroke({ color: c.border, width: 1 })
        putLabel(`cnt:${node.id}`, countText, rightCursor + countW / 2, this.labelTop(middle, badgeStyle), badgeStyle, 0.5, alpha)
        rightCursor -= 6
      }
    }

    // Container Title
    if (this.camera.scale >= 0.25 && node.id !== this.options.renamingNodeId) {
      const titleStyle = this.styled(this.styles.containerTitle, node.executable.disabled ? c.muted : c.textStrong)
      const titleMaxW = Math.max(40, rightCursor - titleLeft)
      putLabel(
        `ct:${node.id}`,
        this.fitText(node.executable.objectName, titleMaxW, titleStyle),
        titleLeft,
        this.labelTop(middle, titleStyle),
        titleStyle,
        0,
        alpha
      )
    }

    // Ports on container (top input, bottom output)
    this.drawPorts(g, node, selected)
  }

  private drawTaskCard(
    node: PlacedControlFlowNode,
    selected: boolean,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void,
    putIconSprite: (key: string, texture: Texture, x: number, y: number, size: number, alpha?: number) => void
  ): void {
    const g = this.cardsLayer
    if (!g) return
    const spec = toolboxItemForKind(node.executable.kind)
    const diffOverlay = this.resolveDiffOverlay(node.id, node.executable.dtsId, node.executable.refId)
    const execStatus = this.resolveNodeExecStatus(node)
    const { c, alpha } = this.fade(node.executable.disabled || execStatus === 'skipped' ? 0.46 : diffOverlay === 'removed' ? 0.62 : 1)
    const diffTone = diffOverlay ? this.diffOverlayColor(diffOverlay) : undefined
    const heatMetric = diffOverlay ? undefined : this.resolveHeatMetric(node.id, node.executable.dtsId, node.executable.refId, node.executable.objectName)
    const heatTone = heatMetric ? execStatus === 'failed' ? c.error : heatColor(heatMetric, c) : undefined
    const accent = diffTone ?? heatTone ?? this.accentColorFor(spec.accent, c)
    const r = radii.lg.px

    // Subtle elevation shadow & selection / running / diff / critical heat ring
    if (selected || execStatus === 'running') {
      g.roundRect(node.x - 3, node.y - 3, node.width + 6, node.height + 6, r + 3)
        .stroke({ color: selected ? c.accent : this.runningColor(c), width: 3, alpha: this.ringAlpha(selected, execStatus === 'running' ? 0.4 : 0.3) })
    } else if (diffOverlay) {
      g.roundRect(node.x - 2.5, node.y - 2.5, node.width + 5, node.height + 5, r + 2.5)
        .stroke({ color: diffTone!, width: 2.5, alpha: c.isDark ? 0.34 : 0.28 })
    } else if (heatMetric?.isCriticalPath) {
      g.roundRect(node.x - 2.5, node.y - 2.5, node.width + 5, node.height + 5, r + 2.5)
        .stroke({ color: heatTone!, width: 2.5, alpha: c.isDark ? 0.36 : 0.28 })
    } else if (!this.options.colors.faded) {
      g.roundRect(node.x + 1, node.y + 2, node.width, node.height, r)
        .fill({ color: c.borderStrong, alpha: c.isDark ? 0.28 : 0.14 })
    }

    // Card background (with subtle diff or heat tint)
    g.roundRect(node.x, node.y, node.width, node.height, r)
      .fill({ color: selected ? c.selection : c.card, alpha })
    if (diffOverlay && !selected) {
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .fill({ color: diffTone!, alpha: c.isDark ? 0.09 : 0.06 })
    } else if (heatMetric && !selected) {
      const heatAlpha = c.isDark ? 0.07 + heatMetric.intensity * 0.13 : 0.05 + heatMetric.intensity * 0.1
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .fill({ color: heatTone!, alpha: heatAlpha })
    }

    // Top 3px type/diff/heat accent stripe
    g.roundRect(node.x + 1, node.y + 1, node.width - 2, 3, 2)
      .fill({ color: diffTone ?? heatTone ?? (execStatus === 'succeeded' ? c.success : execStatus === 'failed' ? c.error : accent), alpha })

    // Border (dashed when disabled, skipped, or diff-removed ghost)
    const borderColor = diffTone
      ? diffTone
      : heatTone
        ? heatTone
        : execStatus === 'failed'
          ? c.error
          : execStatus === 'succeeded'
            ? c.success
            : selected
              ? c.accent
              : execStatus === 'running'
                ? this.runningColor(c)
                : c.borderStrong
    if (node.executable.disabled || execStatus === 'skipped' || diffOverlay === 'removed') {
      this.drawDashedRoundRect(g, node.x, node.y, node.width, node.height, borderColor, selected || diffOverlay ? 2 : 1.5, Math.max(0.75, alpha))
    } else {
      g.roundRect(node.x, node.y, node.width, node.height, r)
        .stroke({ color: borderColor, width: selected || execStatus === 'running' || diffOverlay || heatMetric?.isCriticalPath ? 2 : heatMetric ? 1.75 : 1.5, alpha })
    }

    // Bottom horizontal heat intensity meter inside task card
    if (heatMetric) {
      const barMaxW = Math.max(12, node.width - 16)
      const barW = Math.max(10, Math.round(barMaxW * Math.max(0.08, heatMetric.intensity)))
      g.roundRect(node.x + 8, node.y + node.height - 5, barW, 3, 1.5)
        .fill({ color: heatTone!, alpha: 0.92 * alpha })
    }

    // Icon badge (26x26 rounded; renders registered component PNG sprite if available, else Calm Pro vector fallback)
    const iconBoxX = node.x + 10
    const iconBoxY = node.y + 14
    const customIconUrl = this.options.resolveTaskIcon?.(node.executable)
    const customTexture = customIconUrl ? this.iconTextures.getOrLoad(customIconUrl) : undefined
    if (customTexture) {
      g.roundRect(iconBoxX, iconBoxY, 26, 26, 5)
        .fill({ color: c.isDark ? c.borderStrong : c.overlay, alpha: (c.isDark ? 0.68 : 0.96) * alpha })
        .stroke({ color: accent, width: 1, alpha: 0.45 * alpha })
      putIconSprite(`cfic:${node.id}`, customTexture, iconBoxX + 4, iconBoxY + 4, 18, alpha)
    } else {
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
    }

    // P2-11 & M-23: Prioritize & budget right-side header badges using exact measured widths.
    const textX = iconBoxX + 34
    const minRightLimit = textX + minCardTitleWidth
    let rightLimit = node.x + node.width - 10
    const portTier = this.resolvePortabilityTier(node.id, node.executable.dtsId, node.executable.refId, node.executable.objectName)
    if (diffOverlay) {
      rightLimit = this.drawDiffOverlayBadge(g, `cfdiff:${node.id}`, diffOverlay, rightLimit, minRightLimit, node.y + CARD_FIRST_BADGE_MIDDLE, alpha, putLabel)
    }
    if (execStatus) {
      rightLimit = this.drawExecStatusBadge(g, `ex:${node.id}`, execStatus, rightLimit, minRightLimit, node.y + CARD_FIRST_BADGE_MIDDLE, alpha, putLabel)
    }
    if (portTier && portTier !== 'nativeCrossPlatform' && this.camera.scale >= 0.35) {
      rightLimit = this.drawPortabilityBadge(g, `cfport:${node.id}`, portTier, rightLimit, minRightLimit, node.y + CARD_FIRST_BADGE_MIDDLE, alpha, putLabel)
    }
    const heatBelow = secondBadgeFits(node.height)
    if (heatMetric && !heatBelow && this.camera.scale >= 0.35) {
      rightLimit = this.drawHeatBadge(g, `cfheat:${node.id}`, heatMetric, rightLimit, minRightLimit, node.y + CARD_FIRST_BADGE_MIDDLE, alpha, false, putLabel)
    }
    if (node.executable.propertyExpressions.length > 0 && rightLimit - 24 >= minRightLimit) {
      const fxW = 24
      rightLimit -= fxW
      g.roundRect(rightLimit, node.y + 14, fxW, 17, 4)
        .fill(c.accentSurface)
        .stroke({ color: c.accent, width: 1, alpha: 0.45 })
      putLabel(`fx:${node.id}`, 'fx', rightLimit + fxW / 2, node.y + 16, this.styled(this.styles.badge, c.textAccent), 0.5, alpha)
      rightLimit -= 6
    }

    if (this.camera.scale >= 0.25) {
      const textMaxW = Math.max(40, rightLimit - textX)
      const titleStyle = this.styled(this.styles.title, node.executable.disabled ? c.muted : c.textStrong)
      const subStyle = this.styled(this.styles.sub, c.muted)

      if (node.id !== this.options.renamingNodeId) {
        putLabel(
          `t:${node.id}`,
          this.fitText(node.executable.objectName, textMaxW, titleStyle),
          textX,
          node.y + 13,
          titleStyle,
          0,
          alpha
        )
      }

      let subRight = node.x + node.width - 10
      if (heatMetric && heatBelow && this.camera.scale >= 0.35) {
        subRight = this.drawHeatBadge(g, `cfheat:${node.id}`, heatMetric, subRight, textX + 42, node.y + CARD_SECOND_BADGE_MIDDLE, alpha, false, putLabel)
      }
      const subText = node.executable.disabled
        ? `${spec.label} · Disabled`
        : node.executable.kind === 'DataFlow' && node.executable.dataFlowComponentCount > 0
          ? `${spec.label} · ${node.executable.dataFlowComponentCount} ${node.executable.dataFlowComponentCount === 1 ? 'component' : 'components'}`
          : (node.executable.description?.trim() || spec.label)
      putLabel(
        `s:${node.id}`,
        this.fitText(subText, Math.max(36, subRight - textX), subStyle),
        textX,
        node.y + 31,
        subStyle,
        0,
        alpha
      )
    }

    // Input & output ports
    this.drawPorts(g, node, selected)
  }

  private drawPorts(g: Graphics, node: PlacedControlFlowNode, emphasize: boolean): void {
    const c = this.options.colors
    const inHover = this.hoveredPort !== null && this.hoveredPort.nodeId === node.id && this.hoveredPort.port === 'in'
    const outHover = this.hoveredPort !== null && this.hoveredPort.nodeId === node.id && this.hoveredPort.port === 'out'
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

  private constraintLook({ constraint: { value, disabled } }: PlacedConstraint, selected: boolean): { readonly c: SsisCanvasColors; readonly alpha: number; readonly color: string } {
    const { c, alpha } = this.fade(disabled ? 0.35 : 1)
    return { c, alpha, color: selected ? c.accent : value === 'Failure' ? c.error : value === 'Completion' ? c.blue : c.success }
  }

  private drawConstraint(edge: PlacedConstraint, selected: boolean): void {
    const g = this.edgesLayer
    if (!g) return
    const pc = edge.constraint
    const { alpha, color } = this.constraintLook(edge, selected)
    const width = selected ? 2.8 : 1.9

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
  }

  /** Midpoint badge pill for fx / OR expressions, and for the outcome where color cannot tell it. */
  private drawConstraintBadge(
    edge: PlacedConstraint,
    selected: boolean,
    putLabel: (key: string, text: string, x: number, y: number, style: TextStyle, anchorX?: number, alpha?: number) => void
  ): void {
    const g = this.edgesLayer
    // An outcome that only its badge tells keeps it at every zoom: a line without one is Success.
    const tellsOutcome = this.options.colors.faded && edge.constraint.value !== 'Success'
    if (!g || (this.camera.scale < 0.3 && !tellsOutcome)) return
    const { c, alpha, color } = this.constraintLook(edge, selected)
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

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearZoomSettleTimer()
    const root = this.options.root
    root.removeEventListener('wheel', this.onWheel)
    root.removeEventListener('pointerdown', this.onPointerDown)
    root.removeEventListener('pointermove', this.onPointerMove)
    root.removeEventListener('pointerup', this.onPointerUp)
    root.removeEventListener('pointercancel', this.onPointerCancel)
    root.removeEventListener('lostpointercapture', this.onPointerCancel)
    root.removeEventListener('pointerleave', this.onPointerLeave)
    root.removeEventListener('dblclick', this.onDoubleClick)
    root.style.cursor = ''

    this.pool?.dispose()
    this.pool = undefined
    this.iconPool?.dispose()
    this.iconPool = undefined
    this.iconTextures.dispose()
    this.fitted.clear()
    this.measured.clear()
    if (this.gridSprite) this.gridSprite.texture = Texture.EMPTY
    if (this.gridTexture !== Texture.EMPTY) {
      this.gridTexture.destroy(true)
      this.gridTexture = Texture.EMPTY
    }
    this.host.dispose()
    for (const style of [...Object.values(this.styles), ...this.toned.values()]) style.destroy()
    this.toned.clear()
  }
}
