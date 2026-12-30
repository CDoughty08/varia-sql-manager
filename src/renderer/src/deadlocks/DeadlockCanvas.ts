// Shares Pixi WebGL lifecycle, CSP unsafe-eval setup, and crisp text/camera helpers via core/pixi-canvas.ts
// and spatial/camera math via plans/geometry.ts.
import { CanvasTextMetrics, Container, Graphics, GraphicsPath, Text, TextStyle } from 'pixi.js'
import { resourceKindLabel } from '../../../shared/deadlocks/parser'
import type { DeadlockGraph } from '../../../shared/deadlocks/schema'
import { iconStroke, svgIcons } from '../../../shared/icons'
import { alpha, composite, contrast, hexColor, opaqueHex } from '../../../shared/theme/color'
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
import type { SystemColors } from '../live/ChartView'
import { SpatialIndex, fit, intersects, resizeCamera, viewport, zoomAt, type Camera } from '../plans/geometry'
import type { LabelPool } from '../plans/labels'
import type { DeadlockLayout, DeadlockLayoutNode } from './layout'

export interface DeadlockCanvasColors {
  readonly background: string
  readonly card: string
  readonly resourceCard: string
  readonly headerBg: string
  readonly text: string
  readonly muted: string
  readonly border: string
  readonly accent: string
  readonly victimBg: string
  readonly victimFg: string
  readonly victimBorder: string
  readonly victimPillBg: string
  readonly victimPillFg: string
  readonly survivorBg: string
  readonly survivorFg: string
  readonly survivorBorder: string
  readonly ownerEdge: string
  readonly ownerBadgeBg: string
  readonly ownerBadgeFg: string
  readonly waiterEdge: string
  readonly waiterBadgeBg: string
  readonly waiterBadgeFg: string
  readonly gridDot: string
}

/** Derives opaque, contrast-safe canvas colours from the active Varia theme palette. */
export function deadlockCanvasColors(colors: Readonly<Record<string, string>>): DeadlockCanvasColors {
  const defaults = resolveBuiltin('dark').colors
  const pick = (key: ColorKey): string => colors[key] ?? defaults[key]

  const editorBg = hexColor(pick('editor.background'))
  const background = colors['panel.background'] ?? colors['editor.background'] ?? defaults['panel.background']
  const surface = composite(hexColor(background), editorBg)
  const input = colors['input.background'] ?? background
  const hover = colors['list.hoverBackground'] ?? input
  const resourceFill = colors['tile.background'] ?? input
  // Both card types have outlines even when zoomed out, so they can share the tile fill on Light.
  const cardFill = contrast(hexColor(input), surface) < 1.04 ? resourceFill : input
  const card = opaqueHex(composite(hexColor(cardFill), surface))
  const headerBg = opaqueHex(composite(hexColor(colors['panelTitle.background'] ?? hover), surface))
  const resourceCard = opaqueHex(composite(hexColor(resourceFill), surface))

  const text = pick('foreground')
  const muted = pick('descriptionForeground')
  const border = pick('panel.border')
  const accent = pick('focusBorder')
  const errorFg = pick('errorForeground')
  const warningFg = pick('warningForeground')
  const infoFg = colors.infoForeground ?? accent

  // The victim's badge is the critical status pill; its header is a paler tint, so the badge shows on it.
  const critical = hexColor(pick('statusPill.criticalBackground'))
  const victimPillBg = opaqueHex(composite(critical, surface))
  const victimPillFg = pick('statusPill.criticalForeground')
  const victimBg = opaqueHex(composite(alpha(critical, 40), hexColor(headerBg)))
  const victimFg = victimPillFg
  const survivorBg = opaqueHex(composite(hexColor(colors['statusPill.infoBackground'] ?? colors['badge.background'] ?? headerBg), surface))
  const survivorFg = colors['statusPill.infoForeground'] ?? infoFg
  const ownerBadgeBg = opaqueHex(composite(hexColor(colors['statusPill.infoBackground'] ?? headerBg), surface))
  const ownerBadgeFg = colors['statusPill.infoForeground'] ?? infoFg
  const waiterBadgeBg = opaqueHex(composite(hexColor(colors['statusPill.warningBackground'] ?? pick('banner.warningBackground')), surface))
  const waiterBadgeFg = colors['statusPill.warningForeground'] ?? warningFg
  const gridDot = pick('charts.canvasDots')

  return {
    background,
    card,
    resourceCard,
    headerBg,
    text,
    muted,
    border,
    accent,
    victimBg,
    victimFg,
    victimBorder: errorFg,
    victimPillBg,
    victimPillFg,
    survivorBg,
    survivorFg,
    survivorBorder: survivorBg,
    ownerEdge: infoFg,
    ownerBadgeBg,
    ownerBadgeFg,
    waiterEdge: warningFg,
    waiterBadgeBg,
    waiterBadgeFg,
    gridDot
  }
}

/** The graph in the system colours: the victim's header is inverted and the selected card takes the selection colour;
 *  Owner and Waiter edges differ by their dash. */
export function deadlockSystemColors({ text, canvas, gray, highlight }: SystemColors & { readonly highlight: string }): DeadlockCanvasColors {
  return {
    background: canvas,
    card: canvas,
    resourceCard: canvas,
    headerBg: canvas,
    text,
    muted: text,
    border: text,
    accent: highlight,
    victimBg: text,
    victimFg: canvas,
    victimBorder: text,
    victimPillBg: canvas,
    victimPillFg: text,
    survivorBg: canvas,
    survivorFg: text,
    survivorBorder: text,
    ownerEdge: text,
    ownerBadgeBg: canvas,
    ownerBadgeFg: text,
    waiterEdge: text,
    waiterBadgeBg: canvas,
    waiterBadgeFg: text,
    gridDot: gray
  }
}

export interface DeadlockCanvasOptions {
  readonly root: HTMLElement
  graph: DeadlockGraph
  layout: DeadlockLayout
  colors: DeadlockCanvasColors
  forcedColors?: boolean
  selectedId?: string
  select(id: string): void
  cameraChanged(camera: Camera): void
  failed(): void
}

function sameColors(a: DeadlockCanvasColors, b: DeadlockCanvasColors): boolean {
  return a.background === b.background
    && a.card === b.card
    && a.resourceCard === b.resourceCard
    && a.headerBg === b.headerBg
    && a.text === b.text
    && a.muted === b.muted
    && a.border === b.border
    && a.accent === b.accent
    && a.victimBg === b.victimBg
    && a.victimFg === b.victimFg
    && a.victimBorder === b.victimBorder
    && a.victimPillBg === b.victimPillBg
    && a.victimPillFg === b.victimPillFg
    && a.survivorBg === b.survivorBg
    && a.survivorFg === b.survivorFg
    && a.survivorBorder === b.survivorBorder
    && a.ownerEdge === b.ownerEdge
    && a.ownerBadgeBg === b.ownerBadgeBg
    && a.ownerBadgeFg === b.ownerBadgeFg
    && a.waiterEdge === b.waiterEdge
    && a.waiterBadgeBg === b.waiterBadgeBg
    && a.waiterBadgeFg === b.waiterBadgeFg
    && a.gridDot === b.gridDot
}

/** The victim badge's glyph: 12 px, as a small status pill's. */
const victimGlyph = { path: new GraphicsPath(svgIcons.victim.path), size: 12 }

export const deadlockCanvasScaleLimits = { min: 0.00001, max: 3 } as const

export class DeadlockCanvas {
  private readonly host: PixiCanvasHost
  private world?: Container
  private grid?: Graphics
  private edgesGfx?: Graphics
  private cardsGfx?: Graphics
  private badgesGfx?: Graphics
  private labels?: Container
  private pool?: LabelPool<Text>
  private readonly titleStyle = new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.md.size, fontWeight: '600' })
  private readonly bodyStyle = new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.sm.size })
  private readonly pillStyle = new TextStyle({ fontFamily: uiFontFamily, fontSize: typeScale.xs.size, fontWeight: '700' })
  private readonly styleCache = new Map<string, TextStyle>()
  private readonly fittedLabels = new Map<string, string>()

  private index: SpatialIndex<DeadlockLayoutNode>
  private byId: Map<string, DeadlockLayoutNode>
  private autoFit = true
  private camera: Camera = { x: 0, y: 0, scale: 1 }
  private selectedId: string
  private pointers = new Map<number, { downX: number; downY: number; lastX: number; lastY: number }>()
  private dragMoved = false
  private disposed = false

  constructor(private readonly options: DeadlockCanvasOptions) {
    this.selectedId = options.selectedId ?? ''
    this.index = new SpatialIndex(options.layout.nodes)
    this.byId = new Map(options.layout.nodes.map(n => [n.id, n]))

    options.root.addEventListener('wheel', this.onWheel, { passive: false })
    options.root.addEventListener('pointerdown', this.onPointerDown)
    options.root.addEventListener('pointermove', this.onPointerMove)
    options.root.addEventListener('pointerup', this.onPointerUp)
    options.root.addEventListener('pointercancel', this.onCancelDrag)
    options.root.addEventListener('lostpointercapture', this.onCancelDrag)
    options.root.addEventListener('dblclick', this.onDoubleClick)

    this.host = new PixiCanvasHost({
      root: options.root,
      onBeforeResize: (width, height) => { this.camera = resizeCamera(this.camera, this.host, width, height) },
      onReady: app => {
        this.world = new Container()
        this.grid = new Graphics()
        this.edgesGfx = new Graphics()
        this.cardsGfx = new Graphics()
        this.badgesGfx = new Graphics()
        this.labels = new Container()
        this.pool = createCrispLabelPool(this.labels, this.bodyStyle)
        this.world.addChild(this.edgesGfx, this.cardsGfx, this.badgesGfx, this.labels)
        app.stage.addChild(this.grid, this.world)
      },
      onRelease: () => {
        this.pool?.dispose()
        this.pool = undefined
        this.world = undefined
        this.grid = undefined
        this.edgesGfx = undefined
        this.cardsGfx = undefined
        this.badgesGfx = undefined
        this.labels = undefined
      },
      ignoreZeroSize: true,
      onResize: () => { if (this.autoFit) this.fit() },
      onDraw: () => this.draw(),
      onFailed: () => this.options.failed()
    })
  }

  private get width(): number { return this.host.width > 1 ? this.host.width : Math.max(1, this.options.root.clientWidth) }
  private get height(): number { return this.host.height > 1 ? this.host.height : Math.max(1, this.options.root.clientHeight) }

  getCamera(): Camera { return { ...this.camera } }

  fit(): void {
    // The layout's bounds have a margin around the cards already; a second one costs a short pane its readable text.
    this.setCamera(fit(this.options.layout.bounds, this.width, this.height, 0), true)
  }

  zoom(factor: number): void {
    this.setCamera(zoomAt(this.camera, this.width / 2, this.height / 2, factor))
  }

  actualSize(): void {
    this.setCamera(zoomAt(this.camera, this.width / 2, this.height / 2, 1 / this.camera.scale))
  }

  setCamera(camera: Camera, autoFit = false): void {
    if (![camera.x, camera.y, camera.scale].every(Number.isFinite) || camera.scale <= 0) return
    this.autoFit = autoFit
    this.camera = { x: camera.x, y: camera.y, scale: Math.max(deadlockCanvasScaleLimits.min, Math.min(deadlockCanvasScaleLimits.max, camera.scale)) }
    this.options.cameraChanged({ ...this.camera })
    this.host.requestRehydrate()
    this.host.invalidate()
  }

  select(id: string, reveal = false): void {
    this.selectedId = id
    if (reveal) {
      const node = this.byId.get(id)
      if (node) {
        const view = viewport(this.camera, this.width, this.height)
        if (node.x < view.x || node.y < view.y || node.x + node.width > view.x + view.width || node.y + node.height > view.y + view.height) {
          this.setCamera({
            scale: this.camera.scale,
            x: this.width / 2 - (node.x + node.width / 2) * this.camera.scale,
            y: this.height / 2 - (node.y + node.height / 2) * this.camera.scale
          })
          return
        }
      }
    }
    this.host.invalidate()
  }

  setColors(colors: DeadlockCanvasColors, forcedColors = false): void {
    if (sameColors(this.options.colors, colors) && !!this.options.forcedColors === forcedColors) return
    this.options.colors = colors
    this.options.forcedColors = forcedColors
    this.host.invalidate()
  }

  setData(graph: DeadlockGraph, layout: DeadlockLayout, selectedId?: string): void {
    this.options.graph = graph
    this.options.layout = layout
    this.index = new SpatialIndex(layout.nodes)
    this.byId = new Map(layout.nodes.map(n => [n.id, n]))
    if (selectedId !== undefined) this.selectedId = selectedId
    this.fittedLabels.clear()
    this.fit()
  }

  private fitText(text: string, maxWidth: number, style: TextStyle): string {
    if (!text) return ''
    const key = `${style.fontSize}:${style.fontWeight}:${Math.round(maxWidth)}:${text}`
    const cached = this.fittedLabels.get(key)
    if (cached !== undefined) return cached
    const measure = (value: string) => CanvasTextMetrics.measureText(value, style).width
    const cache = (value: string) => {
      if (this.fittedLabels.size > 4000) this.fittedLabels.clear()
      this.fittedLabels.set(key, value)
      return value
    }
    if (measure(text) <= maxWidth) return cache(text)
    let low = 0, high = text.length
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (measure(text.slice(0, mid) + '…') <= maxWidth) low = mid
      else high = mid - 1
    }
    return cache(low > 0 ? text.slice(0, low) + '…' : '…')
  }

  private coloredStyle(base: TextStyle, fill: string): TextStyle {
    const key = `${base.fontSize}:${base.fontWeight}:${fill}`
    let style = this.styleCache.get(key)
    if (!style) {
      style = new TextStyle({ fontFamily: base.fontFamily, fontSize: base.fontSize, fontWeight: base.fontWeight, fill })
      this.styleCache.set(key, style)
    }
    return style
  }

  private draw(): void {
    const app = this.host.app
    if (!app || !this.world || !this.grid || !this.edgesGfx || !this.cardsGfx || !this.badgesGfx || !this.pool) return
    const colors = this.options.colors
    const { graph, layout } = this.options
    const dpr = app.renderer.resolution || 1
    const world = this.world

    // 1. Subtle dot-grid background in screen space
    this.grid.clear()
    this.grid.rect(0, 0, this.width, this.height).fill({ color: colors.background })
    const spacing = Math.max(18, Math.round(28 * this.camera.scale))
    const ox = ((this.camera.x % spacing) + spacing) % spacing
    const oy = ((this.camera.y % spacing) + spacing) % spacing
    let drewDots = false
    for (let x = ox; x < this.width; x += spacing) {
      for (let y = oy; y < this.height; y += spacing) {
        this.grid.circle(x, y, 1)
        drewDots = true
      }
    }
    if (drewDots) this.grid.fill({ color: colors.gridDot, alpha: 0.35 })

    snapWorldPosition(world, this.camera, dpr)

    const view = viewport(this.camera, this.width, this.height)
    const textResolution = quantizeTextResolution(dpr, this.camera.scale)
    this.pool.begin()

    const edgesGfx = this.edgesGfx
    const cardsGfx = this.cardsGfx
    const badgesGfx = this.badgesGfx
    edgesGfx.clear()
    cardsGfx.clear()
    badgesGfx.clear()

    // Determine highlighted nodes/edges relative to selectedId
    const hasSelection = this.selectedId !== '' && this.byId.has(this.selectedId)
    const connectedEdgeIds = new Set<string>()
    if (hasSelection) {
      for (const e of layout.edges) {
        if (e.edge.processId === this.selectedId || e.edge.resourceId === this.selectedId) connectedEdgeIds.add(e.id)
      }
    }

    const putLabel = (key: string, text: string, x: number, y: number, base: TextStyle, fill: string, alpha = 1) => {
      const sprite = this.pool!.get(key)
      placeCrispLabel(sprite, text, x, y, this.coloredStyle(base, fill), textResolution, 0, undefined, alpha)
    }

    // 2. Draw directed Owner & Waiter edges with arrowheads and lock-mode pill badges
    const forcedColors = !!this.options.forcedColors
    for (const item of layout.edges) {
      if (!intersects(item.bounds, view)) continue
      const isWaiter = item.edge.kind === 'waiter'
      const emphasized = !hasSelection || connectedEdgeIds.has(item.id)
      const strokeColor = isWaiter ? colors.waiterEdge : colors.ownerEdge
      const strokeWidth = emphasized ? (isWaiter ? 2.4 : 2.0) : 1.5
      // Forced colors keep every edge at full strength; line width still distinguishes the selected process's arrows.
      const alpha = forcedColors ? 1 : emphasized ? 0.95 : 0.32

      if (isWaiter) {
        // Dashed quadratic Bezier for Waiter edges so Waiter vs Owner is distinguishable even without colour!
        this.drawDashedQuadratic(edgesGfx, item.start, item.control, item.end, strokeColor, strokeWidth, alpha)
      } else {
        edgesGfx.moveTo(item.start.x, item.start.y)
        edgesGfx.quadraticCurveTo(item.control.x, item.control.y, item.end.x, item.end.y)
        edgesGfx.stroke({ color: strokeColor, width: strokeWidth, alpha })
      }

      // Arrowhead along tangent at t = 1 (end - control)
      const tx = item.end.x - item.control.x
      const ty = item.end.y - item.control.y
      const angle = Math.atan2(ty, tx)
      const headLen = 10
      const headHalf = 5
      edgesGfx.poly([
        item.end.x, item.end.y,
        item.end.x - headLen * Math.cos(angle) + headHalf * Math.sin(angle),
        item.end.y - headLen * Math.sin(angle) - headHalf * Math.cos(angle),
        item.end.x - headLen * Math.cos(angle) - headHalf * Math.sin(angle),
        item.end.y - headLen * Math.sin(angle) + headHalf * Math.cos(angle)
      ], true).fill({ color: strokeColor, alpha })

      // Pill badge at edge midpoint: "OWNS X" or "WAITS U"
      if (this.camera.scale >= 0.45) {
        const badgeText = `${isWaiter ? 'WAITS' : 'OWNS'} ${item.edge.mode}`
        const badgeWidth = Math.max(54, Math.ceil(CanvasTextMetrics.measureText(badgeText, this.pillStyle).width) + 14)
        const badgeHeight = 20
        const bx = item.labelPoint.x - badgeWidth / 2
        const by = item.labelPoint.y - badgeHeight / 2
        badgesGfx.roundRect(bx, by, badgeWidth, badgeHeight, 10)
          .fill({ color: isWaiter ? colors.waiterBadgeBg : colors.ownerBadgeBg, alpha: forcedColors ? 1 : emphasized ? 0.98 : 0.55 })
          .stroke({ color: strokeColor, width: 1, alpha: forcedColors ? 1 : emphasized ? 0.85 : 0.35 })

        putLabel(`edge:${item.id}`, badgeText, bx + 7, by + 3, this.pillStyle, isWaiter ? colors.waiterBadgeFg : colors.ownerBadgeFg, forcedColors || emphasized ? 1 : 0.55)
      }
    }

    // 3. Draw Process & Resource cards
    for (const placed of layout.nodes) {
      if (!intersects(placed, view)) continue
      const selected = placed.id === this.selectedId

      if (placed.kind === 'process') {
        const proc = graph.processes[placed.index]
        if (!proc) continue
        const borderColor = selected ? colors.accent : proc.isVictim ? colors.victimBorder : colors.border
        const borderWidth = selected ? 2.5 : proc.isVictim ? 2 : 1.25

        // Card container
        cardsGfx.roundRect(placed.x, placed.y, placed.width, placed.height, radii.lg.px)
          .fill({ color: colors.card })
          .stroke({ color: borderColor, width: borderWidth })

        // Subtle header band inside process card
        cardsGfx.roundRect(placed.x + 1, placed.y + 1, placed.width - 2, 30, radii.lg.px - 1)
          .fill({ color: proc.isVictim ? colors.victimBg : colors.headerBg })
        cardsGfx.rect(placed.x + 1, placed.y + 22, placed.width - 2, 9)
          .fill({ color: proc.isVictim ? colors.victimBg : colors.headerBg })

        if (this.camera.scale >= 0.3) {
          const spidTitle = proc.spid !== undefined ? `SPID ${proc.spid}` : proc.id
          const pillLabel = proc.isVictim ? 'VICTIM' : 'SURVIVOR'
          const glyphW = proc.isVictim ? victimGlyph.size + 4 : 0
          const pillW = Math.ceil(CanvasTextMetrics.measureText(pillLabel, this.pillStyle).width) + 12 + glyphW
          const pillX = placed.x + placed.width - pillW - 10
          const pillY = placed.y + 6

          badgesGfx.roundRect(pillX, pillY, pillW, 18, 9)
            .fill({ color: proc.isVictim ? colors.victimPillBg : colors.survivorBg })
          if (proc.isVictim) {
            // Scaled before it is moved: Pixi applies each call after the ones before it.
            const scale = victimGlyph.size / 16
            badgesGfx.context.save().scale(scale).translate(pillX + 6, pillY + 3).path(victimGlyph.path).stroke({ color: colors.victimPillFg, width: iconStroke }).restore()
          } else badgesGfx.stroke({ color: colors.survivorBorder, width: 1 })
          putLabel(`p:${proc.id}:pill`, pillLabel, pillX + 6 + glyphW, pillY + 2, this.pillStyle, proc.isVictim ? colors.victimPillFg : colors.survivorFg)

          putLabel(
            `p:${proc.id}:title`,
            this.fitText(spidTitle, placed.width - pillW - 28, this.titleStyle),
            placed.x + 12,
            placed.y + 6,
            this.titleStyle,
            proc.isVictim ? colors.victimFg : colors.text
          )

          const line1 = [proc.loginName, proc.hostName].filter(Boolean).join(' · ') || 'Unknown login'
          putLabel(`p:${proc.id}:l1`, this.fitText(line1, placed.width - 24, this.bodyStyle), placed.x + 12, placed.y + 38, this.bodyStyle, colors.text)

          const line2 = proc.clientApp || proc.transactionName || (proc.currentDbName ? `DB: ${proc.currentDbName}` : 'SQL Server session')
          putLabel(`p:${proc.id}:l2`, this.fitText(line2, placed.width - 24, this.bodyStyle), placed.x + 12, placed.y + 58, this.bodyStyle, colors.muted)

          const metaParts: string[] = []
          if (proc.waitTimeMs !== undefined) metaParts.push(`Wait ${proc.waitTimeMs.toLocaleString('en-US')} ms`)
          if (proc.isolationLevel) metaParts.push(proc.isolationLevel)
          if (proc.tranCount !== undefined) metaParts.push(`${proc.tranCount} tran`)
          const line3 = metaParts.join(' · ') || (proc.status ?? '')
          if (line3) {
            putLabel(`p:${proc.id}:l3`, this.fitText(line3, placed.width - 24, this.bodyStyle), placed.x + 12, placed.y + 78, this.bodyStyle, colors.muted)
          }
        }
      } else {
        const res = graph.resources[placed.index]
        if (!res) continue
        const borderColor = selected ? colors.accent : colors.border
        const borderWidth = selected ? 2.5 : 1.25

        cardsGfx.roundRect(placed.x, placed.y, placed.width, placed.height, radii.sm.px + 2)
          .fill({ color: colors.resourceCard })
          .stroke({ color: borderColor, width: borderWidth })

        cardsGfx.rect(placed.x + 1, placed.y + 1, placed.width - 2, 24)
          .fill({ color: colors.headerBg })

        if (this.camera.scale >= 0.3) {
          const kindLabel = resourceKindLabel(res.kind, res.rawKind).toUpperCase()
          putLabel(`r:${res.id}:kind`, kindLabel, placed.x + 10, placed.y + 5, this.pillStyle, colors.ownerEdge)

          if (res.mode) {
            const modeLabel = `Mode ${res.mode}`
            const modeW = CanvasTextMetrics.measureText(modeLabel, this.pillStyle).width
            putLabel(`r:${res.id}:mode`, modeLabel, placed.x + placed.width - modeW - 10, placed.y + 5, this.pillStyle, colors.muted)
          }

          putLabel(`r:${res.id}:name`, this.fitText(res.displayName, placed.width - 20, this.titleStyle), placed.x + 10, placed.y + 32, this.titleStyle, colors.text)

          if (res.detail) {
            putLabel(`r:${res.id}:detail`, this.fitText(res.detail, placed.width - 20, this.bodyStyle), placed.x + 10, placed.y + 56, this.bodyStyle, colors.muted)
          }
        }
      }
    }

    this.pool.end()
    app.renderer.render(app.stage)
    prunePixiTextCache(app)
  }

  private drawDashedQuadratic(
    gfx: Graphics,
    p0: { x: number; y: number },
    p1: { x: number; y: number },
    p2: { x: number; y: number },
    color: string,
    width: number,
    alpha: number
  ): void {
    const steps = 28
    let drawing = true
    for (let i = 0; i < steps; i++) {
      if (i % 2 === 0) drawing = true
      else { drawing = false; continue }
      const t0 = i / steps
      const t1 = Math.min(1, (i + 0.72) / steps)
      const a = this.evalQuad(p0, p1, p2, t0)
      const b = this.evalQuad(p0, p1, p2, t1)
      if (drawing) {
        gfx.moveTo(a.x, a.y)
        gfx.lineTo(b.x, b.y)
      }
    }
    gfx.stroke({ color, width, alpha })
  }

  private evalQuad(p0: { x: number; y: number }, p1: { x: number; y: number }, p2: { x: number; y: number }, t: number) {
    const mt = 1 - t
    return {
      x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
      y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y
    }
  }

  private screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.options.root.getBoundingClientRect()
    return {
      x: (clientX - rect.left - this.camera.x) / this.camera.scale,
      y: (clientY - rect.top - this.camera.y) / this.camera.scale
    }
  }

  private hitTest(clientX: number, clientY: number): DeadlockLayoutNode | undefined {
    const point = this.screenToWorld(clientX, clientY)
    const hits = this.index.query({ x: point.x, y: point.y, width: 1, height: 1 })
    return hits.find(n => point.x >= n.x && point.x <= n.x + n.width && point.y >= n.y && point.y <= n.y + n.height)
  }

  private onWheel = (event: WheelEvent) => {
    event.preventDefault()
    const rect = this.options.root.getBoundingClientRect()
    const x = Number.isFinite(event.clientX) ? event.clientX - rect.left : this.width / 2
    const y = Number.isFinite(event.clientY) ? event.clientY - rect.top : this.height / 2
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
    this.setCamera(zoomAt(this.camera, x, y, factor))
  }

  private onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.button !== 1) return
    this.pointers.set(event.pointerId, {
      downX: event.clientX,
      downY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY
    })
    this.dragMoved = false
    try { this.options.root.setPointerCapture(event.pointerId) } catch { /* noop */ }
  }

  private onPointerMove = (event: PointerEvent) => {
    const prev = this.pointers.get(event.pointerId)
    if (!prev) return
    const dx = event.clientX - prev.lastX
    const dy = event.clientY - prev.lastY
    if (!this.dragMoved && Math.hypot(event.clientX - prev.downX, event.clientY - prev.downY) > 3) {
      this.dragMoved = true
    }
    this.pointers.set(event.pointerId, {
      downX: prev.downX,
      downY: prev.downY,
      lastX: event.clientX,
      lastY: event.clientY
    })
    if (this.dragMoved) {
      this.setCamera({ ...this.camera, x: this.camera.x + dx, y: this.camera.y + dy })
    }
  }

  private onPointerUp = (event: PointerEvent) => {
    const wasTracked = this.pointers.delete(event.pointerId)
    try { if (this.options.root.hasPointerCapture(event.pointerId)) this.options.root.releasePointerCapture(event.pointerId) } catch { /* noop */ }
    if (!wasTracked || this.dragMoved) return
    const hit = this.hitTest(event.clientX, event.clientY)
    if (hit) {
      this.selectedId = hit.id
      this.options.select(hit.id)
      this.host.invalidate()
    }
  }

  private onCancelDrag = (event: PointerEvent) => {
    this.pointers.delete(event.pointerId)
  }

  private onDoubleClick = (event: MouseEvent) => {
    if (!this.hitTest(event.clientX, event.clientY)) this.fit()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.options.root.removeEventListener('wheel', this.onWheel)
    this.options.root.removeEventListener('pointerdown', this.onPointerDown)
    this.options.root.removeEventListener('pointermove', this.onPointerMove)
    this.options.root.removeEventListener('pointerup', this.onPointerUp)
    this.options.root.removeEventListener('pointercancel', this.onCancelDrag)
    this.options.root.removeEventListener('lostpointercapture', this.onCancelDrag)
    this.options.root.removeEventListener('dblclick', this.onDoubleClick)
    this.host.dispose()
  }
}
