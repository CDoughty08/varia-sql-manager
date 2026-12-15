// PixiJS WebGL Stage DAG canvas for BigQuery Query Plans (reuses core/pixi-canvas.ts and plans/geometry.ts).
// Renders stage cards with stacked Wait / Read / Compute / Write phase bars, slot time, row & shuffle metrics,
// and automatic Skew / Shuffle Spill / Wait Contention badges.
import { CanvasTextMetrics, Container, Graphics, Text, TextStyle } from 'pixi.js'
import { formatBytes, formatSlotTime } from '../../../shared/bigquery/cost'
import { formatPlanCount, stageBadges, stagePhaseShares, type BigQueryPlanStage } from '../../../shared/bigquery/plan'
import { composite, contrast, hexColor, opaqueHex } from '../../../shared/theme/color'
import { radii, typeScale } from '../../../shared/theme/metrics'
import type { ColorKey } from '../../../shared/theme/registry'
import { resolveBuiltin } from '../../../shared/theme/resolve'
import {
  PixiCanvasHost,
  createCrispLabelPool,
  placeCrispLabel,
  prunePixiTextCache,
  quantizeTextResolution,
  snapWorldPosition
} from '../core/pixi-canvas'
import { uiFontFamily } from '../fonts'
import { SpatialIndex, fit, intersects, resizeCamera, viewport, zoomAt, type Camera } from '../plans/geometry'
import type { LabelPool } from '../plans/labels'
import type { BigQueryPlanLayout, BigQueryPlanLayoutEdge, BigQueryPlanLayoutNode } from './BigQueryPlanLayout'

export interface BigQueryPlanCanvasColors {
  readonly background: string
  readonly card: string
  readonly headerBg: string
  readonly text: string
  readonly muted: string
  readonly border: string
  readonly accent: string
  readonly edge: string
  readonly edgeActive: string
  readonly phaseTrack: string
  readonly phaseWait: string
  readonly phaseRead: string
  readonly phaseCompute: string
  readonly phaseWrite: string
  readonly badgeSkewBg: string
  readonly badgeSkewFg: string
  readonly badgeSpillBg: string
  readonly badgeSpillFg: string
  readonly badgeWaitBg: string
  readonly badgeWaitFg: string
  readonly gridDot: string
}

/** Derives opaque, contrast-safe stage canvas colours from Varia's active theme palette. */
export function bigQueryPlanCanvasColors(colors: Readonly<Record<string, string>>): BigQueryPlanCanvasColors {
  const defaults = resolveBuiltin('dark').colors
  const pick = (key: ColorKey): string => colors[key] ?? defaults[key]

  const editorBg = hexColor(pick('editor.background'))
  const background = colors['panel.background'] ?? colors['editor.background'] ?? defaults['panel.background']
  const surface = composite(hexColor(background), editorBg)
  const input = colors['input.background'] ?? background
  const hover = colors['list.hoverBackground'] ?? input
  const cardFill = contrast(hexColor(input), surface) < 1.04 ? hover : input
  const card = opaqueHex(composite(hexColor(cardFill), surface))
  const headerBg = opaqueHex(composite(hexColor(colors['panelTitle.background'] ?? hover), surface))
  const phaseTrack = opaqueHex(composite(hexColor(colors['panel.border'] ?? hover), surface))

  const text = pick('foreground')
  const muted = pick('descriptionForeground')
  const border = pick('panel.border')
  const accent = pick('focusBorder')
  const errorFg = pick('errorForeground')
  const warningFg = pick('warningForeground')
  const infoFg = colors.infoForeground ?? pick('charts.blue')

  const badgeSkewBg = opaqueHex(composite(hexColor(colors['statusPill.warningBackground'] ?? colors['banner.warningBackground'] ?? headerBg), surface))
  const badgeSkewFg = colors['statusPill.warningForeground'] ?? warningFg
  const badgeSpillBg = opaqueHex(composite(hexColor(colors['statusPill.criticalBackground'] ?? pick('banner.errorBackground')), surface))
  const badgeSpillFg = colors['statusPill.criticalForeground'] ?? errorFg
  const badgeWaitBg = opaqueHex(composite(hexColor(colors['statusPill.infoBackground'] ?? headerBg), surface))
  const badgeWaitFg = colors['statusPill.infoForeground'] ?? infoFg

  return {
    background,
    card,
    headerBg,
    text,
    muted,
    border,
    accent,
    edge: muted,
    edgeActive: accent,
    phaseTrack,
    phaseWait: pick('charts.orange'),
    phaseRead: pick('charts.blue'),
    phaseCompute: pick('charts.purple'),
    phaseWrite: pick('charts.green'),
    badgeSkewBg,
    badgeSkewFg,
    badgeSpillBg,
    badgeSpillFg,
    badgeWaitBg,
    badgeWaitFg,
    gridDot: pick('charts.canvasDots')
  }
}

export interface BigQueryPlanCanvasOptions {
  readonly root: HTMLElement
  layout: BigQueryPlanLayout
  colors: BigQueryPlanCanvasColors
  selectedId?: string
  select(stageId: string): void
  cameraChanged(camera: Camera): void
  failed(): void
}

export class BigQueryPlanCanvas {
  private readonly host: PixiCanvasHost
  private world?: Container
  private grid?: Graphics
  private edgesGfx?: Graphics
  private cardsGfx?: Graphics
  private labels?: Container
  private pool?: LabelPool<Text>
  private readonly titleStyle = new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.sm.size, fontWeight: '600' })
  private readonly bodyStyle = new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.xs.size })
  private readonly badgeStyle = new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.xs.size, fontWeight: '700' })
  private readonly styleCache = new Map<string, TextStyle>()
  private readonly fittedLabels = new Map<string, string>()
  private readonly measuredWidths = new Map<string, number>()

  private index: SpatialIndex<BigQueryPlanLayoutNode>
  private edgeIndex: SpatialIndex<BigQueryPlanLayoutEdge>
  private byId: Map<string, BigQueryPlanLayoutNode>
  private autoFit = true
  private camera: Camera = { x: 0, y: 0, scale: 1 }
  private selectedId: string
  private hoveredId = ''
  private pointers = new Map<number, { downX: number; downY: number; lastX: number; lastY: number }>()
  private dragMoved = false
  private disposed = false

  constructor(private readonly options: BigQueryPlanCanvasOptions) {
    this.selectedId = options.selectedId ?? ''
    this.index = new SpatialIndex(options.layout.nodes)
    this.edgeIndex = new SpatialIndex(options.layout.edges)
    this.byId = new Map(options.layout.nodes.map(n => [n.id, n]))

    options.root.addEventListener('wheel', this.onWheel, { passive: false })
    options.root.addEventListener('pointerdown', this.onPointerDown)
    options.root.addEventListener('pointermove', this.onPointerMove)
    options.root.addEventListener('pointerup', this.onPointerUp)
    options.root.addEventListener('pointercancel', this.onCancelDrag)
    options.root.addEventListener('lostpointercapture', this.onCancelDrag)
    options.root.addEventListener('pointerleave', this.onPointerLeave)
    options.root.addEventListener('dblclick', this.onDoubleClick)

    this.host = new PixiCanvasHost({
      root: options.root,
      onBeforeResize: (width, height) => { this.camera = resizeCamera(this.camera, this.host, width, height) },
      ignoreZeroSize: true,
      onReady: app => {
        this.world = new Container()
        this.grid = new Graphics()
        this.edgesGfx = new Graphics()
        this.cardsGfx = new Graphics()
        this.labels = new Container()
        this.world.addChild(this.edgesGfx, this.cardsGfx, this.labels)
        app.stage.addChild(this.grid, this.world)
        this.pool = createCrispLabelPool(this.labels, this.bodyStyle)
      },
      onRelease: () => {
        this.pool?.dispose()
        this.pool = undefined
        this.world = undefined
        this.grid = undefined
        this.edgesGfx = undefined
        this.cardsGfx = undefined
        this.labels = undefined
      },
      onResize: () => { if (this.autoFit) this.fit() },
      onDraw: () => this.draw(),
      onFailed: () => this.options.failed()
    })
  }

  setLayout(layout: BigQueryPlanLayout, selectedId?: string): void {
    this.options.layout = layout
    this.index = new SpatialIndex(layout.nodes)
    this.edgeIndex = new SpatialIndex(layout.edges)
    this.byId = new Map(layout.nodes.map(n => [n.id, n]))
    if (selectedId !== undefined) this.selectedId = selectedId
    this.fittedLabels.clear()
    this.measuredWidths.clear()
    this.fit()
  }

  setColors(colors: BigQueryPlanCanvasColors): void {
    this.options.colors = colors
    if (this.host.app?.renderer) this.host.app.renderer.background.color = colors.background
    this.styleCache.clear()
    this.host.invalidate()
  }

  select(stageId: string, reveal: boolean): void {
    this.selectedId = stageId
    if (reveal) {
      const node = this.byId.get(stageId)
      if (node && this.host.width > 1 && this.host.height > 1) {
        const cx = node.x + node.width / 2
        const cy = node.y + node.height / 2
        this.autoFit = false
        this.camera = {
          scale: this.camera.scale,
          x: this.host.width / 2 - cx * this.camera.scale,
          y: this.host.height / 2 - cy * this.camera.scale
        }
        this.options.cameraChanged(this.camera)
      }
    }
    this.host.invalidate()
  }

  fit(): void {
    if (this.host.width <= 1 || this.host.height <= 1) return
    this.autoFit = true
    this.camera = fit(this.options.layout.bounds, this.host.width, this.host.height)
    this.options.cameraChanged(this.camera)
    this.host.invalidate()
  }

  actualSize(): void {
    const cx = this.host.width / 2
    const cy = this.host.height / 2
    this.autoFit = false
    this.camera = zoomAt(this.camera, cx, cy, 1 / this.camera.scale)
    this.options.cameraChanged(this.camera)
    this.host.invalidate()
  }

  zoom(factor: number): void {
    this.autoFit = false
    this.camera = zoomAt(this.camera, this.host.width / 2, this.host.height / 2, factor)
    this.options.cameraChanged(this.camera)
    this.host.invalidate()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const { root } = this.options
    root.removeEventListener('wheel', this.onWheel)
    root.removeEventListener('pointerdown', this.onPointerDown)
    root.removeEventListener('pointermove', this.onPointerMove)
    root.removeEventListener('pointerup', this.onPointerUp)
    root.removeEventListener('pointercancel', this.onCancelDrag)
    root.removeEventListener('lostpointercapture', this.onCancelDrag)
    root.removeEventListener('pointerleave', this.onPointerLeave)
    root.removeEventListener('dblclick', this.onDoubleClick)
    root.style.cursor = ''
    this.host.dispose()
  }

  private styleFor(base: TextStyle, color: string): TextStyle {
    const key = `${base.fontSize}|${base.fontWeight}|${color}`
    let style = this.styleCache.get(key)
    if (!style) {
      style = base.clone()
      style.fill = color
      this.styleCache.set(key, style)
    }
    return style
  }

  private measureWidth(text: string, style: TextStyle): number {
    if (!text) return 0
    const key = `${style.fontFamily}|${style.fontSize}|${style.fontWeight}|${text}`
    const cached = this.measuredWidths.get(key)
    if (cached !== undefined) return cached
    const width = CanvasTextMetrics.measureText(text, style).width
    if (this.measuredWidths.size >= 4096) this.measuredWidths.clear()
    this.measuredWidths.set(key, width)
    return width
  }

  private fitText(text: string, maxWidth: number, style: TextStyle): string {
    if (maxWidth <= 8 || !text) return ''
    const key = `${style.fontSize}|${style.fontWeight}|${Math.round(maxWidth)}|${text}`
    const cached = this.fittedLabels.get(key)
    if (cached !== undefined) return cached
    const measured = this.measureWidth(text, style)
    let out = text
    if (measured > maxWidth) {
      let lo = 0, hi = text.length
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (this.measureWidth(text.slice(0, mid) + '…', style) <= maxWidth) lo = mid
        else hi = mid - 1
      }
      out = lo > 0 ? text.slice(0, lo) + '…' : ''
    }
    if (this.fittedLabels.size > 2000) this.fittedLabels.clear()
    this.fittedLabels.set(key, out)
    return out
  }

  private draw(): void {
    const app = this.host.app
    if (!app || !this.world || !this.grid || !this.edgesGfx || !this.cardsGfx || !this.pool) return
    const c = this.options.colors
    const dpr = app.renderer.resolution || 1
    const view = viewport(this.camera, this.host.width, this.host.height)

    snapWorldPosition(this.world, this.camera, dpr)

    // Subtle background fill + dot grid
    this.grid.clear()
    this.grid.rect(0, 0, this.host.width, this.host.height).fill({ color: c.background })
    const step = Math.max(18, Math.round(28 * this.camera.scale))
    const startX = ((this.camera.x % step) + step) % step
    const startY = ((this.camera.y % step) + step) % step
    let drewDots = false
    for (let x = startX; x < this.host.width; x += step) {
      for (let y = startY; y < this.host.height; y += step) {
        this.grid.circle(x, y, 1)
        drewDots = true
      }
    }
    if (drewDots) this.grid.fill({ color: c.gridDot, alpha: 0.35 })

    // Edges
    this.edgesGfx.clear()
    const visibleEdges = this.edgeIndex.query(view)
    for (const edge of visibleEdges) {
      const active = edge.fromId === this.selectedId || edge.toId === this.selectedId
      const pts = edge.points
      if (pts.length < 2) continue
      this.edgesGfx.moveTo(pts[0].x, pts[0].y)
      for (let i = 1; i < pts.length; i++) this.edgesGfx.lineTo(pts[i].x, pts[i].y)
      this.edgesGfx.stroke({ color: active ? c.edgeActive : c.edge, width: active ? 2.2 : 1.4, alpha: active ? 0.95 : 0.65 })
      // Arrowhead at target
      const end = pts[pts.length - 1]
      this.edgesGfx.moveTo(end.x - 6, end.y - 4)
      this.edgesGfx.lineTo(end.x, end.y)
      this.edgesGfx.lineTo(end.x - 6, end.y + 4)
      this.edgesGfx.stroke({ color: active ? c.edgeActive : c.edge, width: active ? 2 : 1.4, alpha: active ? 0.95 : 0.75 })
    }

    // Stage cards
    this.cardsGfx.clear()
    this.pool.begin()
    const textResolution = quantizeTextResolution(dpr, this.camera.scale)
    const showText = this.camera.scale >= 0.35
    const visibleNodes = this.index.query(view)

    const titleStyle = this.styleFor(this.titleStyle, c.text)
    const slotStyle = this.styleFor(this.bodyStyle, c.accent)
    const mutedStyle = this.styleFor(this.bodyStyle, c.muted)

    for (const node of visibleNodes) {
      if (!intersects(node, view)) continue
      const selected = node.id === this.selectedId
      const hovered = node.id === this.hoveredId && !selected
      const { x, y, width: w, height: h, stage } = node
      const r = radii.lg.px

      // Card surface + header strip
      this.cardsGfx.roundRect(x, y, w, h, r)
      this.cardsGfx.fill(c.card)
      this.cardsGfx.roundRect(x, y, w, 28, r)
      this.cardsGfx.fill(c.headerBg)
      this.cardsGfx.rect(x, y + 20, w, 8)
      this.cardsGfx.fill(c.headerBg)

      // Border / selection / hover ring
      this.cardsGfx.roundRect(x, y, w, h, r)
      this.cardsGfx.stroke({ color: selected ? c.accent : hovered ? c.edgeActive : c.border, width: selected ? 2.2 : hovered ? 1.5 : 1 })

      // Stacked Wait / Read / Compute / Write phase bar
      const barX = x + 10
      const barY = y + 36
      const barW = w - 20
      const barH = 10
      this.cardsGfx.roundRect(barX, barY, barW, barH, 3)
      this.cardsGfx.fill(c.phaseTrack)

      const shares = stagePhaseShares(stage)
      if (shares.hasData) {
        const segs: readonly [number, string][] = [
          [shares.wait, c.phaseWait],
          [shares.read, c.phaseRead],
          [shares.compute, c.phaseCompute],
          [shares.write, c.phaseWrite]
        ]
        let cx = barX
        for (const [share, color] of segs) {
          if (share <= 0) continue
          const rem = barX + barW - cx
          if (rem <= 0) break
          const sw = Math.min(rem, Math.max(2, barW * share))
          this.cardsGfx.rect(cx, barY, sw, barH)
          this.cardsGfx.fill(color)
          cx += sw
        }
      }

      if (showText) {
        const rawSlotText = stage.slotMs !== undefined ? formatSlotTime(stage.slotMs) : ''
        const slotText = rawSlotText ? this.fitText(rawSlotText, 68, slotStyle) : ''
        const slotW = slotText ? Math.min(72, this.measureWidth(slotText, slotStyle) + 6) : 0
        const nameText = this.fitText(stage.name, w - 20 - slotW, titleStyle)
        this.placeLabel(`${node.id}:name`, nameText, x + 10, y + 7, titleStyle, textResolution)
        if (slotText) {
          this.placeLabel(`${node.id}:slot`, slotText, x + w - 10 - slotW + 4, y + 8, slotStyle, textResolution)
        }

        // Row & shuffle metrics
        const rowLine = `In ${formatPlanCount(stage.recordsRead)} → Out ${formatPlanCount(stage.recordsWritten)}`
        this.placeLabel(`${node.id}:rows`, this.fitText(rowLine, w - 20, mutedStyle), x + 10, y + 53, mutedStyle, textResolution)

        const shuffleParts: string[] = []
        if (stage.shuffleOutputBytes !== undefined) shuffleParts.push(`Shuffle ${formatBytes(stage.shuffleOutputBytes)}`)
        if ((stage.shuffleOutputBytesSpilled ?? 0) > 0) shuffleParts.push(`Spill ${formatBytes(stage.shuffleOutputBytesSpilled!)}`)
        else if (stage.parallelInputs !== undefined) shuffleParts.push(`${stage.parallelInputs} inputs`)
        if (shuffleParts.length > 0) {
          this.placeLabel(`${node.id}:shuffle`, this.fitText(shuffleParts.join(' · '), w - 20, mutedStyle), x + 10, y + 70, mutedStyle, textResolution)
        }

        // Automatic badges (Skew, Shuffle Spill, Wait Contention)
        const badges = stageBadges(stage)
        let bx = x + 10
        const by = y + 90
        for (const badge of badges) {
          const bg = badge.kind === 'spill' ? c.badgeSpillBg : badge.kind === 'skew' ? c.badgeSkewBg : c.badgeWaitBg
          const fg = badge.kind === 'spill' ? c.badgeSpillFg : badge.kind === 'skew' ? c.badgeSkewFg : c.badgeWaitFg
          const style = this.styleFor(this.badgeStyle, fg)
          const tw = this.measureWidth(badge.label, style)
          const pw = tw + 12
          if (bx + pw > x + w - 8) break
          this.cardsGfx.roundRect(bx, by, pw, 18, 9)
          this.cardsGfx.fill(bg)
          this.placeLabel(`${node.id}:badge:${badge.kind}`, badge.label, bx + 6, by + 3, style, textResolution)
          bx += pw + 6
        }
      }
    }

    this.pool.end()
    app.renderer.render(app.stage)
    prunePixiTextCache(app)
  }

  private placeLabel(key: string, text: string, wx: number, wy: number, style: TextStyle, resolution: number): void {
    if (!text || !this.pool) return
    const item = this.pool.get(key)
    placeCrispLabel(item, text, wx, wy, style, resolution)
  }

  private worldAt(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.options.root.getBoundingClientRect()
    return {
      x: (clientX - rect.left - this.camera.x) / this.camera.scale,
      y: (clientY - rect.top - this.camera.y) / this.camera.scale
    }
  }

  private hitStage(clientX: number, clientY: number): BigQueryPlanStage | undefined {
    const pt = this.worldAt(clientX, clientY)
    const probe = { x: pt.x, y: pt.y, width: 1, height: 1 }
    for (const node of this.index.query(probe)) {
      if (pt.x >= node.x && pt.x <= node.x + node.width && pt.y >= node.y && pt.y <= node.y + node.height) return node.stage
    }
    return undefined
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault()
    const rect = this.options.root.getBoundingClientRect()
    const factor = Math.exp(-event.deltaY * 0.0015)
    this.autoFit = false
    this.camera = zoomAt(this.camera, event.clientX - rect.left, event.clientY - rect.top, factor)
    this.options.cameraChanged(this.camera)
    this.host.invalidate()
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return
    this.options.root.setPointerCapture?.(event.pointerId)
    this.pointers.set(event.pointerId, { downX: event.clientX, downY: event.clientY, lastX: event.clientX, lastY: event.clientY })
    this.dragMoved = false
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    const state = this.pointers.get(event.pointerId)
    if (!state) {
      const hit = this.hitStage(event.clientX, event.clientY)
      const nextHover = hit?.id ?? ''
      this.options.root.style.cursor = nextHover ? 'pointer' : ''
      if (nextHover !== this.hoveredId) {
        this.hoveredId = nextHover
        this.host.invalidate()
      }
      return
    }
    const dx = event.clientX - state.lastX
    const dy = event.clientY - state.lastY
    if (Math.hypot(event.clientX - state.downX, event.clientY - state.downY) > 4) this.dragMoved = true
    state.lastX = event.clientX
    state.lastY = event.clientY
    if (this.dragMoved) {
      this.options.root.style.cursor = 'grabbing'
      this.autoFit = false
      this.camera = { ...this.camera, x: this.camera.x + dx, y: this.camera.y + dy }
      this.options.cameraChanged(this.camera)
      this.host.invalidate()
    }
  }

  private readonly onPointerUp = (event: PointerEvent): void => {
    const had = this.pointers.delete(event.pointerId)
    if (!had) return
    const hit = this.hitStage(event.clientX, event.clientY)
    this.options.root.style.cursor = hit ? 'pointer' : ''
    if (!this.dragMoved && hit) {
      this.selectedId = hit.id
      this.options.select(hit.id)
      this.host.invalidate()
    }
  }

  private readonly onCancelDrag = (event: PointerEvent): void => {
    if (!this.pointers.delete(event.pointerId)) return
    this.dragMoved = false
    this.options.root.style.cursor = ''
  }

  private readonly onPointerLeave = (): void => {
    if (this.pointers.size === 0) this.options.root.style.cursor = ''
    if (this.hoveredId) {
      this.hoveredId = ''
      this.host.invalidate()
    }
  }

  private readonly onDoubleClick = (): void => {
    this.fit()
  }

  handleKeyDown(event: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'preventDefault'>): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const nodes = this.options.layout.nodes
    if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      this.zoom(1.2)
      return
    }
    if (event.key === '-' || event.key === '_') {
      event.preventDefault()
      this.zoom(1 / 1.2)
      return
    }
    if (event.key === '0') {
      event.preventDefault()
      this.actualSize()
      return
    }
    if (event.key === 'f' || event.key === 'F') {
      event.preventDefault()
      this.fit()
      return
    }
    if (!nodes.length) return
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1
        : 0
    if (step !== 0) {
      event.preventDefault()
      const idx = nodes.findIndex(n => n.id === this.selectedId)
      const nextIdx = idx < 0 ? 0 : (idx + step + nodes.length) % nodes.length
      const next = nodes[nextIdx]
      if (next) {
        this.select(next.id, true)
        this.options.select(next.id)
      }
    }
  }
}
