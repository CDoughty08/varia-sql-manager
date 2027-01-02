// Shares Pixi WebGL lifecycle, CSP unsafe-eval setup, and crisp text/camera helpers via core/pixi-canvas.ts.
import { CanvasTextMetrics, Container, Graphics, GraphicsPath, Text, TextStyle } from 'pixi.js'
import type { PlanStatement } from '../../../shared/plans'
import { svgIcons, iconStroke, type SvgIconId } from '../../../shared/icons'
import { radii, typeScale } from '../../../shared/theme/metrics'
import {
  PixiCanvasHost,
  clearPixiTexturePoolIfIdle,
  computeTextResolution,
  createCrispLabelPool,
  placeCrispLabel,
  prunePixiTextCache,
  quantizeTextResolution,
  snapWorldPosition
} from '../core/pixi-canvas'
import type { LabelPool } from './labels'
import { uiFontFamily } from '../fonts'
import { SpatialIndex, card, fit, fitStatement, fittedIndex, intersects, namedOperatorScale, openingFit, resizeCamera, revealOperator, sameFit, viewport, zoomAt, type PlanCamera, type PlanLayout, type PlacedNode, type PlacedEdge, type Rect, type StatementArea } from './geometry'
import { allOperatorCosts, batchStatementCostShares, formatCostPercent, statementWarningLabel, type OperatorCostInfo } from './diagnostics'
import { operatorIcon, rowFlow, rowFlowMetrics } from './presentation'

export interface CanvasColors { background: string; card: string; text: string; muted: string; border: string; accent: string; warning: string; overview: string }
export interface HoveredOperator { id: string; anchor: Rect }
/** `small`: the canvas has no room for the minimap. `whole`: all of the plan is in view, so there is nowhere to go. */
export type MinimapState = 'shown' | 'small' | 'whole'
export interface CanvasOptions {
  root: HTMLElement; statements: readonly PlanStatement[]; layout: PlanLayout; camera?: PlanCamera; colors: CanvasColors
  select(id: string): void
  /** What a plan opens on when its whole batch would be unreadable (openingFit). Undefined: the batch all the same. */
  openingTarget?(): StatementArea | undefined
  /** `resized`: the pane's size or a new layout moved the camera, not the person. */
  cameraChanged(camera: PlanCamera, resized?: true): void; failed(): void
  /** The graph is on screen for the first time. */
  drawn?(): void
  hover(operator: HoveredOperator | undefined): void
  /** Whether there is a minimap to use, told after drawing whenever it changes and whatever the setting says. */
  minimapChanged?(state: MinimapState): void
  /** True while the person is using the minimap, which then stays although the whole plan came into view. */
  minimapInUse?(): boolean
  minimap?: boolean; rowFlow?: boolean; collapsed?: ReadonlySet<string>; matchedIds?: ReadonlySet<string>
}
const hoverDelayMs = 180
const hoverExitMs = 160
const zoomSettleMs = 150
const lowZoomThreshold = 0.15
const dimmedAlpha = 0.28
const dimmedGraphicAlpha = 0.25
const sameFilter = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string> | undefined): boolean => {
  if (a === b) return true
  if (!a || !b || a.size !== b.size) return false
  for (const id of a) if (!b.has(id)) return false
  return true
}
const quantizeEdgeWidth = (width: number) => Math.round(width * 4) / 4
const sameColors = (a: CanvasColors, b: CanvasColors) =>
  a.background === b.background && a.card === b.card && a.text === b.text && a.muted === b.muted && a.border === b.border && a.accent === b.accent && a.warning === b.warning && a.overview === b.overview
const iconPaths = new Map(Object.entries(svgIcons).map(([key, icon]) => [key, new GraphicsPath(icon.path)]))
export const minimapSize = { width: 160, height: 96, margin: 12 } as const
/** The smallest canvas that shows the minimap: in a smaller one it covers operators. */
export const minimapRoom = { width: 400, height: 160 } as const
/** An operator in the minimap: at its own scale, but never too small to see. */
const overviewBlock = { width: 6, height: 4 } as const
/** Its largest block, in a card's proportions: a few operators stretched over the whole map would outshine the plan. */
const largestOverviewBlock = { width: 24, height: 8 } as const
export class PlanCanvas {
  private readonly host: PixiCanvasHost
  private world?: Container
  private edges?: Graphics
  private matchedEdges?: Graphics
  private lodEdges?: Graphics
  private cards?: Graphics
  private lodCards?: Graphics
  private lodMatchedCards?: Graphics
  private cardIcons?: Graphics
  private matchedCards?: Graphics
  private matchedIcons?: Graphics
  private overlay?: Graphics
  private labels?: Container
  private overview?: Graphics
  private overviewCamera?: Graphics
  private overviewCells: { x: number; y: number }[]
  private overviewDirty = true
  private minimapState?: MinimapState
  private edgesDirty = true
  private cardsDirty = true
  private lodEdgesDirty = true
  private lodCardsDirty = true
  private matchedDirty = true
  private lodMatchedDirty = true
  private overlayDirty = true
  private lastOverlayLowZoom = false
  private lastOverlayPixel = 1
  private edgeWidths: number[] = []
  private edgeColors: string[] = []
  private edgeAlphas: number[] = []
  private cardWarnings: boolean[] = []
  private cardCostBars: number[] = []
  private operatorCosts: Map<string, OperatorCostInfo> = new Map()
  private statementShares: Map<string, number> = new Map()
  private activeNodes: PlacedNode[] = []
  private readonly textStyle = new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.sm.size, fontWeight: '600' })
  private readonly mutedStyle = new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.sm.size })
  private pool?: LabelPool<Text>
  private readonly fittedLabels = new Map<string, string>()
  private liveRunning = false
  private index: SpatialIndex<PlacedNode>
  private edgeIndex: SpatialIndex<PlacedEdge>
  private placed: Map<string, PlacedNode>
  private edgesByChild: Map<string, PlacedEdge[]>
  private camera: PlanCamera
  // An explicit camera, even one equal to the default, replaces the initial Fit.
  private cameraRequested: boolean
  private sizeChanged = false
  private selected = ''
  private revealAfterMeasure = false
  private readonly pointers = new Map<number, { x: number; y: number; type: string }>()
  private dragMoved = false
  private announced = false
  private hovered?: PlacedNode
  private hoverDelay?: ReturnType<typeof setTimeout>
  private hoverExit?: ReturnType<typeof setTimeout>
  private matchedIds?: ReadonlySet<string>
  private zoomInteractive = false
  private zoomSettleTimer?: ReturnType<typeof setTimeout>
  constructor(private readonly options: CanvasOptions) {
    this.matchedIds = options.matchedIds
    this.index = new SpatialIndex(options.layout.nodes)
    this.placed = new Map(options.layout.nodes.map(node => [node.id, node]))
    this.edgeIndex = new SpatialIndex(options.layout.edges)
    this.edgesByChild = this.groupEdgesByChild(options.layout.edges)
    this.overviewCells = this.buildOverview(options.layout)
    this.operatorCosts = allOperatorCosts(options.statements)
    this.statementShares = batchStatementCostShares(options.statements)
    this.activeNodes = this.collectActiveNodes()
    this.camera = options.camera ?? { x: 0, y: 0, scale: 1 }
    this.cameraRequested = !!options.camera
    options.root.addEventListener('wheel', this.wheel, { passive: false })
    options.root.addEventListener('pointerdown', this.down)
    options.root.addEventListener('pointermove', this.move)
    options.root.addEventListener('pointerleave', this.leaveHover)
    options.root.addEventListener('pointerup', this.up)
    options.root.addEventListener('pointercancel', this.cancelDrag)
    options.root.addEventListener('lostpointercapture', this.cancelDrag)
    this.host = new PixiCanvasHost({
      root: options.root,
      onReady: app => {
        this.world = new Container()
        this.edges = new Graphics()
        this.matchedEdges = new Graphics()
        this.lodEdges = new Graphics()
        this.cards = new Graphics()
        this.lodCards = new Graphics()
        this.lodMatchedCards = new Graphics()
        this.cardIcons = new Graphics()
        this.matchedCards = new Graphics()
        this.matchedIcons = new Graphics()
        this.overlay = new Graphics()
        this.labels = new Container()
        this.overview = new Graphics()
        this.overviewCamera = new Graphics()
        this.pool = createCrispLabelPool(this.labels, this.textStyle)
        this.edgesDirty = this.cardsDirty = this.lodEdgesDirty = this.lodCardsDirty = this.matchedDirty = this.lodMatchedDirty = this.overlayDirty = this.overviewDirty = true
        this.lastOverlayLowZoom = false
        this.edgeWidths = []; this.edgeColors = []; this.edgeAlphas = []; this.cardWarnings = []; this.cardCostBars = []
        this.world.addChild(
          this.edges, this.matchedEdges, this.lodEdges,
          this.cards, this.cardIcons, this.matchedCards, this.matchedIcons,
          this.lodCards, this.lodMatchedCards, this.overlay, this.labels
        )
        app.stage.addChild(this.world)
        app.stage.addChild(this.overview, this.overviewCamera)
      },
      onRelease: () => {
        this.pool?.dispose()
        this.pool = undefined
        this.world = undefined
        this.edges = undefined
        this.matchedEdges = undefined
        this.lodEdges = undefined
        this.cards = undefined
        this.lodCards = undefined
        this.lodMatchedCards = undefined
        this.cardIcons = undefined
        this.matchedCards = undefined
        this.matchedIcons = undefined
        this.overlay = undefined
        this.labels = undefined
        this.overview = undefined
        this.overviewCamera = undefined
      },
      onBeforeResize: (width, height) => {
        this.dismissHover()
        this.sizeChanged = width !== this.width || height !== this.height
        if (!this.sizeChanged || this.camera.fitted !== undefined) return
        const camera = resizeCamera(this.camera, this.host, width, height)
        if (camera === this.camera) return
        this.camera = camera
        this.options.cameraChanged({ ...camera }, true)
      },
      onResize: (width, height) => {
        if (width <= 1 || height <= 1) return
        if (this.sizeChanged && this.camera.fitted !== undefined) { this.refit(); this.host.requestRehydrate() }
        // A choice from the outline can reach us before Pixi has measured the graph.
        if (this.revealAfterMeasure) {
          this.cameraRequested = true
          this.select(this.selected, true)
        }
      },
      onInitialized: () => { if (!this.cameraRequested) { this.fitOpening(); this.host.requestRehydrate() } },
      onSuspend: () => { this.dismissHover(); this.clearInteractiveZoom() },
      onDraw: () => this.draw(),
      onFailed: () => this.options.failed()
    })
    if (this.activeNodes.length > 0) this.host.setLiveTelemetry(true)
  }
  private get app() { return this.host.app }
  private get width(): number { return this.host.width }
  private get height(): number { return this.host.height }
  private get hasMinimapRoom(): boolean { return this.width >= minimapRoom.width && this.height >= minimapRoom.height }
  private get minimapPlace(): Rect {
    const { width, height, margin } = minimapSize
    return { x: this.width - width - margin, y: this.height - height - margin, width, height }
  }
  private overviewState(area: Rect): MinimapState {
    const plan = this.options.layout.bounds
    const whole = plan.x >= area.x && plan.y >= area.y && plan.x + plan.width <= area.x + area.width && plan.y + plan.height <= area.y + area.height
    return !this.hasMinimapRoom ? 'small' : whole && !this.options.minimapInUse?.() ? 'whole' : 'shown'
  }
  resize(): void { this.host.resize() }
  private invalidate(): void { this.host.invalidate() }
  setLiveTelemetry(active: boolean): void {
    this.liveRunning = active
    this.host.setLiveTelemetry(this.liveRunning || this.activeNodes.length > 0)
  }
  /** Public camera hook for linked viewers. Values are copied and invalid cameras are ignored. */
  setCamera(camera: PlanCamera, notify = true): void {
    if (this.moveCamera(camera, notify)) {
      this.cameraRequested = true
      this.revealAfterMeasure = false
      this.host.requestRehydrate()
    }
  }
  /** The first measurement recomputes the fit. An explicit camera or a queued operator reveal takes precedence. */
  private moveCamera(camera: PlanCamera, notify = true, resized?: true): boolean {
    if (![camera.x, camera.y, camera.scale].every(Number.isFinite) || camera.scale <= 0) return false
    if (this.camera.x === camera.x && this.camera.y === camera.y && this.camera.linkedY === camera.linkedY && this.camera.scale === camera.scale && sameFit(this.camera.fitted, camera.fitted)) return true
    this.dismissHover()
    this.camera = { ...camera, scale: Math.max(0.00001, Math.min(3, camera.scale)) }
    if (notify) { if (resized) this.options.cameraChanged({ ...this.camera }, resized); else this.options.cameraChanged({ ...this.camera }) }
    this.invalidate()
    return true
  }
  getCamera(): PlanCamera { return { ...this.camera } }
  /** Apply a linked viewer's camera without echoing it back to the host or fitting over it during initialization. */
  restoreCamera(camera: PlanCamera): void {
    if (Number.isFinite(camera.scale) && camera.scale > 0 && camera.scale !== this.camera.scale) this.markInteractiveZoom()
    this.setCamera(camera, false)
  }
  setFilter(matchedIds?: ReadonlySet<string>): void {
    if (sameFilter(this.matchedIds, matchedIds)) return
    this.matchedIds = matchedIds
    // Base layers dim via container alpha in O(1); only the matched overlay rebuilds for matchedIds.
    this.matchedDirty = this.lodMatchedDirty = true
    this.invalidate()
  }
  private markInteractiveZoom(): void {
    this.zoomInteractive = true
    clearTimeout(this.zoomSettleTimer)
    this.zoomSettleTimer = setTimeout(() => {
      this.zoomSettleTimer = undefined
      if (!this.zoomInteractive) return
      this.zoomInteractive = false
      this.invalidate()
    }, zoomSettleMs)
  }
  private clearInteractiveZoom(): void {
    clearTimeout(this.zoomSettleTimer)
    this.zoomSettleTimer = undefined
    this.zoomInteractive = false
  }
  private isDimmed(id: string | undefined): boolean { return this.matchedIds !== undefined && (!id || !this.matchedIds.has(id)) }
  /** Leaves out `fitted`: once moved by hand, the plan is no longer fitted again when its pane is resized. */
  pan(x: number, y: number): void { this.setCamera({ x: this.camera.x + x, y: this.camera.y + y, scale: this.camera.scale }) }
  navigateMinimap(x: number, y: number): void {
    const bounds = this.options.layout.bounds
    const worldX = bounds.x + Math.max(0, Math.min(1, x / minimapSize.width)) * bounds.width
    const worldY = bounds.y + Math.max(0, Math.min(1, y / minimapSize.height)) * bounds.height
    this.moveCamera({ scale: this.camera.scale, x: this.width / 2 - worldX * this.camera.scale, y: this.height / 2 - worldY * this.camera.scale })
  }
  preferences(minimap: boolean, flow: boolean, collapsed: ReadonlySet<string>): void {
    const flowChanged = Boolean(this.options.rowFlow) !== Boolean(flow)
    this.options.minimap = minimap
    this.options.rowFlow = flow
    this.options.collapsed = collapsed
    if (flowChanged) {
      this.edgesDirty = true
      this.matchedDirty = true
      this.edgeWidths = []
    }
    this.invalidate()
  }
  fit(statement?: number, resized?: true): void {
    this.fitTo(statement, resized)
    this.host.requestRehydrate()
  }
  private fitTo(statement?: number, resized?: true): void {
    const entry = statement === undefined ? undefined : this.options.statements[statement], bounds = statement === undefined ? undefined : this.options.layout.statements[statement]
    let camera = bounds ? fitStatement(bounds, this.width, this.height) : fit(this.options.layout.bounds, this.width, this.height)
    if (bounds && this.options.minimap && this.overviewState(viewport(camera, this.width, this.height)) === 'shown') {
      const map = this.minimapPlace, { x, y, scale } = camera
      if (intersects(map, { x: x + bounds.x * scale, y: y + bounds.y * scale, width: bounds.width * scale, height: bounds.height * scale }))
        camera = fitStatement(bounds, map.x, this.height)
    }
    this.moveCamera({ ...camera, fitted: entry && bounds ? { id: entry.id, text: entry.text } : 'batch' }, true, resized)
  }
  private fitOpening(resized?: true): void {
    const map = this.options.minimap && this.hasMinimapRoom ? this.minimapPlace : undefined
    this.moveCamera({ ...openingFit(this.options.layout.bounds, this.options.openingTarget?.(), this.width, this.height, map), fitted: 'opening' }, true, resized)
  }
  /** The host has another target to open on: a plan still as it opened goes there. */
  openingTargetChanged(): void {
    if (this.camera.fitted === 'opening') this.openAgain()
  }
  /** As if it had just opened, also where the camera came from a linked viewer. */
  openAgain(): void {
    if (this.width > 1 && this.height > 1) this.fitOpening(true)
  }
  /** A live plan or an edited document can put the fitted statement elsewhere, also while no canvas shows it. When it is gone, the whole batch is what is left to fit. */
  private refit(): void {
    if (this.camera.fitted === 'opening') { this.fitOpening(true); return }
    const { fitted } = this.camera, statement = typeof fitted === 'object' ? fittedIndex(fitted, this.options.statements) : -1
    this.fitTo(statement < 0 ? undefined : statement, true)
  }
  zoom(factor: number): void {
    this.moveCamera(zoomAt(this.camera, this.width / 2, this.height / 2, factor))
    this.host.requestRehydrate()
  }
  actualSize(): void { this.zoom(1 / this.camera.scale) }
  select(id: string, reveal = false): void {
    if (this.selected !== id) {
      this.selected = id
      this.overlayDirty = true
    }
    const node = this.placed.get(id)
    this.revealAfterMeasure = reveal && !!node && (this.width <= 1 || this.height <= 1)
    if (reveal && node && !this.revealAfterMeasure) {
      const map = this.options.minimap && this.hasMinimapRoom && (this.camera.scale < namedOperatorScale ||
        this.overviewState(viewport(this.camera, this.width, this.height)) === 'shown') ? this.minimapPlace : undefined
      this.moveCamera(revealOperator(this.camera, node, this.width, this.height, map))
    }
    this.invalidate()
  }
  colors(colors: CanvasColors): void {
    if (sameColors(this.options.colors, colors)) return
    this.options.colors = colors
    this.edgesDirty = this.cardsDirty = this.lodEdgesDirty = this.lodCardsDirty = this.matchedDirty = this.lodMatchedDirty = this.overlayDirty = this.overviewDirty = true
    this.invalidate()
  }
  update(statements: readonly PlanStatement[]): void {
    this.options.statements = statements
    this.operatorCosts = allOperatorCosts(statements)
    this.statementShares = batchStatementCostShares(statements)
    const colors = this.options.colors
    if (!this.edgesDirty) {
      const edges = this.options.layout.edges
      if (this.edgeWidths.length !== edges.length) {
        this.edgesDirty = true
      } else {
        for (let i = 0; i < edges.length; i++) {
          const edge = edges[i]
          const style = this.edgeStyle(edge, colors)
          if (style.width !== this.edgeWidths[i] || style.color !== this.edgeColors[i] || style.alpha !== this.edgeAlphas[i]) {
            this.edgesDirty = true
            break
          }
        }
      }
    }
    if (!this.cardsDirty) {
      const nodes = this.options.layout.nodes
      if (this.cardWarnings.length !== nodes.length || this.cardCostBars.length !== nodes.length) {
        this.cardsDirty = true
      } else {
        for (let i = 0; i < nodes.length; i++) {
          const placed = nodes[i]
          const node = this.options.statements[placed.statement]?.nodes[placed.index]
          const hasWarning = (node?.warnings.length ?? 0) > 0
          const costBar = node ? Math.round(this.operatorCosts.get(node.id)?.statementPct ?? -1) : -1
          if (hasWarning !== this.cardWarnings[i] || costBar !== this.cardCostBars[i]) {
            this.cardsDirty = true
            break
          }
        }
      }
    }
    if (this.edgesDirty || this.cardsDirty) this.matchedDirty = true
    const nextActive = this.collectActiveNodes()
    if (nextActive.length !== this.activeNodes.length || nextActive.some((node, i) => node !== this.activeNodes[i])) {
      this.activeNodes = nextActive
      this.overlayDirty = true
      this.host.setLiveTelemetry(this.liveRunning || this.activeNodes.length > 0)
    }
    this.invalidate()
  }
  /** Swaps layout and statements in place, preserving the WebGL context and selection. A fitted plan is fitted again; a camera moved by hand stays. */
  setLayout(layout: PlanLayout, statements: readonly PlanStatement[]): void {
    this.options.layout = layout
    this.options.statements = statements
    this.index = new SpatialIndex(layout.nodes)
    this.placed = new Map(layout.nodes.map(node => [node.id, node]))
    this.edgeIndex = new SpatialIndex(layout.edges)
    this.edgesByChild = this.groupEdgesByChild(layout.edges)
    this.overviewCells = this.buildOverview(layout)
    this.operatorCosts = allOperatorCosts(statements)
    this.statementShares = batchStatementCostShares(statements)
    this.activeNodes = this.collectActiveNodes()
    this.edgesDirty = this.cardsDirty = this.lodEdgesDirty = this.lodCardsDirty = this.matchedDirty = this.lodMatchedDirty = this.overlayDirty = this.overviewDirty = true
    this.edgeWidths = []; this.edgeColors = []; this.edgeAlphas = []; this.cardWarnings = []; this.cardCostBars = []
    if (this.hovered) {
      const next = this.placed.get(this.hovered.id)
      if (next && next.x === this.hovered.x && next.y === this.hovered.y && next.width === this.hovered.width && next.height === this.hovered.height) this.hovered = next
      else this.dismissHover()
    }
    if (this.camera.fitted !== undefined && this.width > 1 && this.height > 1) this.refit()
    this.invalidate()
  }
  private buildOverview(layout: PlanLayout): { x: number; y: number }[] {
    const bounds = layout.bounds, cells = new Map<number, { x: number; y: number }>()
    // At most 80 × 48 cells. Counter frames never rebuild the overview.
    for (const node of layout.nodes) {
      const x = Math.min(79, Math.floor((node.x - bounds.x) / bounds.width * 80)), y = Math.min(47, Math.floor((node.y - bounds.y) / bounds.height * 48))
      cells.set(y * 80 + x, { x: x * 2, y: y * 2 })
    }
    return [...cells.values()]
  }
  private wheel = (event: WheelEvent) => {
    event.preventDefault()
    const bounds = this.options.root.getBoundingClientRect()
    const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.height : 1
    if (event.ctrlKey || event.metaKey) {
      if (event.deltaY !== 0) this.markInteractiveZoom()
      this.setCamera(zoomAt(this.camera, event.clientX - bounds.left, event.clientY - bounds.top, Math.exp(-event.deltaY * multiplier * 0.005)))
    } else this.pan(-(event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX) * multiplier, -(event.shiftKey ? 0 : event.deltaY) * multiplier)
  }
  private down = (event: PointerEvent) => {
    if (event.button !== 0 && event.button !== 1) return
    const first = this.pointers.values().next().value
    if (this.pointers.size === 2 || first && (first.type !== 'touch' || event.pointerType !== 'touch')) return
    event.preventDefault()
    this.dismissHover()
    if (!first) this.options.root.focus({ preventScroll: true })
    this.dragMoved = !!first
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType })
    this.options.root.setPointerCapture(event.pointerId)
  }
  private move = (event: PointerEvent) => {
    const pointer = this.pointers.get(event.pointerId)
    if (!pointer) {
      if (!this.pointers.size && this.host.ready && this.host.visible && !event.buttons && event.pointerType !== 'touch') this.hoverNode(this.hit(event))
      return
    }
    const x = event.clientX, y = event.clientY
    const dx = x - pointer.x, dy = y - pointer.y
    if (this.pointers.size === 2) {
      const [first, second] = this.pointers.values()
      const other = first === pointer ? second : first
      const bounds = this.options.root.getBoundingClientRect()
      const before = Math.max(1, Math.hypot(pointer.x - other.x, pointer.y - other.y))
      const after = Math.max(1, Math.hypot(x - other.x, y - other.y))
      // Keep the world point under the fingers' midpoint as the gesture pans and scales.
      const camera = zoomAt(this.camera, (pointer.x + other.x) / 2 - bounds.left, (pointer.y + other.y) / 2 - bounds.top, after / before)
      if (after !== before) this.markInteractiveZoom()
      this.setCamera({ scale: camera.scale, x: camera.x + dx / 2, y: camera.y + dy / 2 })
    } else {
      if (Math.abs(dx) + Math.abs(dy) > 2) this.dragMoved = true
      if (this.dragMoved) this.pan(dx, dy)
    }
    pointer.x = x
    pointer.y = y
  }
  private up = (event: PointerEvent) => {
    if (!this.pointers.delete(event.pointerId)) return
    if (this.options.root.hasPointerCapture(event.pointerId)) this.options.root.releasePointerCapture(event.pointerId)
    if (this.dragMoved) return
    const node = this.hit(event)
    if (node) this.options.select(node.id)
  }
  private cancelDrag = (event: PointerEvent) => { this.pointers.delete(event.pointerId) }
  private hit(event: PointerEvent): PlacedNode | undefined {
    const rect = this.options.root.getBoundingClientRect()
    const x = (event.clientX - rect.left - this.camera.x) / this.camera.scale
    const y = (event.clientY - rect.top - this.camera.y) / this.camera.scale
    return this.index.query({ x, y, width: 0, height: 0 }).at(-1)
  }
  private hoverNode(node: PlacedNode | undefined): void {
    if (!node) { this.leaveHover(); return }
    this.holdHover()
    if (this.hovered === node) return
    this.dismissHover()
    this.hovered = node
    this.overlayDirty = true
    this.options.root.toggleAttribute('data-operator-hover', true)
    this.invalidate()
    this.hoverDelay = setTimeout(() => {
      this.hoverDelay = undefined
      const box = this.options.root.getBoundingClientRect()
      const { x, y, scale } = this.camera
      const left = box.left + x + node.x * scale, top = box.top + y + node.y * scale
      const visibleLeft = Math.max(box.left, left), visibleTop = Math.max(box.top, top)
      this.options.hover({ id: node.id, anchor: {
        x: visibleLeft, y: visibleTop,
        width: Math.max(0, Math.min(box.right, left + node.width * scale) - visibleLeft),
        height: Math.max(0, Math.min(box.bottom, top + node.height * scale) - visibleTop)
      } })
    }, hoverDelayMs)
  }
  /** Give the pointer time to cross the gap from a node to its statistics. */
  leaveHover = () => {
    if (!this.hovered) return
    if (this.hoverDelay !== undefined) { this.dismissHover(); return }
    this.hoverExit ??= setTimeout(this.dismissHover, hoverExitMs)
  }
  holdHover(): void {
    clearTimeout(this.hoverExit)
    this.hoverExit = undefined
  }
  dismissHover = () => {
    this.holdHover()
    clearTimeout(this.hoverDelay)
    this.hoverDelay = undefined
    if (!this.hovered) return
    this.hovered = undefined
    this.overlayDirty = true
    this.options.root.removeAttribute('data-operator-hover')
    this.options.hover(undefined)
    this.invalidate()
  }
  private fitLabel(text: string, width: number, style: TextStyle, keepEnd = false): string {
    const key = `${style.fontWeight}:${width}:${keepEnd}:${text}`
    const cached = this.fittedLabels.get(key)
    if (cached !== undefined) return cached
    let fitted = text.replace(/\s+/g, ' ').trim()
    if (CanvasTextMetrics.measureText(fitted, style).width > width) {
      const characters = Array.from(fitted)
      const shortened = (length: number) => keepEnd ? '…' + characters.slice(characters.length - length).join('') : characters.slice(0, length).join('') + '…'
      let low = 0, high = characters.length - 1
      while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (CanvasTextMetrics.measureText(shortened(middle), style).width <= width) low = middle
        else high = middle - 1
      }
      fitted = shortened(low)
    }
    if (this.fittedLabels.size >= 2048) this.fittedLabels.delete(this.fittedLabels.keys().next().value!)
    this.fittedLabels.set(key, fitted)
    return fitted
  }
  private collectActiveNodes(): PlacedNode[] {
    const active: PlacedNode[] = []
    for (const placed of this.options.layout.nodes) {
      if (this.options.statements[placed.statement]?.nodes[placed.index]?.liveActivity) active.push(placed)
    }
    return active
  }
  private groupEdgesByChild(edges: readonly PlacedEdge[]): Map<string, PlacedEdge[]> {
    const map = new Map<string, PlacedEdge[]>()
    for (const edge of edges) {
      if (!edge.childId) continue
      let bucket = map.get(edge.childId)
      if (!bucket) map.set(edge.childId, bucket = [])
      bucket.push(edge)
    }
    return map
  }
  private edgeStyle(edge: PlacedEdge, colors: CanvasColors): { color: string; width: number; alpha: number } {
    const node = edge.statement === undefined || edge.index === undefined ? undefined : this.options.statements[edge.statement]?.nodes[edge.index]
    const partial = (this.options.statements[edge.statement!] as { partial?: boolean } | undefined)?.partial
    const flow = node ? rowFlowMetrics(node, partial) : undefined
    return {
      color: flow?.kind === 'partial' ? colors.warning : colors.muted,
      width: this.options.rowFlow ? quantizeEdgeWidth(flow?.width ?? 1.5) : 1.5,
      alpha: flow?.kind === 'estimated' ? 0.65 : 1
    }
  }
  /** Draws edges batched by stroke style so Pixi emits one stroke call per unique (color, width, alpha) bucket. */
  private drawBatchedEdges(target: Graphics, edges: readonly PlacedEdge[], colors: CanvasColors, recordStyles: boolean): void {
    target.clear()
    if (recordStyles) {
      this.edgeWidths = new Array(edges.length)
      this.edgeColors = new Array(edges.length)
      this.edgeAlphas = new Array(edges.length)
    }
    const lineBuckets = new Map<string, { color: string; width: number; alpha: number; list: PlacedEdge[] }>()
    const arrowBuckets = new Map<string, { color: string; alpha: number; list: PlacedEdge[] }>()
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i], style = this.edgeStyle(edge, colors)
      if (recordStyles) {
        this.edgeWidths[i] = style.width
        this.edgeColors[i] = style.color
        this.edgeAlphas[i] = style.alpha
      }
      if (!edge.points[0] || !edge.points[1]) continue
      const lineKey = `${style.color}|${style.width}|${style.alpha}`
      let lineBucket = lineBuckets.get(lineKey)
      if (!lineBucket) lineBuckets.set(lineKey, lineBucket = { color: style.color, width: style.width, alpha: style.alpha, list: [] })
      lineBucket.list.push(edge)
      const arrowKey = `${style.color}|${style.alpha}`
      let arrowBucket = arrowBuckets.get(arrowKey)
      if (!arrowBucket) arrowBuckets.set(arrowKey, arrowBucket = { color: style.color, alpha: style.alpha, list: [] })
      arrowBucket.list.push(edge)
    }
    for (const bucket of lineBuckets.values()) {
      for (const edge of bucket.list) {
        const start = edge.points[0]
        target.moveTo(start.x, start.y)
        for (let p = 1; p < edge.points.length; p++) target.lineTo(edge.points[p].x, edge.points[p].y)
      }
      target.stroke({ color: bucket.color, width: bucket.width, alpha: bucket.alpha })
    }
    for (const bucket of arrowBuckets.values()) {
      for (const edge of bucket.list) {
        const start = edge.points[0], next = edge.points[1]
        const angle = Math.atan2(next.y - start.y, next.x - start.x), dx = Math.cos(angle), dy = Math.sin(angle)
        target.moveTo(start.x + dx * 6 - dy * 4, start.y + dy * 6 + dx * 4).lineTo(start.x, start.y)
          .lineTo(start.x + dx * 6 + dy * 4, start.y + dy * 6 - dx * 4)
      }
      target.stroke({ color: bucket.color, width: 1.5, alpha: bucket.alpha })
    }
  }
  private rebuildEdges(colors: CanvasColors): void {
    if (!this.edges) return
    this.drawBatchedEdges(this.edges, this.options.layout.edges, colors, true)
    this.edgesDirty = false
  }
  private drawIcon(target: Graphics, icon: SvgIconId, x: number, y: number, color: string): void {
    target.context.save().translate(x, y).path(iconPaths.get(icon)!).stroke({ color, width: iconStroke, alpha: 1 }).restore()
  }
  private rebuildCards(colors: CanvasColors): void {
    if (!this.cards || !this.cardIcons) return
    this.cards.clear()
    this.cardIcons.clear()
    if (this.options.layout.statements.length > 0) {
      for (const section of this.options.layout.statements) this.cards.rect(section.x, section.y, section.width, section.height)
      this.cards.stroke({ color: colors.border, width: 1 })
    }
    const nodes = this.options.layout.nodes
    this.cardWarnings = new Array(nodes.length)
    this.cardCostBars = new Array(nodes.length)
    const normalCards: PlacedNode[] = []
    const warningCards: PlacedNode[] = []
    const costBars: { x: number; y: number; width: number }[] = []
    for (let i = 0; i < nodes.length; i++) {
      const placed = nodes[i]
      const node = this.options.statements[placed.statement]?.nodes[placed.index]
      if (!node) { this.cardWarnings[i] = false; this.cardCostBars[i] = -1; continue }
      const hasWarning = node.warnings.length > 0
      const pct = this.operatorCosts.get(node.id)?.statementPct
      const costBar = pct !== undefined ? Math.round(pct) : -1
      this.cardWarnings[i] = hasWarning
      this.cardCostBars[i] = costBar
      if (hasWarning) warningCards.push(placed)
      else normalCards.push(placed)
      if (costBar > 0) {
        costBars.push({ x: placed.x + 4, y: placed.y + placed.height - 3, width: Math.max(2, Math.round((placed.width - 8) * Math.min(100, costBar) / 100)) })
      }
      this.drawIcon(this.cardIcons, operatorIcon(node.physicalOp, node.logicalOp), placed.x + 8, placed.y + 7, colors.text)
      if (hasWarning) this.drawIcon(this.cardIcons, 'plan-warning', placed.x + placed.width - 24, placed.y + 7, colors.warning)
    }
    if (normalCards.length > 0 || warningCards.length > 0) {
      for (const placed of normalCards) this.cards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      for (const placed of warningCards) this.cards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      this.cards.fill({ color: colors.card, alpha: 1 })
    }
    if (normalCards.length > 0) {
      for (const placed of normalCards) this.cards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      this.cards.stroke({ color: colors.border, width: 1 })
    }
    if (warningCards.length > 0) {
      for (const placed of warningCards) this.cards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      this.cards.stroke({ color: colors.warning, width: 1 })
    }
    if (costBars.length > 0) {
      for (const bar of costBars) this.cards.rect(bar.x, bar.y, bar.width, 2)
      this.cards.fill({ color: colors.accent, alpha: 0.55 })
    }
    this.cardsDirty = false
  }
  /** Rebuilds only the matched overlay layers in O(|matchedIds|) without touching base layers. */
  private rebuildMatched(colors: CanvasColors): void {
    if (!this.matchedEdges || !this.matchedCards || !this.matchedIcons) return
    this.matchedEdges.clear()
    this.matchedCards.clear()
    this.matchedIcons.clear()
    const matchedIds = this.matchedIds
    if (!matchedIds || matchedIds.size === 0) {
      this.matchedDirty = false
      return
    }
    const edges: PlacedEdge[] = []
    const accentCards: PlacedNode[] = []
    const warningCards: PlacedNode[] = []
    const costBars: { x: number; y: number; width: number }[] = []
    for (const id of matchedIds) {
      const childEdges = this.edgesByChild.get(id)
      if (childEdges) for (const edge of childEdges) edges.push(edge)
      const placed = this.placed.get(id)
      if (!placed) continue
      const node = this.options.statements[placed.statement]?.nodes[placed.index]
      if (!node) continue
      if (node.warnings.length > 0) warningCards.push(placed)
      else accentCards.push(placed)
      const pct = this.operatorCosts.get(node.id)?.statementPct
      const costBar = pct !== undefined ? Math.round(pct) : -1
      if (costBar > 0) {
        costBars.push({ x: placed.x + 4, y: placed.y + placed.height - 3, width: Math.max(2, Math.round((placed.width - 8) * Math.min(100, costBar) / 100)) })
      }
      this.drawIcon(this.matchedIcons, operatorIcon(node.physicalOp, node.logicalOp), placed.x + 8, placed.y + 7, colors.text)
      if (node.warnings.length > 0) this.drawIcon(this.matchedIcons, 'plan-warning', placed.x + placed.width - 24, placed.y + 7, colors.warning)
    }
    if (edges.length > 0) this.drawBatchedEdges(this.matchedEdges, edges, colors, false)
    if (accentCards.length > 0 || warningCards.length > 0) {
      // Opaque card fill covers the dimmed base card + icon underneath, followed by the subtle accent tint.
      for (const placed of accentCards) this.matchedCards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      for (const placed of warningCards) this.matchedCards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      this.matchedCards.fill({ color: colors.card, alpha: 1 })
      for (const placed of accentCards) this.matchedCards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      for (const placed of warningCards) this.matchedCards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      this.matchedCards.fill({ color: colors.accent, alpha: 0.12 })
    }
    if (accentCards.length > 0) {
      for (const placed of accentCards) this.matchedCards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      this.matchedCards.stroke({ color: colors.accent, width: 1.5 })
    }
    if (warningCards.length > 0) {
      for (const placed of warningCards) this.matchedCards.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px)
      this.matchedCards.stroke({ color: colors.warning, width: 1.5 })
    }
    if (costBars.length > 0) {
      for (const bar of costBars) this.matchedCards.rect(bar.x, bar.y, bar.width, 2)
      this.matchedCards.fill({ color: colors.accent, alpha: 0.55 })
    }
    this.matchedDirty = false
  }
  private rebuildLodEdges(colors: CanvasColors): void {
    if (!this.lodEdges) return
    this.lodEdges.clear()
    let drawn = false
    for (const edge of this.options.layout.edges) {
      const start = edge.points[0]
      if (!start || edge.points.length < 2) continue
      this.lodEdges.moveTo(start.x, start.y)
      for (let p = 1; p < edge.points.length; p++) this.lodEdges.lineTo(edge.points[p].x, edge.points[p].y)
      drawn = true
    }
    if (drawn) this.lodEdges.stroke({ color: colors.muted, width: 1.5, alpha: 1 })
    this.lodEdgesDirty = false
  }
  private rebuildLodCards(colors: CanvasColors): void {
    if (!this.lodCards) return
    this.lodCards.clear()
    if (this.options.layout.statements.length) {
      for (const section of this.options.layout.statements) this.lodCards.rect(section.x, section.y, section.width, section.height)
      this.lodCards.stroke({ color: colors.border, width: 1 })
    }
    if (this.options.layout.nodes.length) {
      for (const placed of this.options.layout.nodes) this.lodCards.rect(placed.x, placed.y, placed.width, placed.height)
      this.lodCards.fill(colors.card)
    }
    this.lodCardsDirty = false
  }
  private rebuildLodMatchedCards(colors: CanvasColors): void {
    if (!this.lodMatchedCards) return
    this.lodMatchedCards.clear()
    const matchedIds = this.matchedIds
    if (matchedIds && matchedIds.size > 0) {
      let drawn = false
      for (const id of matchedIds) {
        const placed = this.placed.get(id)
        if (!placed) continue
        this.lodMatchedCards.rect(placed.x, placed.y, placed.width, placed.height)
        drawn = true
      }
      if (drawn) this.lodMatchedCards.fill({ color: colors.accent, alpha: 0.85 })
    }
    this.lodMatchedDirty = false
  }
  private rebuildOverlay(colors: CanvasColors, lowZoom: boolean, pixel: number): void {
    if (!this.overlay) return
    this.overlay.clear()
    const highlighted = new Set<PlacedNode>()
    if (this.selected) {
      const selected = this.placed.get(this.selected)
      if (selected) highlighted.add(selected)
    }
    for (const node of this.activeNodes) highlighted.add(node)
    // Around the card, whose own border keeps the warning color.
    const outline = (placed: PlacedNode, gap: number, stroke: { color: string; width: number }) => {
      const inset = gap * pixel, x = placed.x - inset, y = placed.y - inset, width = placed.width + 2 * inset, height = placed.height + 2 * inset
      if (lowZoom) this.overlay!.rect(x, y, width, height)
      else this.overlay!.roundRect(x, y, width, height, radii.sm.px + inset)
      this.overlay!.stroke({ color: stroke.color, width: stroke.width * pixel })
    }
    for (const placed of highlighted) outline(placed, 1.5, { color: colors.accent, width: 2 })
    if (this.hovered && !highlighted.has(this.hovered)) outline(this.hovered, 1, { color: colors.muted, width: 1 })
    this.overlayDirty = false
    this.lastOverlayLowZoom = lowZoom; this.lastOverlayPixel = pixel
  }
  private draw(): void {
    const app = this.app
    if (!this.host.ready || !app || !this.world || !this.pool || !this.edges || !this.matchedEdges || !this.lodEdges || !this.cards || !this.cardIcons || !this.matchedCards || !this.matchedIcons || !this.lodCards || !this.lodMatchedCards || !this.overview || !this.overviewCamera) return
    const colors = this.options.colors, area = viewport(this.camera, this.width, this.height)
    const lowZoom = this.camera.scale < lowZoomThreshold
    // Pixi's automatic text resolution follows the renderer, not the parent transform.
    // Quantize to coarse buckets during active interactive zoom so gestures reuse cached textures,
    // then rasterize at the exact displayed size once zoom settles so text stays crisp.
    const textResolution = this.zoomInteractive
      ? quantizeTextResolution(app.renderer.resolution, this.camera.scale)
      : computeTextResolution(app.renderer.resolution, this.camera.scale)
    if (this.textStyle.fill !== colors.text) this.textStyle.fill = colors.text
    if (this.mutedStyle.fill !== colors.muted) this.mutedStyle.fill = colors.muted
    snapWorldPosition(this.world, this.camera, app.renderer.resolution)
    const filtering = this.matchedIds !== undefined
    const baseAlpha = filtering ? dimmedGraphicAlpha : 1
    this.edges.alpha = baseAlpha
    this.cards.alpha = baseAlpha
    this.cardIcons.alpha = filtering ? dimmedAlpha : 1
    this.lodEdges.alpha = baseAlpha
    this.lodCards.alpha = baseAlpha
    this.edges.visible = !lowZoom
    this.matchedEdges.visible = !lowZoom && filtering
    this.cards.visible = !lowZoom
    this.cardIcons.visible = !lowZoom && this.camera.scale >= namedOperatorScale
    this.matchedCards.visible = !lowZoom && filtering
    this.matchedIcons.visible = !lowZoom && filtering && this.camera.scale >= namedOperatorScale
    this.lodEdges.visible = lowZoom
    this.lodCards.visible = lowZoom
    this.lodMatchedCards.visible = lowZoom && filtering
    if (lowZoom) {
      if (this.lodEdgesDirty) this.rebuildLodEdges(colors)
      if (this.lodCardsDirty) this.rebuildLodCards(colors)
      if (filtering && this.lodMatchedDirty) this.rebuildLodMatchedCards(colors)
    } else {
      if (this.edgesDirty) this.rebuildEdges(colors)
      if (this.cardsDirty) this.rebuildCards(colors)
      if (filtering && this.matchedDirty) this.rebuildMatched(colors)
    }
    // Outlines keep their screen size below 100%, where a thinner one would fall on the card's own border. Under the low-zoom limit they shrink with the cards.
    const pixel = 1 / Math.max(lowZoomThreshold, Math.min(1, this.camera.scale))
    if (this.overlayDirty || this.lastOverlayLowZoom !== lowZoom || this.lastOverlayPixel !== pixel) this.rebuildOverlay(colors, lowZoom, pixel)
    const pool = this.pool
    pool.begin()
    const label = (key: string, text: string, x: number, y: number, muted = false, alpha = 1) => {
      placeCrispLabel(pool.get(key), text, x, y, muted ? this.mutedStyle : this.textStyle, textResolution, 0, undefined, alpha)
    }
    if (this.camera.scale >= 0.3) {
      for (const section of this.options.layout.statements) {
        if (!intersects(section, area)) continue
        const statement = this.options.statements[section.index]
        if (!statement) continue
        const share = this.statementShares.get(statement.id)
        const sharePart = share !== undefined ? (section.width >= 280 ? ` · Est. ${formatCostPercent(share, true)} of batch` : ` · Est. ${formatCostPercent(share, true)}`) : ''
        const warning = statementWarningLabel(statement)
        const heading = `Statement ${section.index + 1}${warning && ' · ' + warning}${sharePart} · ${statement.type} · ${statement.nodes.length} ${statement.nodes.length === 1 ? 'operator' : 'operators'}`
        label('section:' + statement.id, this.fitLabel(heading, section.width - 20, this.mutedStyle), section.x + 10, section.y + 7, true)
      }
    }
    if (this.options.rowFlow && this.camera.scale >= 0.75) {
      // Labels extend above the edge. Broaden only the candidate query, then cull each label itself.
      const edgeArea = { ...area, height: area.height + 18 }
      for (const edge of this.edgeIndex.query(edgeArea)) {
        const node = edge.statement === undefined || edge.index === undefined ? undefined : this.options.statements[edge.statement]?.nodes[edge.index]
        if (!node) continue
        const partial = (this.options.statements[edge.statement!] as { partial?: boolean } | undefined)?.partial
        const end = edge.points.at(-1)
        if (!end) continue
        const bounds = { x: end.x - 108, y: end.y - 18, width: 106, height: typeScale.sm.line }
        const alpha = this.isDimmed(edge.childId) ? dimmedAlpha : 1
        if (intersects(bounds, area)) label('flow:' + edge.childId, this.fitLabel(rowFlow(node, partial).label, bounds.width, this.mutedStyle), bounds.x, bounds.y, true, alpha)
      }
    }
    if (this.camera.scale >= namedOperatorScale) {
      for (const placed of this.index.query(area)) {
        const node = this.options.statements[placed.statement]?.nodes[placed.index]
        if (!node) continue
        const labelWidth = placed.width - 38 - (node.warnings.length ? 20 : 0)
        const alpha = this.isDimmed(placed.id) ? dimmedAlpha : 1
        label(placed.id + ':op', this.fitLabel(node.physicalOp, labelWidth, this.textStyle), placed.x + 30, placed.y + 7, false, alpha)
        if (this.camera.scale >= 0.55) {
          const caption = this.options.collapsed?.has(node.id) ? 'Inputs collapsed' : node.object || rowFlow(node, (this.options.statements[placed.statement] as { partial?: boolean } | undefined)?.partial).label
          if (caption) label(placed.id + ':caption', this.fitLabel(caption, placed.width - 20, this.mutedStyle, !!node.object), placed.x + 10, placed.y + 26, true, alpha)
        }
        if (this.camera.scale >= 0.45) {
          const costPct = this.operatorCosts.get(node.id)?.statementPct
          if (costPct !== undefined) label(placed.id + ':cost', this.fitLabel(`Est. cost: ${formatCostPercent(costPct, true)}`, placed.width - 20, this.mutedStyle), placed.x + 10, placed.y + 44, true, alpha)
        }
      }
    }
    // Text.destroy returns its managed texture to Pixi's global idle pool. Release that surplus only when no live contexts remain.
    if (this.pool.end()) clearPixiTexturePoolIfIdle()
    const minimapState = this.overviewState(area)
    const showOverview = !!this.options.minimap && minimapState === 'shown'
    this.overview.visible = this.overviewCamera.visible = showOverview
    if (showOverview) {
      const { x, y, width, height } = this.minimapPlace
      this.overview.position.set(x, y); this.overviewCamera.position.set(x, y)
      if (this.overviewDirty) {
        this.overview.clear().rect(0, 0, width, height).fill(colors.background).stroke({ color: colors.border, width: 1 })
        const { bounds } = this.options.layout, scaleX = width / bounds.width, scaleY = height / bounds.height
        // Blocks shrink in a large plan, down to 2 px, so its layers and rows stay apart as long as they can: neighbors are at least `room` + 1 px apart on the 2 px grid.
        const block = (own: number, gap: number, least: number, most: number) => {
          const room = 2 * Math.floor((own + gap) / 2) - 1
          return Math.min(most, Math.max(2, Math.min(room, Math.max(least, Math.round(own)))))
        }
        const blockWidth = block(card.width * scaleX, card.layerGap * scaleX, overviewBlock.width, largestOverviewBlock.width), blockHeight = block(card.height * scaleY, card.nodeGap * scaleY, overviewBlock.height, largestOverviewBlock.height)
        // A block smaller than its card's place in the map is in the middle of that place.
        const insetX = Math.max(0, Math.round((card.width * scaleX - blockWidth) / 2)), insetY = Math.max(0, Math.round((card.height * scaleY - blockHeight) / 2))
        for (const cell of this.overviewCells) this.overview.rect(Math.max(1, Math.min(width - 1 - blockWidth, cell.x + insetX)), Math.max(1, Math.min(height - 1 - blockHeight, cell.y + insetY)), blockWidth, blockHeight)
        // Opaque, because a block kept off the map's edge can cover part of its neighbor.
        if (this.overviewCells.length) this.overview.fill(colors.overview)
        this.overviewDirty = false
      }
      const bounds = this.options.layout.bounds
      const left = Math.max(0, Math.min(width, (area.x - bounds.x) / bounds.width * width)), top = Math.max(0, Math.min(height, (area.y - bounds.y) / bounds.height * height))
      const right = Math.max(0, Math.min(width, (area.x + area.width - bounds.x) / bounds.width * width)), bottom = Math.max(0, Math.min(height, (area.y + area.height - bounds.y) / bounds.height * height))
      this.overviewCamera.clear()
      // A frame around everything says nothing.
      if (left > 0 || top > 0 || right < width || bottom < height) this.overviewCamera.rect(left, top, Math.max(1, right - left), Math.max(1, bottom - top)).stroke({ color: colors.accent, width: 2 })
    }
    app.render()
    prunePixiTextCache(app)
    if (this.minimapState !== minimapState) { this.minimapState = minimapState; this.options.minimapChanged?.(minimapState) }
    if (!this.announced) { this.announced = true; this.options.drawn?.() }
  }
  dispose(): void {
    this.dismissHover()
    this.clearInteractiveZoom()
    const root = this.options.root
    root.removeEventListener('wheel', this.wheel); root.removeEventListener('pointerdown', this.down); root.removeEventListener('pointermove', this.move)
    root.removeEventListener('pointerup', this.up); root.removeEventListener('pointercancel', this.cancelDrag); root.removeEventListener('lostpointercapture', this.cancelDrag)
    root.removeEventListener('pointerleave', this.leaveHover)
    this.pool?.dispose(); this.fittedLabels.clear()
    this.host.dispose()
    this.textStyle.destroy(); this.mutedStyle.destroy()
  }
}
