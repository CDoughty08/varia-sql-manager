// Pure geometry, layout, column-pill placement, Bézier edge routing, hit-testing, and Undo/Redo
// for the SSIS Studio PixiJS Data Flow canvas (PR 3B). Zero Pixi/DOM dependencies so Vitest can test directly.

import {
  dataFlowToolboxItemForKind,
  installedComponentKind,
  type SsisColumnTraceDto,
  type SsisDataFlowColumnDto,
  type SsisDataFlowComponentDto,
  type SsisDataFlowComponentEditDto,
  type SsisDataFlowComponentKind,
  type SsisDataFlowDiagnosticDto,
  type SsisDataFlowEndpointDto,
  type SsisDataFlowGraphDto,
  type SsisDataFlowInputDetailDto,
  type SsisDataFlowOutputDetailDto,
  type SsisDataFlowPathDto,
  type SsisDataFlowPathEditDto,
  type SsisDataFlowPropertyDto,
  type SsisDataFlowRole
} from '../../../../shared/ssis-studio/dataflow'
import { destinationColumnReferences, oleDbDestinationTarget, type OleDbDestinationTarget } from '../../../../shared/ssis-studio/editor-codecs'
import { withDefaultsSetLater } from '../../../../shared/ssis-studio/properties'
import type { SsisExtensionComponentView } from '../../../../shared/ssis-studio/extensions'
import type { SsisCanvasLayoutDto, SsisExecutableDto, SsisLayoutSidecarDto, SsisNodeGeometryDto } from '../../../../shared/ssis-studio/graph'
import type { Rect } from '../../plans/geometry'
import { isValidSsisObjectName, placeCanvasAnnotations, rekeySidecarLayoutsOnRename, type PlacedCanvasAnnotation, type Point } from './ControlFlowGraph'
import { columnsOnCard, withArrivingColumns } from './column-flow'
import { cardsTooClose, makeRoomFor, nearestFreeOffset, NORMAL_VIEW_SHAPE, type CardSpacing } from './free-spot'

export const DF_CARD_WIDTH = 246
export const DF_CARD_HEADER_HEIGHT = 56
export const DF_PILL_HEIGHT = 18
export const DF_PILL_GAP_X = 4
export const DF_PILL_GAP_Y = 4
export const DF_PILL_PAD_X = 10
export const DF_PILL_PAD_Y = 6
export const DF_MAX_VISIBLE_PILLS = 6
export const DF_PORT_RADIUS = 5.5
export const DF_HIT_EDGE_DISTANCE = 9
export const DF_LAYER_GAP_X = 310
export const DF_ROW_GAP_Y = 166
const CARD_SPACING: CardSpacing = { minX: 56, minY: 36, gapX: 136, gapY: 44 }

export interface PlacedColumnPill {
  readonly componentId: string
  readonly lineageId: string
  readonly label: string
  readonly rect: Rect
  readonly isErrorColumn: boolean
  readonly isRenamed: boolean
  readonly hasBrokenLineage: boolean
  readonly isOverflowBadge?: boolean
}

export interface PlacedDataFlowComponent {
  readonly id: string
  readonly refId: string
  readonly component: SsisDataFlowComponentDto
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly inputPort: Point | null
  readonly dataOutputPort: Point | null
  readonly errorOutputPort: Point | null
  readonly pills: readonly PlacedColumnPill[]
  readonly errorCount: number
  readonly warningCount: number
}

export interface PlacedDataFlowPath {
  readonly id: string
  readonly path: SsisDataFlowPathDto
  readonly p0: Point
  readonly cp1: Point
  readonly cp2: Point
  readonly p3: Point
  readonly samples: readonly Point[]
  readonly routedViaSamples?: boolean
  readonly mid: Point
  readonly endAngle: number
  readonly badgeText: string
  readonly bounds: Rect
}

export interface DataFlowScene {
  readonly components: readonly PlacedDataFlowComponent[]
  readonly componentById: ReadonlyMap<string, PlacedDataFlowComponent>
  readonly paths: readonly PlacedDataFlowPath[]
  readonly pathById: ReadonlyMap<string, PlacedDataFlowPath>
  readonly nonErrorOutCountBySource: ReadonlyMap<string, number>
  readonly annotations?: readonly PlacedCanvasAnnotation[]
  readonly bounds: Rect
  /** Whether the components without a path stand in a wrapped block. */
  readonly wrapped: boolean
}

export type DataFlowHitTarget =
  | { readonly kind: 'columnPill'; readonly componentId: string; readonly lineageId: string }
  | { readonly kind: 'port'; readonly componentId: string; readonly port: 'in' | 'dataOut' | 'errorOut' }
  | { readonly kind: 'component'; readonly componentId: string }
  | { readonly kind: 'path'; readonly pathId: string }
  | { readonly kind: 'canvas' }

export interface DataFlowModelState {
  readonly components: readonly SsisDataFlowComponentDto[]
  readonly paths: readonly SsisDataFlowPathDto[]
  readonly layout: SsisCanvasLayoutDto
  readonly tracesByLineageId?: Readonly<Record<string, SsisColumnTraceDto>>
  readonly diagnostics?: readonly SsisDataFlowDiagnosticDto[]
}

function estimatePillWidth(text: string): number {
  return Math.max(36, Math.min(112, Math.ceil(text.length * 6.3 + 12)))
}

function layoutColumnPills(
  componentId: string,
  columns: readonly SsisDataFlowColumnDto[],
  cardX: number,
  cardY: number,
  cardWidth: number
): { readonly pills: readonly PlacedColumnPill[]; readonly sectionHeight: number } {
  if (columns.length === 0) return { pills: [], sectionHeight: 0 }

  const visible = columns.slice(0, DF_MAX_VISIBLE_PILLS)
  const overflow = columns.length - visible.length
  const maxInnerW = cardWidth - DF_PILL_PAD_X * 2
  const startX = cardX + DF_PILL_PAD_X
  const startY = cardY + DF_CARD_HEADER_HEIGHT + DF_PILL_PAD_Y

  const pills: PlacedColumnPill[] = []
  let cx = startX
  let cy = startY
  let rowCount = 1

  const placeItem = (label: string, lineageId: string, isErrorColumn: boolean, isRenamed: boolean, hasBrokenLineage: boolean, isOverflowBadge = false) => {
    const pw = estimatePillWidth(label)
    if (cx > startX && cx + pw > startX + maxInnerW) {
      cx = startX
      cy += DF_PILL_HEIGHT + DF_PILL_GAP_Y
      rowCount++
    }
    const clampedW = Math.min(pw, maxInnerW)
    pills.push({
      componentId,
      lineageId,
      label,
      rect: { x: cx, y: cy, width: clampedW, height: DF_PILL_HEIGHT },
      isErrorColumn,
      isRenamed,
      hasBrokenLineage,
      ...(isOverflowBadge ? { isOverflowBadge: true } : {})
    })
    cx += clampedW + DF_PILL_GAP_X
  }

  for (const col of visible) {
    const shortLabel = col.name.length > 16 ? `${col.name.slice(0, 15)}…` : col.name
    placeItem(shortLabel, col.lineageId, col.isErrorColumn, col.isRenamed, col.hasBrokenLineage)
  }

  if (overflow > 0) {
    placeItem(`+${overflow} more`, '', false, false, false, true)
  }

  const sectionHeight = DF_PILL_PAD_Y * 2 + rowCount * DF_PILL_HEIGHT + (rowCount - 1) * DF_PILL_GAP_Y
  return { pills, sectionHeight }
}

function cubicPoint(p0: Point, cp1: Point, cp2: Point, p3: Point, t: number): Point {
  const u = 1 - t
  const tt = t * t
  const uu = u * u
  const uuu = uu * u
  const ttt = tt * t
  return {
    x: uuu * p0.x + 3 * uu * t * cp1.x + 3 * u * tt * cp2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * cp1.y + 3 * u * tt * cp2.y + ttt * p3.y
  }
}

function cubicTangent(p0: Point, cp1: Point, cp2: Point, p3: Point, t: number): Point {
  const u = 1 - t
  return {
    x: 3 * u * u * (cp1.x - p0.x) + 6 * u * t * (cp2.x - cp1.x) + 3 * t * t * (p3.x - cp2.x),
    y: 3 * u * u * (cp1.y - p0.y) + 6 * u * t * (cp2.y - cp1.y) + 3 * t * t * (p3.y - cp2.y)
  }
}

function distToSegmentSq(px: number, py: number, a: Point, b: Point): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lenSq = dx * dx + dy * dy
  if (lenSq <= 1e-6) return (px - a.x) ** 2 + (py - a.y) ** 2
  const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq))
  const projX = a.x + t * dx
  const projY = a.y + t * dy
  return (px - projX) ** 2 + (py - projY) ** 2
}

/** Fits about seven components below each other. */
const MIN_WRAP_HEIGHT = 760

function computeDefaultPositions(
  components: readonly SsisDataFlowComponentDto[],
  paths: readonly SsisDataFlowPathDto[],
  wrapLoose: boolean
): { readonly positions: ReadonlyMap<string, Point>; readonly wrapped: boolean } {
  const positions = new Map<string, Point>()
  if (components.length === 0) return { positions, wrapped: false }

  // Compute topological column rank (left-to-right layers), separating error-only destinations below their emitters.
  const inEdges = new Map<string, SsisDataFlowPathDto[]>()
  const outEdges = new Map<string, SsisDataFlowPathDto[]>()
  for (const comp of components) {
    inEdges.set(comp.id, [])
    outEdges.set(comp.id, [])
  }
  for (const p of paths) {
    inEdges.get(p.targetComponentId)?.push(p)
    outEdges.get(p.sourceComponentId)?.push(p)
  }

  const errorOnlyTargets = new Set<string>()
  for (const comp of components) {
    const incoming = inEdges.get(comp.id) ?? []
    if (incoming.length > 0 && incoming.every(p => p.isErrorOutput)) {
      errorOnlyTargets.add(comp.id)
    }
  }

  const rank = new Map<string, number>()
  for (const comp of components) {
    rank.set(comp.id, comp.role === 'Source' ? 0 : 1)
  }

  // Relax ranks across data paths (bounded to components.length iterations so cycles terminate safely!)
  const maxIters = Math.min(components.length + 1, 64)
  for (let iter = 0; iter < maxIters; iter++) {
    let changed = false
    for (const p of paths) {
      if (p.isErrorOutput) continue
      const sr = rank.get(p.sourceComponentId) ?? 0
      const tr = rank.get(p.targetComponentId) ?? 0
      if (tr <= sr && sr < 32) {
        rank.set(p.targetComponentId, sr + 1)
        changed = true
      }
    }
    if (!changed) break
  }

  // Measure actual card heights (header + column pills) so rows never overlap even on cards with 6+ pills (P2-11).
  const measuredHeight = new Map<string, number>()
  for (const comp of components) {
    const { sectionHeight } = layoutColumnPills(comp.id, comp.columns, 0, 0, DF_CARD_WIDTH)
    measuredHeight.set(comp.id, DF_CARD_HEADER_HEIGHT + sectionHeight)
  }

  // Place main-flow nodes column by column using measured heights + clean vertical spacing
  const byLayer = new Map<number, SsisDataFlowComponentDto[]>()
  for (const comp of components) {
    if (errorOnlyTargets.has(comp.id)) continue
    const r = rank.get(comp.id) ?? 0
    const bucket = byLayer.get(r) ?? []
    bucket.push(comp)
    byLayer.set(r, bucket)
  }

  const sortedLayers = [...byLayer.keys()].sort((a, b) => a - b)
  const rowGapY = 38
  const heightOf = (comp: SsisDataFlowComponentDto) => measuredHeight.get(comp.id) ?? DF_CARD_HEADER_HEIGHT
  const columnHeight = (list: readonly SsisDataFlowComponentDto[]) => list.reduce((sum, comp, index) => sum + heightOf(comp) + (index > 0 ? rowGapY : 0), 0)
  const placeColumn = (list: readonly SsisDataFlowComponentDto[], x: number, top: number) => {
    let y = top
    for (const comp of list) {
      positions.set(comp.id, { x, y })
      y += heightOf(comp) + rowGapY
    }
    return y - rowGapY
  }

  // Components without a path that would make a column too tall go into a block below the graph, where no line can cross them.
  const isLoose = (comp: SsisDataFlowComponentDto) => inEdges.get(comp.id)!.length === 0 && outEdges.get(comp.id)!.length === 0
  const graphColumn = (layer: number) => byLayer.get(layer)!.filter(comp => !isLoose(comp))
  const tallestGraphColumn = Math.max(0, ...sortedLayers.map(layer => columnHeight(graphColumn(layer))))
  const wrapped = wrapLoose && sortedLayers.some(layer => byLayer.get(layer)!.some(isLoose) && columnHeight(byLayer.get(layer)!) > Math.max(MIN_WRAP_HEIGHT, tallestGraphColumn))

  let maxMainBottom = 56 + DF_CARD_HEADER_HEIGHT
  for (const layer of sortedLayers) {
    maxMainBottom = Math.max(maxMainBottom, placeColumn(wrapped ? graphColumn(layer) : byLayer.get(layer)!, 48 + layer * DF_LAYER_GAP_X, 56))
  }

  // Tuck error-only destinations cleanly below their error-emitting component, spreading multiple error
  // destinations sharing the same emitter/X slot so they never stack on identical coordinates (P2-11).
  const usedErrorSlots = new Map<number, number>()
  let errorOffsetIdx = 0
  for (const comp of components) {
    if (!errorOnlyTargets.has(comp.id)) continue
    const firstErrIn = (inEdges.get(comp.id) ?? []).find(p => p.isErrorOutput)
    const emitterPos = firstErrIn ? positions.get(firstErrIn.sourceComponentId) : undefined
    const baseX = emitterPos ? emitterPos.x : 48 + errorOffsetIdx * DF_LAYER_GAP_X
    const slotKey = Math.round(baseX / 100)
    const slotCount = usedErrorSlots.get(slotKey) ?? 0
    usedErrorSlots.set(slotKey, slotCount + 1)
    const x = baseX + slotCount * (DF_CARD_WIDTH + 40)
    const y = maxMainBottom + 56
    positions.set(comp.id, { x, y })
    errorOffsetIdx++
  }

  if (wrapped) {
    let top = 56
    for (const comp of components) {
      const placed = positions.get(comp.id)
      if (placed) top = Math.max(top, placed.y + heightOf(comp) + 56)
    }
    const loose = sortedLayers.flatMap(layer => byLayer.get(layer)!.filter(isLoose))
    const area = loose.reduce((sum, comp) => sum + DF_LAYER_GAP_X * (heightOf(comp) + rowGapY), 0)
    const maxHeight = Math.max(MIN_WRAP_HEIGHT, Math.sqrt(area / NORMAL_VIEW_SHAPE))
    const block: SsisDataFlowComponentDto[][] = []
    for (const comp of loose) {
      const column = block.at(-1)
      if (column && columnHeight([...column, comp]) <= maxHeight) column.push(comp)
      else block.push([comp])
    }
    block.forEach((column, index) => placeColumn(column, 48 + index * DF_LAYER_GAP_X, top))
  }

  return { positions, wrapped }
}

function buildRoundedCorridorSamples(waypoints: readonly Point[], cornerRadius = 14): Point[] {
  if (waypoints.length < 2) return [...waypoints]
  const out: Point[] = [waypoints[0]!]
  for (let i = 1; i < waypoints.length - 1; i++) {
    const prev = waypoints[i - 1]!
    const cur = waypoints[i]!
    const next = waypoints[i + 1]!
    const dx1 = cur.x - prev.x
    const dy1 = cur.y - prev.y
    const len1 = Math.hypot(dx1, dy1)
    const dx2 = next.x - cur.x
    const dy2 = next.y - cur.y
    const len2 = Math.hypot(dx2, dy2)
    if (len1 < 1e-3 || len2 < 1e-3) {
      out.push(cur)
      continue
    }
    const r = Math.min(cornerRadius, len1 * 0.45, len2 * 0.45)
    const sx = cur.x - (dx1 / len1) * r
    const sy = cur.y - (dy1 / len1) * r
    const ex = cur.x + (dx2 / len2) * r
    const ey = cur.y + (dy2 / len2) * r
    out.push({ x: sx, y: sy })
    const arcSteps = 4
    for (let s = 1; s < arcSteps; s++) {
      const t = s / arcSteps
      const mt = 1 - t
      out.push({
        x: mt * mt * sx + 2 * mt * t * cur.x + t * t * ex,
        y: mt * mt * sy + 2 * mt * t * cur.y + t * t * ey
      })
    }
    out.push({ x: ex, y: ey })
  }
  out.push(waypoints[waypoints.length - 1]!)
  return out
}

function findDataFlowGeometry(
  comp: Pick<SsisDataFlowComponentDto, 'refId' | 'id'>,
  nodes: Readonly<Record<string, SsisNodeGeometryDto>>,
  lowerNodes: ReadonlyMap<string, SsisNodeGeometryDto>
): SsisNodeGeometryDto | undefined {
  if (comp.refId && nodes[comp.refId]) return nodes[comp.refId]
  if (comp.id && nodes[comp.id]) return nodes[comp.id]
  if (comp.refId) {
    const hit = lowerNodes.get(comp.refId.toLowerCase())
    if (hit) return hit
  }
  if (comp.id) {
    const hit = lowerNodes.get(comp.id.toLowerCase())
    if (hit) return hit
  }
  return undefined
}

function lowerCaseNodes(nodes: Readonly<Record<string, SsisNodeGeometryDto>>): ReadonlyMap<string, SsisNodeGeometryDto> {
  const lowerNodes = new Map<string, SsisNodeGeometryDto>()
  for (const [key, geom] of Object.entries(nodes)) {
    const lower = key.toLowerCase()
    if (!lowerNodes.has(lower)) lowerNodes.set(lower, geom)
  }
  return lowerNodes
}

export function buildDataFlowScene(
  components: readonly SsisDataFlowComponentDto[],
  paths: readonly SsisDataFlowPathDto[],
  layout: SsisCanvasLayoutDto,
  diagnostics: readonly SsisDataFlowDiagnosticDto[] = []
): DataFlowScene {
  const lowerNodes = lowerCaseNodes(layout.nodes)

  // M-07: Skip full topological auto-layout & redundant layoutColumnPills when all components already have saved geometry.
  const saved = components.filter(comp => findDataFlowGeometry(comp, layout.nodes, lowerNodes)).length
  // A diagram that somebody has arranged keeps its components where they are, so only one without any saved position is wrapped.
  const defaults = saved < components.length ? computeDefaultPositions(components, paths, saved === 0) : undefined
  const diagCounts = new Map<string, { errors: number; warnings: number }>()
  for (const diag of diagnostics) {
    if (!diag.componentId) continue
    const entry = diagCounts.get(diag.componentId) ?? { errors: 0, warnings: 0 }
    if (diag.severity === 'error') entry.errors++
    else if (diag.severity === 'warning') entry.warnings++
    diagCounts.set(diag.componentId, entry)
  }

  const placedComponents: PlacedDataFlowComponent[] = []
  const componentById = new Map<string, PlacedDataFlowComponent>()

  for (const comp of components) {
    const geom = findDataFlowGeometry(comp, layout.nodes, lowerNodes)
    const fallback = defaults?.positions.get(comp.id) ?? { x: 64, y: 64 }
    const x = geom ? Math.round(geom.x) : Math.round(fallback.x)
    const y = geom ? Math.round(geom.y) : Math.round(fallback.y)
    const width = geom && geom.width >= 180 ? Math.round(geom.width) : DF_CARD_WIDTH

    const { pills, sectionHeight } = layoutColumnPills(comp.id, comp.columns, x, y, width)
    const minHeight = DF_CARD_HEADER_HEIGHT + sectionHeight
    const height = Math.max(minHeight, geom && geom.height >= minHeight ? Math.round(geom.height) : minHeight)

    const hasInputs = comp.inputs.length > 0 || comp.role !== 'Source'
    const hasDataOutput = comp.outputs.some(o => !o.isErrorOut) || comp.role !== 'Destination'
    const hasErrorOutput = comp.outputs.some(o => o.isErrorOut)

    const counts = diagCounts.get(comp.id) ?? diagCounts.get(comp.refId) ?? { errors: 0, warnings: 0 }
    const placed: PlacedDataFlowComponent = {
      id: comp.id,
      refId: comp.refId,
      component: comp,
      x,
      y,
      width,
      height,
      inputPort: hasInputs ? { x, y: Math.round(y + DF_CARD_HEADER_HEIGHT / 2) } : null,
      dataOutputPort: hasDataOutput ? { x: x + width, y: Math.round(y + DF_CARD_HEADER_HEIGHT / 2) } : null,
      errorOutputPort: hasErrorOutput ? { x: Math.round(x + width / 2), y: y + height } : null,
      pills,
      errorCount: counts.errors,
      warningCount: counts.warnings
    }
    placedComponents.push(placed)
    componentById.set(comp.id, placed)
    if (comp.refId && comp.refId !== comp.id) componentById.set(comp.refId, placed)
  }

  // Gently separate overlapping or overly cramped components (e.g. compact SSDT 150x42 vertical Data Flows
  // and side-branch error destinations expanded to Varia's 246px column-pill cards) without disturbing already
  // well-spaced layouts.
  if (placedComponents.length >= 2) {
    const indices = placedComponents.map((_, idx) => idx).sort((ia, ib) => {
      const a = placedComponents[ia]!
      const b = placedComponents[ib]!
      if (Math.abs(a.y - b.y) > 8) return a.y - b.y
      if (Math.abs(a.x - b.x) > 8) return a.x - b.x
      return a.id.localeCompare(b.id)
    })

    const repositionAt = (idx: number, nx: number, ny: number): void => {
      const prev = placedComponents[idx]!
      const dx = nx - prev.x
      const dy = ny - prev.y
      if (dx === 0 && dy === 0) return
      const movedPills = prev.pills.map(p => ({ ...p, rect: { ...p.rect, x: p.rect.x + dx, y: p.rect.y + dy } }))
      const updated: PlacedDataFlowComponent = {
        ...prev,
        x: nx,
        y: ny,
        inputPort: prev.inputPort ? { x: nx, y: Math.round(ny + DF_CARD_HEADER_HEIGHT / 2) } : null,
        dataOutputPort: prev.dataOutputPort ? { x: nx + prev.width, y: Math.round(ny + DF_CARD_HEADER_HEIGHT / 2) } : null,
        errorOutputPort: prev.errorOutputPort ? { x: Math.round(nx + prev.width / 2), y: ny + prev.height } : null,
        pills: movedPills
      }
      placedComponents[idx] = updated
      componentById.set(updated.id, updated)
      if (updated.refId && updated.refId !== updated.id) componentById.set(updated.refId, updated)
    }

    for (let iter = 0; iter < 12; iter++) {
      let moved = false
      for (let i = 0; i < indices.length; i++) {
        for (let j = i + 1; j < indices.length; j++) {
          const a = placedComponents[indices[i]!]!
          const b = placedComponents[indices[j]!]!
          const { vertically: tooCloseVertically, horizontally: tooCloseHorizontally } = cardsTooClose(a, b, CARD_SPACING)
          if (!tooCloseVertically && !tooCloseHorizontally) continue

          const dxCenter = (b.x + b.width / 2) - (a.x + a.width / 2)
          const dyCenter = (b.y + b.height / 2) - (a.y + a.height / 2)
          if (tooCloseVertically && (!tooCloseHorizontally || Math.abs(dyCenter) >= Math.abs(dxCenter) * 0.6)) {
            const ny = Math.round(a.y + a.height + CARD_SPACING.gapY)
            if (ny > b.y) {
              repositionAt(indices[j]!, b.x, ny)
              moved = true
            }
          } else {
            const nx = Math.round(a.x + a.width + CARD_SPACING.gapX)
            if (nx > b.x) {
              repositionAt(indices[j]!, nx, b.y)
              moved = true
            }
          }
        }
      }
      if (!moved) break
    }
  }

  // Track which components emit a bottom-exiting error path (as opposed to a right-side error branch)
  // so vertical downward data paths offset only when a bottom error path shares the bottom edge.
  const isSideErrorBranch = (src: PlacedDataFlowComponent, dst: PlacedDataFlowComponent): boolean =>
    dst.x >= src.x + src.width && dst.y < src.y + src.height - 8

  const hasBottomOutgoingErrorPath = new Set<string>()
  for (const path of paths) {
    if (path.isErrorOutput) {
      const src = componentById.get(path.sourceComponentId)
      const dst = componentById.get(path.targetComponentId)
      if (src && dst && !isSideErrorBranch(src, dst)) {
        hasBottomOutgoingErrorPath.add(src.id)
      }
    }
  }

  // M-23: Precompute parallel-path counts between (src, dst, isError) so multi-output paths fan cleanly instead of stacking.
  const pairCounts = new Map<string, number>()
  for (const path of paths) {
    const src = componentById.get(path.sourceComponentId)
    const dst = componentById.get(path.targetComponentId)
    if (!src || !dst) continue
    const key = `${src.id}->${dst.id}:${path.isErrorOutput ? '1' : '0'}`
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1)
  }
  const pairSeen = new Map<string, number>()

  const placedPaths: PlacedDataFlowPath[] = []
  const pathById = new Map<string, PlacedDataFlowPath>()

  for (const path of paths) {
    const src = componentById.get(path.sourceComponentId)
    const dst = componentById.get(path.targetComponentId)
    if (!src || !dst) continue

    const isError = path.isErrorOutput
    const pairKey = `${src.id}->${dst.id}:${isError ? '1' : '0'}`
    const parallelCount = pairCounts.get(pairKey) ?? 1
    const parallelIdx = pairSeen.get(pairKey) ?? 0
    pairSeen.set(pairKey, parallelIdx + 1)
    const parallelOffset = parallelCount > 1 ? (parallelIdx - (parallelCount - 1) / 2) * 28 : 0

    // Detect vertically stacked SSDT top-to-bottom Data Flow transitions (dst directly below src with X overlap).
    const horizOverlap = Math.min(src.x + src.width, dst.x + dst.width) - Math.max(src.x, dst.x)
    const isVerticalForward = !isError
      && dst.y >= src.y + src.height + 12
      && horizOverlap > -24
      && dst.x < src.x + src.width + 24

    // Side-branch error output (dst sits to the right and above src's bottom): exit from right-bottom edge
    // so the red dashed error curve and label never cross back over the source component card.
    const isSideError = isError && isSideErrorBranch(src, dst)

    const baseP0: Point = isSideError
      ? { x: src.x + src.width, y: Math.max(src.y + DF_CARD_HEADER_HEIGHT, src.y + src.height - 18) }
      : isError
        ? (src.errorOutputPort ?? { x: src.x + src.width / 2, y: src.y + src.height })
        : isVerticalForward
          ? {
              x: Math.round(src.x + src.width * (hasBottomOutgoingErrorPath.has(src.id) ? 0.36 : 0.5)),
              y: src.y + src.height
            }
          : (src.dataOutputPort ?? { x: src.x + src.width, y: src.y + DF_CARD_HEADER_HEIGHT / 2 })
    const baseP3: Point = isSideError
      ? (dst.inputPort ?? { x: dst.x, y: dst.y + DF_CARD_HEADER_HEIGHT / 2 })
      : (isError && dst.y > src.y + src.height - 8) || isVerticalForward
        ? { x: Math.round(dst.x + dst.width / 2), y: dst.y }
        : (dst.inputPort ?? { x: dst.x, y: dst.y + DF_CARD_HEADER_HEIGHT / 2 })

    const p0: Point = parallelOffset === 0
      ? baseP0
      : (!isSideError && (isError || isVerticalForward))
        ? { x: Math.round(baseP0.x + parallelOffset * 0.4), y: baseP0.y }
        : { x: baseP0.x, y: Math.round(Math.max(src.y + 12, Math.min(src.y + src.height - 12, baseP0.y + parallelOffset * 0.4))) }
    const p3: Point = parallelOffset === 0
      ? baseP3
      : (!isSideError && (isError || isVerticalForward))
        ? { x: Math.round(baseP3.x + parallelOffset * 0.4), y: baseP3.y }
        : { x: baseP3.x, y: Math.round(Math.max(dst.y + 12, Math.min(dst.y + dst.height - 12, baseP3.y + parallelOffset * 0.4))) }

    let cp1: Point
    let cp2: Point
    let samples: Point[]
    let routedViaSamples = false
    let mid: Point
    let endAngle: number

    if (isSideError) {
      // Clamp horizontal handle length below half the gap so the curve never folds backward into an S-loop.
      const spanX = Math.max(0, p3.x - p0.x)
      const dx = Math.min(64, spanX * 0.45)
      cp1 = { x: p0.x + dx, y: p0.y + parallelOffset }
      cp2 = { x: p3.x - dx, y: p3.y + parallelOffset }
      samples = []
      const steps = 20
      for (let i = 0; i <= steps; i++) samples.push(cubicPoint(p0, cp1, cp2, p3, i / steps))
      mid = cubicPoint(p0, cp1, cp2, p3, 0.5)
      const tangent = cubicTangent(p0, cp1, cp2, p3, 0.98)
      endAngle = Math.atan2(tangent.y, tangent.x)
    } else if (isError) {
      const dy = Math.max(40, Math.abs(p3.y - p0.y) * 0.5)
      cp1 = { x: p0.x + parallelOffset, y: p0.y + dy }
      cp2 = { x: p3.x + parallelOffset, y: p3.y - dy }
      samples = []
      const steps = 20
      for (let i = 0; i <= steps; i++) samples.push(cubicPoint(p0, cp1, cp2, p3, i / steps))
      mid = cubicPoint(p0, cp1, cp2, p3, 0.5)
      const tangent = cubicTangent(p0, cp1, cp2, p3, 0.98)
      endAngle = Math.atan2(tangent.y, tangent.x)
    } else if (isVerticalForward) {
      // Clean vertical top-to-bottom SSDT Data Flow arrow directly from src bottom to dst top.
      const dy = Math.max(32, (p3.y - p0.y) * 0.45)
      cp1 = { x: p0.x + parallelOffset * 0.25, y: p0.y + dy }
      cp2 = { x: p3.x + parallelOffset * 0.25, y: p3.y - dy }
      samples = []
      const steps = 20
      for (let i = 0; i <= steps; i++) samples.push(cubicPoint(p0, cp1, cp2, p3, i / steps))
      mid = cubicPoint(p0, cp1, cp2, p3, 0.5)
      const tangent = cubicTangent(p0, cp1, cp2, p3, 0.98)
      endAngle = Math.atan2(tangent.y, tangent.x)
    } else if (p3.x >= p0.x + 24) {
      const dx = Math.max(44, (p3.x - p0.x) * 0.45)
      cp1 = { x: p0.x + dx, y: p0.y + parallelOffset }
      cp2 = { x: p3.x - dx, y: p3.y + parallelOffset }
      samples = []
      const steps = 20
      for (let i = 0; i <= steps; i++) samples.push(cubicPoint(p0, cp1, cp2, p3, i / steps))
      mid = cubicPoint(p0, cp1, cp2, p3, 0.5)
      const tangent = cubicTangent(p0, cp1, cp2, p3, 0.98)
      endAngle = Math.atan2(tangent.y, tangent.x)
    } else if (dst.y > src.y + src.height + 12) {
      // Multi-row forward transition (e.g., end of Row 0 -> start of Row 1):
      // Route cleanly through the horizontal inter-row gap so the path & badge never cross a component card.
      let rowBottom = src.y + src.height
      for (const other of placedComponents) {
        if (other.y < dst.y - 8 && other.y + other.height <= dst.y - 8 && other.y + other.height > src.y) {
          rowBottom = Math.max(rowBottom, other.y + other.height)
        }
      }
      const corridorY = Math.round((rowBottom + dst.y) / 2 + parallelOffset * 0.5)
      const exitX = p0.x + 28 + Math.round(parallelOffset * 0.25)
      const entryX = p3.x - 28 - Math.round(parallelOffset * 0.25)
      cp1 = { x: exitX, y: corridorY }
      cp2 = { x: entryX, y: corridorY }
      samples = buildRoundedCorridorSamples([
        p0,
        { x: exitX, y: p0.y },
        { x: exitX, y: corridorY },
        { x: entryX, y: corridorY },
        { x: entryX, y: p3.y },
        p3
      ])
      routedViaSamples = true
      mid = { x: Math.round((exitX + entryX) / 2), y: corridorY }
      endAngle = 0
    } else {
      // True horizontal back-edge overlapping vertically: loop underneath both cards
      const loopY = Math.max(src.y + src.height, dst.y + dst.height) + 46 + Math.round(Math.abs(parallelOffset) * 0.6)
      cp1 = { x: p0.x + 68, y: loopY + parallelOffset * 0.4 }
      cp2 = { x: p3.x - 68, y: loopY + parallelOffset * 0.4 }
      samples = []
      const steps = 20
      for (let i = 0; i <= steps; i++) samples.push(cubicPoint(p0, cp1, cp2, p3, i / steps))
      mid = cubicPoint(p0, cp1, cp2, p3, 0.5)
      const tangent = cubicTangent(p0, cp1, cp2, p3, 0.98)
      endAngle = Math.atan2(tangent.y, tangent.x)
    }

    const srcNonErrCount = src.component.outputs.filter(o => !o.isErrorOut).length
    const badgeText = isError
      ? (path.sourceOutputName || 'Error Output')
      : path.conditionExpression
        ? 'fx'
        : srcNonErrCount > 1 && path.sourceOutputName
          ? path.sourceOutputName
          : path.carriedLineageIds.length > 0
            ? `${path.carriedLineageIds.length} cols`
            : ''

    // M-07: Precompute path bounding box once per scene for O(1) viewport culling & hit-test rejection.
    let eMinX = Math.min(p0.x, p3.x, mid.x)
    let eMinY = Math.min(p0.y, p3.y, mid.y)
    let eMaxX = Math.max(p0.x, p3.x, mid.x)
    let eMaxY = Math.max(p0.y, p3.y, mid.y)
    for (const pt of samples) {
      if (pt.x < eMinX) eMinX = pt.x
      if (pt.y < eMinY) eMinY = pt.y
      if (pt.x > eMaxX) eMaxX = pt.x
      if (pt.y > eMaxY) eMaxY = pt.y
    }
    const edgeBounds: Rect = {
      x: eMinX - 48,
      y: eMinY - 24,
      width: Math.max(96, eMaxX - eMinX + 96),
      height: Math.max(48, eMaxY - eMinY + 48)
    }

    const placedEdge: PlacedDataFlowPath = {
      id: path.id,
      path,
      p0,
      cp1,
      cp2,
      p3,
      samples,
      ...(routedViaSamples ? { routedViaSamples: true } : {}),
      mid,
      endAngle,
      badgeText,
      bounds: edgeBounds
    }
    placedPaths.push(placedEdge)
    pathById.set(path.id, placedEdge)
  }

  const placedAnnotations = placeCanvasAnnotations(layout)

  // Compute scene bounding box
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const comp of placedComponents) {
    minX = Math.min(minX, comp.x)
    minY = Math.min(minY, comp.y)
    maxX = Math.max(maxX, comp.x + comp.width)
    maxY = Math.max(maxY, comp.y + comp.height)
  }
  for (const edge of placedPaths) {
    for (const pt of edge.samples) {
      minX = Math.min(minX, pt.x)
      minY = Math.min(minY, pt.y)
      maxX = Math.max(maxX, pt.x)
      maxY = Math.max(maxY, pt.y)
    }
  }
  for (const ann of placedAnnotations) {
    minX = Math.min(minX, ann.x)
    minY = Math.min(minY, ann.y)
    maxX = Math.max(maxX, ann.x + ann.width)
    maxY = Math.max(maxY, ann.y + ann.height)
  }

  const bounds: Rect = Number.isFinite(minX)
    ? { x: minX - 48, y: minY - 48, width: Math.max(320, maxX - minX + 96), height: Math.max(220, maxY - minY + 96) }
    : { x: 0, y: 0, width: 640, height: 360 }

  // Precompute non-error outgoing path count per source once per scene (eliminates O(E^2) scan in SsisCanvasEngine, P1-33).
  const nonErrorOutCountBySource = new Map<string, number>()
  for (const edge of placedPaths) {
    if (!edge.path.isErrorOutput) {
      const srcId = edge.path.sourceComponentId
      nonErrorOutCountBySource.set(srcId, (nonErrorOutCountBySource.get(srcId) ?? 0) + 1)
    }
  }

  return { components: placedComponents, componentById, paths: placedPaths, pathById, nonErrorOutCountBySource, annotations: placedAnnotations, bounds, wrapped: defaults?.wrapped ?? false }
}

const PATH_PILL_GAP = 6
export const PATH_PILL_HEIGHT = 18
const overlapsRect = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

/**
 * Where a path's pill of `width` by `height` goes: on the middle of the path, or, where it would cover a component there,
 * clear above or below the components, whichever is nearer. `taken` are the pills placed before it, which a moved pill
 * keeps clear of too.
 */
export function placePathPill(components: readonly Rect[], mid: Point, width: number, height: number, taken: Iterable<Rect> = []): Rect {
  const x = mid.x - width / 2, onPath: Rect = { x, y: mid.y - height / 2, width, height }
  if (!components.some(component => overlapsRect(component, onPath))) return onPath
  const obstacles = [...components, ...taken].filter(item => item.x < x + width && x < item.x + item.width)
  const clear = (up: boolean): Rect => {
    let rect = onPath
    // Each step passes at least one obstacle for good, as it only ever moves one way.
    for (let step = 0; step <= obstacles.length; step++) {
      const hit = obstacles.find(item => overlapsRect(item, rect))
      if (!hit) break
      rect = { ...rect, y: up ? hit.y - PATH_PILL_GAP - height : hit.y + hit.height + PATH_PILL_GAP }
    }
    return rect
  }
  const above = clear(true), below = clear(false)
  return onPath.y - above.y <= below.y - onPath.y ? above : below
}

/** Room for the pill each path can get while a run counts its rows, whether or not it has one now. */
export function pathPillRoom(scene: DataFlowScene): readonly Rect[] {
  const taken: Rect[] = []
  for (const { mid } of scene.paths) taken.push(placePathPill(scene.components, mid, 110, PATH_PILL_HEIGHT, taken))
  return taken
}

/** `pills`: where the canvas drew the paths' pills, for those it drew. */
export function hitTestDataFlowScene(scene: DataFlowScene, worldX: number, worldY: number, pills?: ReadonlyMap<string, Rect>): DataFlowHitTarget {
  // 1. Column pills (bbox-rejected per component before scanning pills, M-07)
  for (let i = scene.components.length - 1; i >= 0; i--) {
    const comp = scene.components[i]!
    if (comp.pills.length === 0) continue
    if (worldX < comp.x || worldX > comp.x + comp.width || worldY < comp.y + DF_CARD_HEADER_HEIGHT || worldY > comp.y + comp.height) {
      continue
    }
    for (const pill of comp.pills) {
      const r = pill.rect
      if (worldX >= r.x && worldX <= r.x + r.width && worldY >= r.y && worldY <= r.y + r.height) {
        if (pill.isOverflowBadge) {
          return { kind: 'columnPill', componentId: comp.id, lineageId: '__overflow__' }
        }
        if (pill.lineageId) {
          return { kind: 'columnPill', componentId: comp.id, lineageId: pill.lineageId }
        }
      }
    }
  }

  // 2. Output & Input ports (with generous hit radius)
  const portHitR = DF_PORT_RADIUS + 5
  const portHitRSq = portHitR * portHitR
  for (let i = scene.components.length - 1; i >= 0; i--) {
    const comp = scene.components[i]!
    if (worldX < comp.x - portHitR || worldX > comp.x + comp.width + portHitR || worldY < comp.y - portHitR || worldY > comp.y + comp.height + portHitR) {
      continue
    }
    if (comp.dataOutputPort) {
      const dx = worldX - comp.dataOutputPort.x
      const dy = worldY - comp.dataOutputPort.y
      if (dx * dx + dy * dy <= portHitRSq) return { kind: 'port', componentId: comp.id, port: 'dataOut' }
    }
    if (comp.errorOutputPort) {
      const dx = worldX - comp.errorOutputPort.x
      const dy = worldY - comp.errorOutputPort.y
      if (dx * dx + dy * dy <= portHitRSq) return { kind: 'port', componentId: comp.id, port: 'errorOut' }
    }
    if (comp.inputPort) {
      const dx = worldX - comp.inputPort.x
      const dy = worldY - comp.inputPort.y
      if (dx * dx + dy * dy <= portHitRSq) return { kind: 'port', componentId: comp.id, port: 'in' }
    }
  }

  // 3. Component cards (front-to-back)
  for (let i = scene.components.length - 1; i >= 0; i--) {
    const comp = scene.components[i]!
    if (worldX >= comp.x && worldX <= comp.x + comp.width && worldY >= comp.y && worldY <= comp.y + comp.height) {
      return { kind: 'component', componentId: comp.id }
    }
  }

  // 4. Paths (midpoint pill box hit-test + bbox-rejected cubic Bézier polyline hit-test, M-07)
  for (let i = scene.paths.length - 1; i >= 0; i--) {
    const edge = scene.paths[i]!
    const pill = pills?.get(edge.id)
    if (pill) {
      if (worldX >= pill.x && worldX <= pill.x + pill.width && worldY >= pill.y - 4 && worldY <= pill.y + pill.height + 4) return { kind: 'path', pathId: edge.id }
      continue
    }
    const pillHalfW = edge.badgeText ? Math.max(38, Math.ceil(edge.badgeText.length * 3.8) + 18) : 34
    if (Math.abs(worldX - edge.mid.x) <= pillHalfW && Math.abs(worldY - edge.mid.y) <= 13) {
      return { kind: 'path', pathId: edge.id }
    }
  }
  const maxDistSq = DF_HIT_EDGE_DISTANCE * DF_HIT_EDGE_DISTANCE
  let bestPathId: string | null = null
  let bestDistSq = maxDistSq
  for (const edge of scene.paths) {
    const eb = edge.bounds
    if (worldX < eb.x || worldX > eb.x + eb.width || worldY < eb.y || worldY > eb.y + eb.height) {
      continue
    }
    for (let i = 1; i < edge.samples.length; i++) {
      const dSq = distToSegmentSq(worldX, worldY, edge.samples[i - 1]!, edge.samples[i]!)
      if (dSq <= bestDistSq) {
        bestDistSq = dSq
        bestPathId = edge.id
      }
    }
  }
  if (bestPathId) return { kind: 'path', pathId: bestPathId }

  return { kind: 'canvas' }
}

export function componentsInMarquee(scene: DataFlowScene, marquee: Rect): string[] {
  const left = Math.min(marquee.x, marquee.x + marquee.width)
  const right = Math.max(marquee.x, marquee.x + marquee.width)
  const top = Math.min(marquee.y, marquee.y + marquee.height)
  const bottom = Math.max(marquee.y, marquee.y + marquee.height)

  const hits: string[] = []
  for (const comp of scene.components) {
    if (comp.x + comp.width >= left && comp.x <= right && comp.y + comp.height >= top && comp.y <= bottom) {
      hits.push(comp.id)
    }
  }
  return hits
}

export function moveComponentsLayoutOnly(
  components: readonly SsisDataFlowComponentDto[],
  paths: readonly SsisDataFlowPathDto[],
  layout: SsisCanvasLayoutDto,
  selectedIds: ReadonlySet<string>,
  dx: number,
  dy: number
): SsisCanvasLayoutDto {
  if (selectedIds.size === 0 || (dx === 0 && dy === 0)) return layout
  const scene = buildDataFlowScene(components, paths, layout)
  const nextNodes: Record<string, SsisNodeGeometryDto> = { ...layout.nodes }
  // Only components without any saved position are wrapped, so the first one saved takes the others along.
  const others = scene.wrapped ? scene.components.filter(comp => !selectedIds.has(comp.id)) : []
  for (const { id, refId, x, y, width } of others) nextNodes[refId || id] = { x, y, width, height: DF_CARD_HEADER_HEIGHT }
  for (const id of selectedIds) {
    const placed = scene.componentById.get(id)
    if (!placed) continue
    const key = placed.refId || placed.id
    nextNodes[key] = {
      x: Math.round(placed.x + dx),
      y: Math.round(placed.y + dy),
      width: placed.width,
      height: placed.height
    }
  }
  return { ...layout, nodes: nextNodes }
}

/**
 * Finishes a drop: the dropped components move to the nearest free spot, and the ones already there stay where `before`
 * drew them. `after` is the change with the dropped components saved where they were let go.
 */
export function settleDroppedComponents(before: DataFlowModelState, after: DataFlowModelState, droppedIds: ReadonlySet<string>): DataFlowModelState {
  const was = buildDataFlowScene(before.components, before.paths, before.layout)
  const now = buildDataFlowScene(after.components, after.paths, after.layout)
  const nodes: Record<string, SsisNodeGeometryDto> = { ...after.layout.nodes }
  const save = (comp: PlacedDataFlowComponent, x: number, y: number) => {
    nodes[comp.refId || comp.id] = { x: Math.round(x), y: Math.round(y), width: comp.width, height: comp.height }
  }
  const dropped = now.components.filter(comp => droppedIds.has(comp.id)).map(comp => {
    const saved = findDataFlowGeometry(comp, after.layout.nodes, new Map())
    return { comp, rect: { x: saved?.x ?? comp.x, y: saved?.y ?? comp.y, width: comp.width, height: comp.height } }
  })
  if (dropped.length === 0) return after
  const others = now.components.filter(comp => !droppedIds.has(comp.id)).map(comp => was.componentById.get(comp.id) ?? comp)
  const offset = nearestFreeOffset(dropped.map(card => card.rect), others, CARD_SPACING)
  const placed = [...others, ...dropped.map(({ comp, rect }) => ({ ...comp, x: Math.round(rect.x + offset.x), y: Math.round(rect.y + offset.y) }))]
  if (offset.x === 0 && offset.y === 0) return holdComponentsInPlace(after, placed)
  for (const { comp, rect } of dropped) save(comp, rect.x + offset.x, rect.y + offset.y)
  return holdComponentsInPlace({ ...after, layout: { ...after.layout, nodes } }, placed)
}

/** After this many looks at what still moves, all cards are held at once, so that the work stays bounded in any Data Flow. */
const MAX_LOOKS = 12

/**
 * Keeps components where they stood. An automatic layout follows the paths and makes room for a new component, and separating
 * compact cards starts from their saved positions, so a change can move components it is not about. One that would move is
 * saved where it stood.
 */
function holdComponentsInPlace(after: DataFlowModelState, places: readonly PlacedDataFlowComponent[]): DataFlowModelState {
  const nodes: Record<string, SsisNodeGeometryDto> = { ...after.layout.nodes }
  const lowerNodes = lowerCaseNodes(after.layout.nodes), held = new Set<string>()
  // Holding one can change what separates the others, so look again until all of them stay. Each look costs a whole scene.
  for (let look = 1; ; look++) {
    const next = buildDataFlowScene(after.components, after.paths, { ...after.layout, nodes: { ...nodes } })
    const strayed = places.filter(stood => {
      const comp = next.componentById.get(stood.id)
      return comp && (comp.x !== stood.x || comp.y !== stood.y)
    })
    if (strayed.length === 0) break
    // One that is held already is pushed by another that is drawn in its place only because it was pushed there itself: hold them all.
    const loose = strayed.filter(stood => !held.has(stood.id)), more = loose.length > 0 && look < MAX_LOOKS ? loose : places.filter(stood => !held.has(stood.id))
    if (more.length === 0) break
    for (const stood of more) {
      held.add(stood.id)
      // Not the height its columns give it now: the scene adds that, and a saved one would stay when the columns go.
      const height = findDataFlowGeometry(stood, after.layout.nodes, lowerNodes)?.height ?? DF_CARD_HEADER_HEIGHT
      nodes[stood.refId || stood.id] = { x: Math.round(stood.x), y: Math.round(stood.y), width: stood.width, height }
    }
  }
  return held.size > 0 ? { ...after, layout: { ...after.layout, nodes } } : after
}

/** A connected card that grew may move this far; past it, the cards in its way make room, as they do in its row or column. */
const NEAR_MOVE = 96
/** More grown cards than this make room together, in one pass over the Data Flow instead of one for each. */
const MANY_GROWN = 50

/**
 * Finishes a change that can make cards taller: an edit, or the answer of a save. All others stay where `before` drew them, and so
 * does a card that still has room. One that has not moves to the nearest free spot, but is not torn out of its flow: where that spot
 * is far from a connected card, its neighbours move a little instead.
 */
export function settleGrownComponents(before: DataFlowModelState, after: DataFlowModelState): DataFlowModelState {
  if (before.components.length === 0 || after.components.length === 0) return after
  const was = buildDataFlowScene(before.components, before.paths, before.layout)
  const now = buildDataFlowScene(after.components, after.paths, after.layout)

  // A save gives a renamed component another id, which may even have been another component's before.
  const prior = new Map<string, PlacedDataFlowComponent>()
  for (const placed of was.components) {
    const saved = findSavedComponent(after.components, placed.component)
    if (saved && !prior.has(saved.id)) prior.set(saved.id, placed)
  }
  const moved = (comp: PlacedDataFlowComponent, place: Rect | undefined) => !place || comp.x !== place.x || comp.y !== place.y
  if (!now.components.some(comp => moved(comp, prior.get(comp.id)))) return after

  /** Where each card goes: at first where it was, as large as it is now. */
  const places = new Map<string, Rect>(now.components.map(comp => {
    const { x, y } = prior.get(comp.id) ?? comp
    return [comp.id, { x, y, width: comp.width, height: comp.height }]
  }))
  const connected = new Set(after.paths.flatMap(path => [path.sourceComponentId, path.targetComponentId]).map(id => now.componentById.get(id)?.id))
  const grown = now.components.filter(comp => {
    const prev = prior.get(comp.id)
    return !prev || comp.width > prev.width || comp.height > prev.height
  }).map(comp => comp.id)
  // From the top, because of two cards that grew it is the upper one that reaches the lower.
  grown.sort((a, b) => places.get(a)!.y - places.get(b)!.y || places.get(a)!.x - places.get(b)!.x || a.localeCompare(b))
  const push = (moves: ReadonlyMap<string, Point>) => {
    for (const [id, move] of moves) places.set(id, { ...places.get(id)!, x: places.get(id)!.x + move.x, y: places.get(id)!.y + move.y })
  }
  if (grown.length > MANY_GROWN) push(makeRoomFor(new Set(grown), places, CARD_SPACING))
  else for (const id of grown) {
    const place = places.get(id)!
    const { x, y } = nearestFreeOffset([place], [...places].filter(([other]) => other !== id).map(([, rect]) => rect), CARD_SPACING, undefined, true)
    const distance = Math.hypot(x, y)
    if (distance === 0) continue
    const room = connected.has(id) && distance > NEAR_MOVE ? makeRoomFor(new Set([id]), places, CARD_SPACING) : undefined
    if (room && [...room.values()].every(move => Math.hypot(move.x, move.y) < distance)) {
      push(room)
    } else {
      places.set(id, { ...place, x: place.x + x, y: place.y + y })
    }
  }

  return holdComponentsInPlace(after, now.components.map(comp => ({ ...comp, ...places.get(comp.id)! })))
}

export function autoLayoutDataFlowOnly(
  components: readonly SsisDataFlowComponentDto[],
  paths: readonly SsisDataFlowPathDto[],
  layout: SsisCanvasLayoutDto
): SsisCanvasLayoutDto {
  const emptyLayout: SsisCanvasLayoutDto = { nodes: {}, annotations: layout.annotations, ...(layout.viewport ? { viewport: layout.viewport } : {}) }
  const autoScene = buildDataFlowScene(components, paths, emptyLayout)
  const nextNodes: Record<string, SsisNodeGeometryDto> = {}
  for (const comp of autoScene.components) {
    const key = comp.refId || comp.id
    nextNodes[key] = { x: comp.x, y: comp.y, width: comp.width, height: comp.height }
  }
  return { ...layout, nodes: nextNodes }
}

function allocateUniqueComponentIdentity(
  components: readonly SsisDataFlowComponentDto[],
  baseName: string,
  taskRefId: string,
  startSuffix = 1
): { readonly name: string; readonly refId: string } {
  const takenNames = new Set(components.map(c => c.name.toLowerCase()))
  const takenRefs = new Set<string>()
  for (const c of components) {
    if (c.id) takenRefs.add(c.id.toLowerCase())
    if (c.refId) takenRefs.add(c.refId.toLowerCase())
  }
  let name = baseName
  let refId = `${taskRefId}\\${name}`
  let n = startSuffix
  while (takenNames.has(name.toLowerCase()) || takenRefs.has(refId.toLowerCase())) {
    name = `${baseName} ${n++}`
    refId = `${taskRefId}\\${name}`
  }
  return { name, refId }
}

function buildInputDetailsFromEndpoints(
  inputs: readonly SsisDataFlowEndpointDto[],
  hasSideEffects: boolean
): readonly SsisDataFlowInputDetailDto[] {
  return inputs.map(inp => ({
    id: inp.id,
    refId: inp.refId,
    name: inp.name,
    ...(hasSideEffects ? { hasSideEffects: true } : {}),
    inputColumns: [],
    externalMetadataColumns: []
  }))
}

function buildOutputDetailsFromEndpoints(
  outputs: readonly SsisDataFlowEndpointDto[]
): readonly SsisDataFlowOutputDetailDto[] {
  return outputs.map(out => ({
    id: out.id,
    refId: out.refId,
    name: out.name,
    isErrorOut: out.isErrorOut,
    ...(out.synchronousInputId ? { synchronousInputId: out.synchronousInputId } : {}),
    outputColumns: out.isErrorOut
      ? [
          {
            id: `${out.refId}.Columns[ErrorCode]`,
            refId: `${out.refId}.Columns[ErrorCode]`,
            name: 'ErrorCode',
            lineageId: `${out.refId}.Columns[ErrorCode]`,
            dataType: 'i4'
          },
          {
            id: `${out.refId}.Columns[ErrorColumn]`,
            refId: `${out.refId}.Columns[ErrorColumn]`,
            name: 'ErrorColumn',
            lineageId: `${out.refId}.Columns[ErrorColumn]`,
            dataType: 'i4'
          }
        ]
      : [],
    externalMetadataColumns: []
  }))
}

/** The columns of a component that an editor changed. */
function columnsAfterEdit(state: DataFlowModelState, existing: SsisDataFlowComponentDto, updated: SsisDataFlowComponentDto): readonly SsisDataFlowColumnDto[] {
  if (!updated.outputDetails || (!updated.inputDetails && updated.inputs.length > 0)) return updated.columns
  const known = new Map<string, SsisDataFlowColumnDto>()
  for (const comp of state.components) for (const col of comp.columns) if (col.originComponentId === comp.id) known.set(col.lineageId.toLowerCase(), col)
  for (const col of [...existing.columns, ...updated.columns]) known.set(col.lineageId.toLowerCase(), col)
  const columns = columnsOnCard(updated, known)
  // One without columns of its own shows those that arrive, which passOnColumns sees to.
  return columns.length > 0 ? columns : existing.columns
}

/**
 * Finishes an edit of a component or a path, which can change what columns arrive where: the cards that show them are as high now as
 * after the save, the paths count them, and what became taller finds room.
 */
function passOnColumns(before: DataFlowModelState, after: DataFlowModelState): DataFlowModelState {
  return settleGrownComponents(before, { ...after, ...withArrivingColumns(before, after) })
}

function measureCardHeight(componentId: string, columns: readonly SsisDataFlowColumnDto[], width = DF_CARD_WIDTH): number {
  const { sectionHeight } = layoutColumnPills(componentId, columns, 0, 0, width)
  return DF_CARD_HEADER_HEIGHT + sectionHeight
}

export interface AddDataFlowComponentOptions {
  readonly scriptRole?: SsisDataFlowRole
  readonly nameOverride?: string
}

function newScriptComponentProjectName(): string {
  const hex = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replaceAll('-', '').toLowerCase()
    : 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16))
  return `SC_${hex}`
}

export function addDataFlowComponentFromToolbox(
  state: DataFlowModelState,
  kind: SsisDataFlowComponentKind,
  position: Point,
  taskRefId: string,
  options?: AddDataFlowComponentOptions
): { readonly state: DataFlowModelState; readonly created: SsisDataFlowComponentDto } {
  const spec = dataFlowToolboxItemForKind(kind)
  const preferredBase = options?.nameOverride?.trim()
  const baseName = preferredBase && isValidSsisObjectName(preferredBase) ? preferredBase : spec.defaultName
  const { name, refId } = allocateUniqueComponentIdentity(state.components, baseName, taskRefId, 1)

  if (kind === 'ScriptComponent') {
    const role: SsisDataFlowRole = options?.scriptRole ?? 'Transform'
    const inputRef = `${refId}.Inputs[Input 0]`
    const outputRef = `${refId}.Outputs[Output 0]`
    const errorOutRef = `${refId}.Outputs[Script Component Error Output]`

    const inputs: SsisDataFlowComponentDto['inputs'] = role === 'Source'
      ? []
      : [{
          id: inputRef,
          refId: inputRef,
          name: 'Input 0',
          isErrorOut: false,
          columnCount: 0
        }]

    const outputs: SsisDataFlowComponentDto['outputs'][number][] = role === 'Source'
      ? [{
          id: outputRef,
          refId: outputRef,
          name: 'Output 0',
          isErrorOut: false,
          columnCount: 0
        }]
      : role === 'Transform'
        ? [
            {
              id: outputRef,
              refId: outputRef,
              name: 'Output 0',
              isErrorOut: false,
              synchronousInputId: inputRef,
              columnCount: 0
            },
            {
              id: errorOutRef,
              refId: errorOutRef,
              name: 'Script Component Error Output',
              isErrorOut: true,
              synchronousInputId: inputRef,
              columnCount: 2
            }
          ]
        : []

    const inputDetails = buildInputDetailsFromEndpoints(inputs, role === 'Destination')
    const outputDetails = buildOutputDetailsFromEndpoints(outputs)
    const columns = columnsOnCard({ id: refId, name, inputDetails, outputDetails })

    const created: SsisDataFlowComponentDto = {
      id: refId,
      refId,
      name,
      componentClassId: 'Microsoft.ManagedComponentHost',
      kind: 'ScriptComponent',
      role,
      displayLabel: spec.label,
      inputs,
      outputs,
      inputDetails,
      outputDetails,
      columns,
      properties: [
        { name: 'UserComponentTypeName', value: 'Microsoft.ScriptComponentHost', dataType: 'System.String' },
        { name: 'VSTAProjectName', value: newScriptComponentProjectName(), dataType: 'System.String' },
        { name: 'ScriptLanguage', value: 'CSharp', dataType: 'System.String' }
      ]
    }

    const nextLayout: SsisCanvasLayoutDto = {
      ...state.layout,
      nodes: {
        ...state.layout.nodes,
        [refId]: {
          x: Math.round(position.x),
          y: Math.round(position.y),
          width: DF_CARD_WIDTH,
          height: measureCardHeight(refId, columns)
        }
      }
    }

    const next: DataFlowModelState = {
      ...state,
      components: [...state.components, created],
      paths: state.paths,
      layout: nextLayout
    }
    return { created, state: settleDroppedComponents(state, next, new Set([created.id])) }
  }

  const isAsync = kind === 'Aggregate' || kind === 'MergeJoin' || kind === 'Sort' || kind === 'UnionAll'
  const inputs: SsisDataFlowComponentDto['inputs'] = spec.role === 'Source'
    ? []
    : kind === 'MergeJoin'
      ? [
          {
            id: `${refId}.Inputs[Merge Join Left Input]`,
            refId: `${refId}.Inputs[Merge Join Left Input]`,
            name: 'Merge Join Left Input',
            isErrorOut: false,
            columnCount: 0
          },
          {
            id: `${refId}.Inputs[Merge Join Right Input]`,
            refId: `${refId}.Inputs[Merge Join Right Input]`,
            name: 'Merge Join Right Input',
            isErrorOut: false,
            columnCount: 0
          }
        ]
      : kind === 'UnionAll'
        ? [
            {
              id: `${refId}.Inputs[Union All Input 1]`,
              refId: `${refId}.Inputs[Union All Input 1]`,
              name: 'Union All Input 1',
              isErrorOut: false,
              columnCount: 0
            },
            {
              id: `${refId}.Inputs[Union All Input 2]`,
              refId: `${refId}.Inputs[Union All Input 2]`,
              name: 'Union All Input 2',
              isErrorOut: false,
              columnCount: 0
            }
          ]
        : [{
            id: `${refId}.Inputs[${spec.defaultName} Input]`,
            refId: `${refId}.Inputs[${spec.defaultName} Input]`,
            name: `${spec.defaultName} Input`,
            isErrorOut: false,
            columnCount: 0
          }]
  const syncInputId = !isAsync && inputs.length > 0 ? inputs[0]!.refId : undefined

  const outputs: SsisDataFlowComponentDto['outputs'][number][] = []
  if (spec.role !== 'Destination') {
    const outName = kind === 'Lookup'
      ? 'Lookup Match Output'
      : kind === 'ConditionalSplit'
        ? 'Conditional Split Default Output'
      : kind === 'Multicast'
        ? 'Multicast Output 1'
        : `${spec.defaultName} Output`
    outputs.push({
      id: `${refId}.Outputs[${outName}]`,
      refId: `${refId}.Outputs[${outName}]`,
      name: outName,
      isErrorOut: false,
      ...(syncInputId ? { synchronousInputId: syncInputId } : {}),
      columnCount: kind === 'Aggregate' ? 1 : 0
    })
    // H-17: Lookup from toolbox includes both Match and No Match outputs so secondary branches wire cleanly.
    if (kind === 'Lookup') {
      outputs.push({
        id: `${refId}.Outputs[Lookup No Match Output]`,
        refId: `${refId}.Outputs[Lookup No Match Output]`,
        name: 'Lookup No Match Output',
        isErrorOut: false,
        ...(syncInputId ? { synchronousInputId: syncInputId } : {}),
        columnCount: 0
      })
    }
  }
  if (!['Multicast', 'UnionAll', 'RowCount', 'CopyColumn', 'Sort', 'Aggregate', 'MergeJoin', 'FlatFileDestination'].includes(kind)) {
    const errName = `${spec.defaultName} Error Output`
    outputs.push({
      id: `${refId}.Outputs[${errName}]`,
      refId: `${refId}.Outputs[${errName}]`,
      name: errName,
      isErrorOut: true,
      ...(syncInputId ? { synchronousInputId: syncInputId } : {}),
      columnCount: 2
    })
  }

  // C-07: Populate inputDetails & outputDetails on creation so toComponentEdits() persists exact endpoints on Save.
  const inputDetails = buildInputDetailsFromEndpoints(inputs, spec.role === 'Destination')
  const outputDetails = buildOutputDetailsFromEndpoints(outputs).map(out => {
    if (out.isErrorOut) return out
    if (kind === 'ConditionalSplit') return { ...out, properties: [{ name: 'IsDefaultOut', dataType: 'System.Boolean', value: 'true' }] }
    // SSIS requires an aggregation. Count all rows needs no selected input column.
    if (kind === 'Aggregate') {
      const id = `${out.refId}.Columns[RowCount]`
      return { ...out, outputColumns: [{ id, refId: id, lineageId: id, name: 'RowCount', dataType: 'ui8',
        properties: [{ name: 'AggregationType', dataType: 'System.UInt32', value: '2' }] }] }
    }
    return out
  })
  const columns = columnsOnCard({ id: refId, name, inputDetails, outputDetails })

  const created: SsisDataFlowComponentDto = {
    id: refId,
    refId,
    name,
    componentClassId: spec.componentClassId,
    ...(spec.userComponentTypeName ? {
      properties: [{ name: 'UserComponentTypeName', value: spec.userComponentTypeName, dataType: 'System.String' }]
    } : {}),
    kind: spec.kind,
    role: spec.role,
    displayLabel: spec.label,
    inputs,
    outputs,
    inputDetails,
    outputDetails,
    columns
  }

  const nextLayout: SsisCanvasLayoutDto = {
    ...state.layout,
    nodes: {
      ...state.layout.nodes,
      [refId]: {
        x: Math.round(position.x),
        y: Math.round(position.y),
        width: DF_CARD_WIDTH,
        height: measureCardHeight(refId, columns)
      }
    }
  }

  const next: DataFlowModelState = { ...state, components: [...state.components, created], layout: nextLayout }
  return { created, state: settleDroppedComponents(state, next, new Set([created.id])) }
}

/** Inserts a dynamically discovered 3rd-party / Feature Pack Data Flow component onto the canvas (PR 3C-5). */
export function addDataFlowExtensionFromToolbox(
  state: DataFlowModelState,
  extension: SsisExtensionComponentView,
  position: Point,
  taskRefId: string
): { readonly state: DataFlowModelState; readonly created: SsisDataFlowComponentDto } {
  const role: SsisDataFlowRole = extension.role === 'source'
    ? 'Source'
    : extension.role === 'destination'
      ? 'Destination'
      : 'Transform'
  const knownKind = installedComponentKind(extension.creationName)
  const kind: SsisDataFlowComponentKind = knownKind ?? (role === 'Source'
    ? 'CustomSource'
    : role === 'Destination'
      ? 'CustomDestination'
      : 'Other')
  const baseName = extension.name.trim() || 'Custom Component'

  const { name, refId } = allocateUniqueComponentIdentity(state.components, baseName, taskRefId, 1)
  const inputs: SsisDataFlowComponentDto['inputs'] = role === 'Source' ? [] : [{
    id: `${refId}.Inputs[${baseName} Input]`,
    refId: `${refId}.Inputs[${baseName} Input]`,
    name: `${baseName} Input`,
    isErrorOut: false,
    columnCount: 0
  }]
  const syncInputId = inputs.length > 0 ? inputs[0]!.refId : undefined

  const outputs: SsisDataFlowComponentDto['outputs'][number][] = []
  if (role !== 'Destination') {
    const outName = `${baseName} Output`
    outputs.push({
      id: `${refId}.Outputs[${outName}]`,
      refId: `${refId}.Outputs[${outName}]`,
      name: outName,
      isErrorOut: false,
      ...(syncInputId ? { synchronousInputId: syncInputId } : {}),
      columnCount: 0
    })
  }
  // Row Count and Copy Column have no error output.
  if (!knownKind) {
    const errName = `${baseName} Error Output`
    outputs.push({
      id: `${refId}.Outputs[${errName}]`,
      refId: `${refId}.Outputs[${errName}]`,
      name: errName,
      isErrorOut: true,
      ...(syncInputId ? { synchronousInputId: syncInputId } : {}),
      columnCount: 2
    })
  }

  // Managed .NET Data Flow components (assembly-qualified type names containing ',') wrap inside Microsoft.ManagedComponentHost
  // with UserComponentTypeName so DTExec / ManagedDTS loads them natively!
  const isManagedAssembly = extension.creationName.includes(',')
  const componentClassId = isManagedAssembly ? 'Microsoft.ManagedComponentHost' : extension.creationName
  const properties = isManagedAssembly
    ? [{ name: 'UserComponentTypeName', dataType: 'System.String', value: extension.creationName }]
    : undefined

  // C-07: Populate inputDetails & outputDetails so extension paths never break on Save.
  const inputDetails = buildInputDetailsFromEndpoints(inputs, role === 'Destination')
  const outputDetails = buildOutputDetailsFromEndpoints(outputs)
  const columns = columnsOnCard({ id: refId, name, inputDetails, outputDetails })

  const created: SsisDataFlowComponentDto = {
    id: refId,
    refId,
    name,
    componentClassId,
    ...(extension.uiTypeName ? { uiTypeName: extension.uiTypeName } : {}),
    kind,
    role,
    displayLabel: baseName,
    ...(extension.description ? { description: extension.description } : {}),
    inputs,
    outputs,
    inputDetails,
    outputDetails,
    columns,
    ...(properties ? { properties } : {})
  }

  const nextLayout: SsisCanvasLayoutDto = {
    ...state.layout,
    nodes: {
      ...state.layout.nodes,
      [refId]: {
        x: Math.round(position.x),
        y: Math.round(position.y),
        width: DF_CARD_WIDTH,
        height: measureCardHeight(refId, columns)
      }
    }
  }

  const next: DataFlowModelState = { ...state, components: [...state.components, created], layout: nextLayout }
  return { created, state: settleDroppedComponents(state, next, new Set([created.id])) }
}

export function addDataFlowPath(
  state: DataFlowModelState,
  fromCompId: string,
  isErrorOutput: boolean,
  toCompId: string,
  taskRefId: string
): { readonly state: DataFlowModelState; readonly created?: SsisDataFlowPathDto } {
  if (fromCompId === toCompId) return { state }
  const src = state.components.find(c => c.id === fromCompId || c.refId === fromCompId)
  const dst = state.components.find(c => c.id === toCompId || c.refId === toCompId)
  if (!src || !dst) return { state }

  let nextComponents = state.components

  // H-17: Pick the next unoccupied output matching isErrorOutput; auto-expand Multicast outputs when all are wired.
  const occupiedOutputIds = new Set(state.paths.map(p => p.startId))
  const matchingOutputs = src.outputs.filter(o => o.isErrorOut === isErrorOutput)
  let outEp = matchingOutputs.find(o => !occupiedOutputIds.has(o.id))
  if (!outEp) {
    if (!isErrorOutput && src.kind === 'Multicast') {
      const srcRef = src.refId || src.id
      const syncInputId = src.inputs[0]?.refId ?? src.inputs[0]?.id
      let nextNum = matchingOutputs.length + 1
      let outputName = `Multicast Output ${nextNum}`
      let candidateId = `${srcRef}.Outputs[${outputName}]`
      while (src.outputs.some(o =>
        o.id === candidateId || o.name.toLowerCase() === outputName.toLowerCase()
      )) {
        nextNum += 1
        outputName = `Multicast Output ${nextNum}`
        candidateId = `${srcRef}.Outputs[${outputName}]`
      }
      const newOutput: SsisDataFlowEndpointDto = {
        id: candidateId,
        refId: candidateId,
        name: outputName,
        isErrorOut: false,
        ...(syncInputId ? { synchronousInputId: syncInputId } : {}),
        columnCount: 0
      }
      const newOutputDetail: SsisDataFlowOutputDetailDto = {
        id: candidateId,
        refId: candidateId,
        name: outputName,
        isErrorOut: false,
        ...(syncInputId ? { synchronousInputId: syncInputId } : {}),
        outputColumns: [],
        externalMetadataColumns: []
      }
      outEp = newOutput
      nextComponents = nextComponents.map(c => {
        if (c.id !== src.id) return c
        const baseDetails = c.outputDetails ?? buildOutputDetailsFromEndpoints(c.outputs)
        return {
          ...c,
          outputs: [...c.outputs, newOutput],
          outputDetails: [...baseDetails, newOutputDetail]
        }
      })
    } else if (matchingOutputs.length > 1 || src.kind === 'Lookup' || src.kind === 'ConditionalSplit') {
      // Multi-output component with all declared outputs already wired: never attach duplicate startId path.
      return { state }
    } else if (matchingOutputs.length === 1) {
      outEp = matchingOutputs[0]
    }
  }
  if (!outEp) return { state }

  // P2-11 & C-07: Support multi-input transforms (MergeJoin, UnionAll, etc.) by picking the first free input,
  // or auto-expanding UnionAll with a new `Union All Input N` endpoint in BOTH `inputs` and `inputDetails`!
  const occupiedInputIds = new Set(state.paths.map(p => p.endId))
  const currentDst = nextComponents.find(c => c.id === dst.id) ?? dst
  let inEp = currentDst.inputs.find(inp => !occupiedInputIds.has(inp.id))
  if (!inEp) {
    if (currentDst.kind === 'UnionAll') {
      const dstRef = currentDst.refId || currentDst.id
      let nextNum = currentDst.inputs.length + 1
      let inputName = `Union All Input ${nextNum}`
      let candidateId = `${dstRef}.Inputs[${inputName}]`
      while (currentDst.inputs.some(inp =>
        inp.id === candidateId || inp.name.toLowerCase() === inputName.toLowerCase()
      )) {
        nextNum += 1
        inputName = `Union All Input ${nextNum}`
        candidateId = `${dstRef}.Inputs[${inputName}]`
      }
      const newInput: SsisDataFlowEndpointDto = {
        id: candidateId,
        refId: candidateId,
        name: inputName,
        isErrorOut: false,
        columnCount: 0
      }
      const newInputDetail: SsisDataFlowInputDetailDto = {
        id: candidateId,
        refId: candidateId,
        name: inputName,
        inputColumns: [],
        externalMetadataColumns: []
      }
      inEp = newInput
      nextComponents = nextComponents.map(c => {
        if (c.id !== currentDst.id) return c
        const baseDetails = c.inputDetails ?? buildInputDetailsFromEndpoints(c.inputs, c.role === 'Destination')
        return {
          ...c,
          inputs: [...c.inputs, newInput],
          inputDetails: [...baseDetails, newInputDetail]
        }
      })
    } else if (currentDst.inputs.length > 0 && currentDst.kind !== 'MergeJoin') {
      inEp = currentDst.inputs[0]
    }
  }
  if (!inEp) return { state }

  // Prevent exact duplicate output -> input path
  if (state.paths.some(p => p.startId === outEp.id && p.endId === inEp.id)) return { state }

  const baseName = `${outEp.name} -> ${currentDst.name}`
  const existingPathNames = new Set(state.paths.map(p => p.name.toLowerCase()))
  let name = baseName
  let suffix = 2
  while (existingPathNames.has(name.toLowerCase())) {
    name = `${baseName} (${suffix++})`
  }
  const refId = `${taskRefId}.Paths[${name}]`
  const created: SsisDataFlowPathDto = {
    id: refId,
    refId,
    name,
    startId: outEp.id,
    endId: inEp.id,
    sourceComponentId: src.id,
    sourceOutputId: outEp.id,
    sourceOutputName: outEp.name,
    targetComponentId: currentDst.id,
    targetInputId: inEp.id,
    targetInputName: inEp.name,
    isErrorOutput: outEp.isErrorOut,
    carriedLineageIds: []
  }
  const next = passOnColumns(state, {
    ...state,
    components: nextComponents,
    paths: [...state.paths, created]
  })
  return { created: next.paths.at(-1)!, state: next }
}

export function deleteDataFlowSelection(
  state: DataFlowModelState,
  componentIds: ReadonlySet<string>,
  pathIds: ReadonlySet<string>
): DataFlowModelState {
  if (componentIds.size === 0 && pathIds.size === 0) return state
  const nextComponents = state.components.filter(c => !componentIds.has(c.id))
  const removedPathIds = new Set<string>(pathIds)
  const nextPaths = state.paths.filter(p => {
    const keep = !pathIds.has(p.id)
      && !componentIds.has(p.sourceComponentId)
      && !componentIds.has(p.targetComponentId)
    if (!keep) removedPathIds.add(p.id)
    return keep
  })
  const nextNodes: Record<string, SsisNodeGeometryDto> = { ...state.layout.nodes }
  for (const comp of state.components) {
    if (componentIds.has(comp.id)) {
      delete nextNodes[comp.refId]
      delete nextNodes[comp.id]
    }
  }
  // P1-18: Prune stale traces & diagnostics for deleted components/paths instead of dropping them to undefined.
  let nextTraces: Record<string, SsisColumnTraceDto> | undefined
  if (state.tracesByLineageId) {
    nextTraces = {}
    for (const [lid, trace] of Object.entries(state.tracesByLineageId)) {
      if (componentIds.has(trace.originComponentId)) continue
      const filteredHops = trace.hops.filter(h => !componentIds.has(h.componentId))
      if (filteredHops.length === 0) continue
      nextTraces[lid] = {
        ...trace,
        upstreamComponentIds: trace.upstreamComponentIds.filter(id => !componentIds.has(id)),
        downstreamComponentIds: trace.downstreamComponentIds.filter(id => !componentIds.has(id)),
        highlightedComponentIds: trace.highlightedComponentIds.filter(id => !componentIds.has(id)),
        highlightedPathIds: trace.highlightedPathIds.filter(id => !removedPathIds.has(id)),
        errorBranchPathIds: trace.errorBranchPathIds.filter(id => !removedPathIds.has(id)),
        hops: filteredHops,
        diagnostics: trace.diagnostics.filter(d => !d.componentId || !componentIds.has(d.componentId))
      }
    }
  }
  const nextDiagnostics = state.diagnostics
    ? state.diagnostics.filter(d => !d.componentId || !componentIds.has(d.componentId))
    : undefined
  return passOnColumns(state, {
    components: nextComponents,
    paths: nextPaths,
    layout: { ...state.layout, nodes: nextNodes },
    ...(nextTraces !== undefined ? { tracesByLineageId: nextTraces } : {}),
    ...(nextDiagnostics !== undefined ? { diagnostics: nextDiagnostics } : {})
  })
}

function cascadeComponentRefId(value: string, oldRefId: string, newRefId: string): string {
  if (!oldRefId || !newRefId || oldRefId === newRefId) return value
  if (value === oldRefId) return newRefId
  if (value.startsWith(`${oldRefId}\\`)) return `${newRefId}${value.slice(oldRefId.length)}`
  if (value.startsWith(`${oldRefId}.`)) return `${newRefId}${value.slice(oldRefId.length)}`
  return value
}

/**
 * Gives RefIds the names their components have now, from the RefId of each component before and after. A name can start with
 * another and a dot (`Load` and `Load.v2`), so a RefId belongs to the longest that fits: list those that keep theirs too.
 */
export function refIdRenamer(components: readonly (readonly [before: string, after: string])[]): (value: string) => string {
  const renamed = components.filter(([before, after]) => before && after && before !== after)
  if (renamed.length === 0) return value => value
  const longestFirst = components.filter(([before, after]) => before && after && renamed.some(([start]) => before.startsWith(start))).sort((a, b) => b[0].length - a[0].length)
  return value => {
    const owner = longestFirst.find(([before]) => value === before || value.startsWith(`${before}\\`) || value.startsWith(`${before}.`))
    return owner ? cascadeComponentRefId(value, owner[0], owner[1]) : value
  }
}

/** An expression names its columns as #{RefId}, other properties are a RefId. */
function cascadeProperties<T extends { readonly properties?: readonly SsisDataFlowPropertyDto[] }>(item: T, cascade: (value: string) => string): T {
  return item.properties
    ? { ...item, properties: item.properties.map(property => property.value ? { ...property, value: cascade(property.value.replace(/#\{([^}]*)\}/g, (_, id: string) => `#{${cascade(id)}}`)) } : property) }
    : item
}

/** A component that names other components' columns, or its own, by the RefIds that `rename` (see `refIdRenamer`) gives them. */
export function withRenamedReferences(c: SsisDataFlowComponentDto, rename: (value: string) => string): SsisDataFlowComponentDto {
  let changed = false
  const cascadePrefix = (value: string): string => {
    const next = rename(value)
    if (next !== value) changed = true
    return next
  }
  const cascadeColDetail = <T extends {
    readonly id?: string
    readonly refId?: string
    readonly lineageId?: string
    readonly externalMetadataColumnId?: string
    readonly properties?: readonly SsisDataFlowPropertyDto[]
  }>(col: T): T => ({
    ...cascadeProperties(col, cascadePrefix),
    ...(col.id ? { id: cascadePrefix(col.id) } : {}),
    ...(col.refId ? { refId: cascadePrefix(col.refId) } : {}),
    ...(col.lineageId ? { lineageId: cascadePrefix(col.lineageId) } : {}),
    ...(col.externalMetadataColumnId ? { externalMetadataColumnId: cascadePrefix(col.externalMetadataColumnId) } : {})
  })
  const next: SsisDataFlowComponentDto = {
    ...c,
    refId: cascadePrefix(c.refId),
    inputs: c.inputs.map(inp => ({
      ...inp,
      id: cascadePrefix(inp.id),
      refId: cascadePrefix(inp.refId)
    })),
    outputs: c.outputs.map(out => ({
      ...out,
      id: cascadePrefix(out.id),
      refId: cascadePrefix(out.refId),
      ...(out.synchronousInputId ? { synchronousInputId: cascadePrefix(out.synchronousInputId) } : {})
    })),
    columns: c.columns.map(col => ({ ...col, lineageId: cascadePrefix(col.lineageId) })),
    ...(c.connections ? {
      connections: c.connections.map(conn => ({
        ...conn,
        ...(conn.id ? { id: cascadePrefix(conn.id) } : {}),
        ...(conn.refId ? { refId: cascadePrefix(conn.refId) } : {})
      }))
    } : {}),
    ...(c.inputDetails ? {
      inputDetails: c.inputDetails.map(d => ({
        ...d,
        id: cascadePrefix(d.id),
        ...(d.refId ? { refId: cascadePrefix(d.refId) } : {}),
        inputColumns: d.inputColumns.map(cascadeColDetail),
        externalMetadataColumns: d.externalMetadataColumns.map(cascadeColDetail)
      }))
    } : {}),
    ...(c.outputDetails ? {
      outputDetails: c.outputDetails.map(d => ({
        ...cascadeProperties(d, cascadePrefix),
        id: cascadePrefix(d.id),
        ...(d.refId ? { refId: cascadePrefix(d.refId) } : {}),
        ...(d.synchronousInputId ? { synchronousInputId: cascadePrefix(d.synchronousInputId) } : {}),
        outputColumns: d.outputColumns.map(cascadeColDetail),
        externalMetadataColumns: d.externalMetadataColumns.map(cascadeColDetail)
      }))
    } : {})
  }
  return changed ? next : c
}

/** The component under another RefId, which its inputs, outputs, connections and columns carry on. */
export function withComponentRefId(c: SsisDataFlowComponentDto, newRefId: string): SsisDataFlowComponentDto {
  return c.refId === newRefId ? c : { ...withRenamedReferences(c, refIdRenamer([[c.refId, newRefId]])), refId: newRefId }
}

/** Refresh reads the saved component. Only the described columns belong to the edit on screen. */
export function withRefreshedColumns(current: SsisDataFlowComponentDto, saved: SsisDataFlowComponentDto): SsisDataFlowComponentDto {
  const refreshed = withComponentRefId(saved, current.refId)
  if (current.role === 'Destination') {
    const input = current.inputDetails?.[0]
    const incoming = refreshed.inputDetails?.[0]
    if (!input || !incoming || input.id !== incoming.id)
      throw new Error('The destination input has changed. Save the package and refresh again.')
    const previous = destinationColumnReferences(input.externalMetadataColumns)
    const references = destinationColumnReferences(incoming.externalMetadataColumns)
    for (const column of input.inputColumns) {
      const id = column.externalMetadataColumnId
      if (!id || id === '0') continue
      const before = previous.resolve(id), after = references.resolve(id)
      // A removed exact mapping must not fall through to another column with a folded ID.
      if (!after || (input.externalMetadataColumns.length && (!before
        || (before.refId || before.id || before.name) !== (after.refId || after.id || after.name))))
        throw new Error('A mapped destination column is missing. Review the mappings, save the package and refresh again.')
    }
    return { ...current, inputDetails: [{ ...input, externalMetadataColumns: incoming.externalMetadataColumns }] }
  }

  const outputs = refreshed.outputs.map(output => {
    const live = current.outputs.find(o => o.id === output.id)
    return live ? { ...live, columnCount: output.columnCount } : output
  })
  const outputDetails = refreshed.outputDetails?.map(output => {
    const live = current.outputDetails?.find(o => o.id === output.id)
    return live ? { ...live, outputColumns: output.outputColumns, externalMetadataColumns: output.externalMetadataColumns } : output
  })
  const columns = refreshed.columns.map(column => ({
    ...column,
    ...(column.componentId === saved.id ? { componentName: current.name } : {}),
    ...(column.originComponentId === saved.id ? { originComponentName: current.name } : {})
  }))
  return { ...current, columns, outputs, ...(outputDetails ? { outputDetails } : {}) }
}

/** A component as `rekeyDataFlowModelForTaskRename` leaves it in the model. */
export function rekeyDataFlowComponentForTaskRename(component: SsisDataFlowComponentDto, oldTaskRefId: string, newTaskRefId: string): SsisDataFlowComponentDto {
  return rekeyDataFlowModelForTaskRename({ components: [component], paths: [], layout: { nodes: {}, annotations: [] } }, oldTaskRefId, newTaskRefId).components[0]!
}

/** The component in the model that a save gave back, where a renamed one has another id than before. */
export function findSavedComponent(components: readonly SsisDataFlowComponentDto[], before: SsisDataFlowComponentDto): SsisDataFlowComponentDto | undefined {
  return (before.refId ? components.find(c => c.refId === before.refId) : undefined)
    ?? components.find(c => c.name === before.name)
    ?? components.find(c => c.id === before.id)
}

export function renameDataFlowComponent(
  state: DataFlowModelState,
  componentId: string,
  newName: string
): DataFlowModelState {
  const trimmed = newName.trim()
  if (!isValidSsisObjectName(trimmed)) return state
  const target = state.components.find(c => c.id === componentId)
  if (!target || target.name === trimmed) return state
  if (state.components.some(c => c.id !== componentId && c.name.toLowerCase() === trimmed.toLowerCase())) {
    return state
  }

  // C-08: Cascade refId prefix onto component endpoints, paths, and layout keys while keeping stable `id`
  // so backend MergePipelineEdits matches existing XML losslessly and subsequent adds never collide.
  const oldRefId = target.refId
  let newRefId = oldRefId
  if (oldRefId) {
    const slash = oldRefId.lastIndexOf('\\')
    const candidate = slash >= 0 ? `${oldRefId.slice(0, slash + 1)}${trimmed}` : trimmed
    const refCollides = state.components.some(
      c => c.id !== componentId && (c.refId.toLowerCase() === candidate.toLowerCase() || c.id.toLowerCase() === candidate.toLowerCase())
    )
    if (!refCollides) newRefId = candidate
  }

  const cascadePrefix = refIdRenamer(state.components.map(c => [c.refId, c.id === componentId ? newRefId : c.refId]))
  const cascadeOpt = (value: string | undefined): string | undefined => (value ? cascadePrefix(value) : value)

  // Its columns are named by their lineage ids all over the Data Flow: on the cards, in what the other components read, and in expressions.
  const nextComponents = state.components.map(c => {
    const item = withRenamedReferences(c, cascadePrefix)
    const columns = item.columns.some(col => col.componentId === componentId || col.originComponentId === componentId)
      ? item.columns.map(col => ({
          ...col,
          componentName: col.componentId === componentId ? trimmed : col.componentName,
          originComponentName: col.originComponentId === componentId ? trimmed : col.originComponentName
        }))
      : item.columns
    return c.id === componentId ? { ...item, name: trimmed, columns } : columns === item.columns ? item : { ...item, columns }
  })

  const nextPaths = oldRefId && newRefId && oldRefId !== newRefId
    ? state.paths.map(p => ({
        ...p,
        startId: cascadePrefix(p.startId),
        endId: cascadePrefix(p.endId),
        sourceOutputId: cascadePrefix(p.sourceOutputId),
        targetInputId: cascadePrefix(p.targetInputId),
        carriedLineageIds: p.carriedLineageIds.map(cascadePrefix)
      }))
    : state.paths

  let nextLayout = state.layout
  if (oldRefId && newRefId && oldRefId !== newRefId) {
    const nextNodes: Record<string, SsisNodeGeometryDto> = {}
    for (const [k, geom] of Object.entries(state.layout.nodes)) {
      nextNodes[cascadeOpt(k) ?? k] = geom
    }
    type CanvasWithScripts = SsisCanvasLayoutDto & {
      readonly scripts?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
    }
    const rawScripts = (state.layout as CanvasWithScripts).scripts
    if (rawScripts && typeof rawScripts === 'object') {
      const nextScripts: Record<string, Readonly<Record<string, unknown>>> = {}
      for (const [k, entry] of Object.entries(rawScripts)) {
        const nk = cascadePrefix(k)
        const nextEntry = entry && typeof entry === 'object' && typeof entry.targetId === 'string'
          ? { ...entry, targetId: cascadePrefix(entry.targetId) }
          : entry
        nextScripts[nk] = nextEntry
      }
      nextLayout = { ...state.layout, nodes: nextNodes, scripts: nextScripts } as SsisCanvasLayoutDto
    } else {
      nextLayout = { ...state.layout, nodes: nextNodes }
    }
  }

  let nextTraces = state.tracesByLineageId
  if (state.tracesByLineageId) {
    const updated: Record<string, SsisColumnTraceDto> = {}
    for (const [lid, trace] of Object.entries(state.tracesByLineageId)) {
      const nextLid = cascadePrefix(lid)
      updated[nextLid] = {
        ...trace,
        lineageId: cascadePrefix(trace.lineageId),
        originComponentName: trace.originComponentId === componentId ? trimmed : trace.originComponentName,
        highlightedLineageIds: trace.highlightedLineageIds.map(cascadePrefix),
        hops: trace.hops.map(h => ({
          ...h,
          lineageId: cascadePrefix(h.lineageId),
          componentName: h.componentId === componentId ? trimmed : h.componentName
        })),
        diagnostics: trace.diagnostics.map(d => ({
          ...d,
          ...(d.lineageId ? { lineageId: cascadePrefix(d.lineageId) } : {})
        }))
      }
    }
    nextTraces = updated
  }

  const nextDiagnostics = state.diagnostics?.map(d => ({
    ...d,
    ...(d.lineageId ? { lineageId: cascadePrefix(d.lineageId) } : {})
  }))

  return {
    ...state,
    components: nextComponents,
    paths: nextPaths,
    layout: nextLayout,
    ...(nextTraces !== undefined ? { tracesByLineageId: nextTraces } : {}),
    ...(nextDiagnostics !== undefined ? { diagnostics: nextDiagnostics } : {})
  }
}

/** The traced column after a change to the model: under the lineage id a renamed component gave it, or none when its trace is gone. */
export function followLineageId(before: DataFlowModelState, after: DataFlowModelState, lineageId: string | null): string | null {
  const traces = after.tracesByLineageId
  if (!lineageId || !traces || traces[lineageId]) return lineageId
  const refIds = new Map(after.components.map(comp => [comp.id, comp.refId]))
  const next = refIdRenamer(before.components.map(comp => [comp.refId, refIds.get(comp.id) || comp.refId]))(lineageId)
  return traces[next] ? next : null
}

/** Rekeys matching `sidecar.scripts` & `dataFlows` layout entries when a Data Flow component is renamed. */
export function rekeySidecarScriptsOnComponentRename(
  layout: SsisLayoutSidecarDto,
  oldRefId: string,
  newRefId: string
): SsisLayoutSidecarDto {
  return rekeySidecarLayoutsOnRename(layout, oldRefId, newRefId)
}

/** Replaces a Data Flow component after editing in a PR 3C-1 native editor (integrates with Undo/Redo & dirty state). */
export function replaceDataFlowComponent(
  state: DataFlowModelState,
  updated: SsisDataFlowComponentDto
): DataFlowModelState {
  const existing = state.components.find(c => c.id === updated.id)
  if (!existing) return state
  const trimmedName = updated.name.trim()
  const collides = !isValidSsisObjectName(trimmedName) || state.components.some(
    c => c.id !== updated.id && c.name.toLowerCase() === trimmedName.toLowerCase()
  )
  // C-08: Merge the editor's updated component payload FIRST (preserving existing.name & existing.refId),
  // then run renameDataFlowComponent so edited inputs/outputs/details/connections cascade in lockstep
  // with paths, layout keys, and traces instead of overwriting renamed endpoints back to the old refId.
  const editedComp: SsisDataFlowComponentDto = {
    ...updated,
    name: existing.name,
    refId: existing.refId
  }
  const mergedComp: SsisDataFlowComponentDto = { ...editedComp, columns: columnsAfterEdit(state, existing, editedComp) }
  const mergedState = passOnColumns(state, {
    ...state,
    components: state.components.map(c => c.id === updated.id ? mergedComp : c)
  })
  if (!collides && existing.name !== trimmedName) {
    return renameDataFlowComponent(mergedState, updated.id, trimmedName)
  }
  return mergedState
}

/** This RefId, or what it becomes when it is of the Data Flow Task or in it and the task gets another. */
export function remapTaskRefId(value: string, oldTaskRefId: string, newTaskRefId: string): string {
  if (!value || !oldTaskRefId || !newTaskRefId || !value.toLowerCase().startsWith(oldTaskRefId.toLowerCase())) return value
  const next = value[oldTaskRefId.length]
  return next === undefined || next === '\\' || next === '.' ? newTaskRefId + value.slice(oldTaskRefId.length) : value
}

/**
 * H-10 / H-11: Rekeys every component, endpoint, column detail, path, layout node, trace, and diagnostic
 * in a Data Flow model when its owning Data Flow Task (or an enclosing container) is renamed or reparented.
 */
export function rekeyDataFlowModelForTaskRename(
  state: DataFlowModelState,
  oldTaskRefId: string,
  newTaskRefId: string
): DataFlowModelState {
  if (!oldTaskRefId || !newTaskRefId || oldTaskRefId === newTaskRefId) return state
  const cascade = (value: string): string => remapTaskRefId(value, oldTaskRefId, newTaskRefId)
  const cascadeColDetail = <T extends {
    readonly id?: string
    readonly refId?: string
    readonly lineageId?: string
    readonly externalMetadataColumnId?: string
    readonly properties?: readonly SsisDataFlowPropertyDto[]
  }>(col: T): T => ({
    ...cascadeProperties(col, cascade),
    ...(col.id ? { id: cascade(col.id) } : {}),
    ...(col.refId ? { refId: cascade(col.refId) } : {}),
    ...(col.lineageId ? { lineageId: cascade(col.lineageId) } : {}),
    ...(col.externalMetadataColumnId ? { externalMetadataColumnId: cascade(col.externalMetadataColumnId) } : {})
  })

  const nextComponents = state.components.map(c => ({
    ...c,
    id: cascade(c.id),
    refId: cascade(c.refId),
    inputs: c.inputs.map(inp => ({
      ...inp,
      id: cascade(inp.id),
      refId: cascade(inp.refId)
    })),
    outputs: c.outputs.map(out => ({
      ...out,
      id: cascade(out.id),
      refId: cascade(out.refId),
      ...(out.synchronousInputId ? { synchronousInputId: cascade(out.synchronousInputId) } : {})
    })),
    columns: c.columns.map(col => ({
      ...col,
      lineageId: cascade(col.lineageId),
      componentId: cascade(col.componentId),
      originComponentId: cascade(col.originComponentId)
    })),
    ...(c.connections ? {
      connections: c.connections.map(conn => ({
        ...conn,
        ...(conn.id ? { id: cascade(conn.id) } : {}),
        ...(conn.refId ? { refId: cascade(conn.refId) } : {})
      }))
    } : {}),
    ...(c.inputDetails ? {
      inputDetails: c.inputDetails.map(d => ({
        ...d,
        id: cascade(d.id),
        ...(d.refId ? { refId: cascade(d.refId) } : {}),
        inputColumns: d.inputColumns.map(cascadeColDetail),
        externalMetadataColumns: d.externalMetadataColumns.map(cascadeColDetail)
      }))
    } : {}),
    ...(c.outputDetails ? {
      outputDetails: c.outputDetails.map(d => ({
        ...cascadeProperties(d, cascade),
        id: cascade(d.id),
        ...(d.refId ? { refId: cascade(d.refId) } : {}),
        ...(d.synchronousInputId ? { synchronousInputId: cascade(d.synchronousInputId) } : {}),
        outputColumns: d.outputColumns.map(cascadeColDetail),
        externalMetadataColumns: d.externalMetadataColumns.map(cascadeColDetail)
      }))
    } : {})
  }))

  const nextPaths = state.paths.map(p => ({
    ...p,
    id: cascade(p.id),
    refId: cascade(p.refId),
    startId: cascade(p.startId),
    endId: cascade(p.endId),
    sourceComponentId: cascade(p.sourceComponentId),
    sourceOutputId: cascade(p.sourceOutputId),
    targetComponentId: cascade(p.targetComponentId),
    targetInputId: cascade(p.targetInputId),
    carriedLineageIds: p.carriedLineageIds.map(cascade)
  }))

  const nextNodes: Record<string, SsisNodeGeometryDto> = {}
  for (const [k, geom] of Object.entries(state.layout.nodes)) {
    nextNodes[cascade(k)] = geom
  }

  let nextTraces: Record<string, SsisColumnTraceDto> | undefined
  if (state.tracesByLineageId) {
    nextTraces = {}
    for (const [lid, trace] of Object.entries(state.tracesByLineageId)) {
      const nextLid = cascade(lid)
      nextTraces[nextLid] = {
        ...trace,
        lineageId: cascade(trace.lineageId),
        originComponentId: cascade(trace.originComponentId),
        upstreamComponentIds: trace.upstreamComponentIds.map(cascade),
        downstreamComponentIds: trace.downstreamComponentIds.map(cascade),
        highlightedComponentIds: trace.highlightedComponentIds.map(cascade),
        highlightedPathIds: trace.highlightedPathIds.map(cascade),
        errorBranchPathIds: trace.errorBranchPathIds.map(cascade),
        highlightedLineageIds: trace.highlightedLineageIds.map(cascade),
        hops: trace.hops.map(h => ({
          ...h,
          componentId: cascade(h.componentId),
          lineageId: cascade(h.lineageId)
        })),
        diagnostics: trace.diagnostics.map(d => ({
          ...d,
          ...(d.componentId ? { componentId: cascade(d.componentId) } : {}),
          ...(d.pathId ? { pathId: cascade(d.pathId) } : {}),
          ...(d.lineageId ? { lineageId: cascade(d.lineageId) } : {})
        }))
      }
    }
  }

  const nextDiagnostics = state.diagnostics?.map(d => ({
    ...d,
    ...(d.componentId ? { componentId: cascade(d.componentId) } : {}),
    ...(d.pathId ? { pathId: cascade(d.pathId) } : {}),
    ...(d.lineageId ? { lineageId: cascade(d.lineageId) } : {})
  }))

  return {
    ...state,
    components: nextComponents,
    paths: nextPaths,
    layout: { ...state.layout, nodes: nextNodes },
    ...(nextTraces !== undefined ? { tracesByLineageId: nextTraces } : {}),
    ...(nextDiagnostics !== undefined ? { diagnostics: nextDiagnostics } : {})
  }
}

type ComponentIdMove = readonly [from: string, to: string]
/** The id that a component has after a save, for the one it had before. */
export type ComponentIdRekey = (id: string) => string

/** The same set when none of its components got another id. */
export const rekeyedIds = (ids: ReadonlySet<string>, rekey: ComponentIdRekey): ReadonlySet<string> =>
  [...ids].some(id => rekey(id) !== id) ? new Set([...ids].map(rekey)) : ids

/**
 * The new id of every component that gets one, by its id in lower case. The id is how a save finds the component in the package,
 * so no two may share one: a component that has an id another one gets takes the id that becomes free for it.
 */
function componentIdMoves(ids: Iterable<ComponentIdMove>): ReadonlyMap<string, string> {
  const next = new Map<string, string>(), before = new Map<string, string>()
  for (const [from, to] of ids) {
    if (!from || !to || from === to) continue
    next.set(from.toLowerCase(), to)
    before.set(to.toLowerCase(), from)
  }
  for (const taken of [...before.keys()].filter(id => !next.has(id))) {
    let free = taken
    for (let from = before.get(free); from !== undefined; from = before.get(free.toLowerCase())) free = from
    next.set(taken, free)
  }
  return next
}

/** Gives components other ids and leaves their RefIds. */
export function rekeyDataFlowComponentIds(state: DataFlowModelState, ids: Iterable<ComponentIdMove>): DataFlowModelState {
  const next = componentIdMoves(ids)
  if (next.size === 0) return state
  const rekey = (id: string): string => next.get(id.toLowerCase()) ?? id
  const rekeyDiagnostic = (d: SsisDataFlowDiagnosticDto): SsisDataFlowDiagnosticDto => d.componentId ? { ...d, componentId: rekey(d.componentId) } : d
  return {
    ...state,
    components: state.components.map(comp => ({
      ...comp,
      id: rekey(comp.id),
      columns: comp.columns.map(col => ({ ...col, componentId: rekey(col.componentId), originComponentId: rekey(col.originComponentId) }))
    })),
    paths: state.paths.map(path => ({ ...path, sourceComponentId: rekey(path.sourceComponentId), targetComponentId: rekey(path.targetComponentId) })),
    ...(state.tracesByLineageId ? {
      tracesByLineageId: Object.fromEntries(Object.entries(state.tracesByLineageId).map(([lineageId, trace]) => [lineageId, {
        ...trace,
        originComponentId: rekey(trace.originComponentId),
        upstreamComponentIds: trace.upstreamComponentIds.map(rekey),
        downstreamComponentIds: trace.downstreamComponentIds.map(rekey),
        highlightedComponentIds: trace.highlightedComponentIds.map(rekey),
        hops: trace.hops.map(hop => ({ ...hop, componentId: rekey(hop.componentId) })),
        diagnostics: trace.diagnostics.map(rekeyDiagnostic)
      }]))
    } : {}),
    ...(state.diagnostics ? { diagnostics: state.diagnostics.map(rekeyDiagnostic) } : {})
  }
}

/** A Data Flow read from the saved package, under the name and RefId its task has in the open one: a rename or a move that is not saved gives it others. */
export function dataFlowOfOpenTask(graph: SsisDataFlowGraphDto, task: Pick<SsisExecutableDto, 'objectName' | 'refId'> | undefined): SsisDataFlowGraphDto {
  if (!task?.refId || !graph.taskRefId || task.refId === graph.taskRefId) return graph
  const model = rekeyDataFlowModelForTaskRename({
    components: graph.components, paths: graph.paths, layout: graph.taskLayout, tracesByLineageId: graph.tracesByLineageId, diagnostics: graph.diagnostics
  }, graph.taskRefId, task.refId)
  return {
    ...graph,
    taskName: task.objectName,
    taskRefId: task.refId,
    components: model.components,
    paths: model.paths,
    taskLayout: model.layout,
    tracesByLineageId: model.tracesByLineageId ?? {},
    diagnostics: model.diagnostics ?? [],
    cycleComponentIds: graph.cycleComponentIds.map(id => remapTaskRefId(id, graph.taskRefId, task.refId))
  }
}

/**
 * Builds the next in-memory `DataFlowModelState` after applying downstream schema propagation (PR 7A),
 * preserving current canvas geometry (`layout`) while updating components, paths, traces, and diagnostics
 * so `DataFlowHistory.pushLogical` records a single atomic Undo/Redo snapshot.
 */
export function applyPropagationSnapshotToModel(
  state: DataFlowModelState,
  snapshot: Pick<SsisDataFlowGraphDto, 'components' | 'paths' | 'tracesByLineageId' | 'diagnostics'>,
  addedLayoutNodes?: Readonly<Record<string, SsisNodeGeometryDto>>
): DataFlowModelState {
  const nextLayout: SsisCanvasLayoutDto = addedLayoutNodes && Object.keys(addedLayoutNodes).length > 0
    ? {
        ...state.layout,
        nodes: {
          ...state.layout.nodes,
          ...addedLayoutNodes
        }
      }
    : state.layout
  // The snapshot calls a component by the RefId it has here. The package still has a renamed one under the RefId it was saved with, its id.
  const idByRefId = new Map(state.components.map(comp => [comp.refId, comp.id]))
  const next = rekeyDataFlowComponentIds({
    components: snapshot.components,
    paths: snapshot.paths,
    layout: nextLayout,
    tracesByLineageId: snapshot.tracesByLineageId,
    diagnostics: snapshot.diagnostics
  }, snapshot.components.map(comp => [comp.id, idByRefId.get(comp.refId) ?? comp.id] as const))
  const existing = new Set(state.components.map(comp => comp.id)), kept = next.components.filter(comp => existing.has(comp.id))
  if (kept.length === next.components.length) return settleGrownComponents(state, next)
  // Those that were here find room for their new columns first, and the added ones then drop among them.
  const settled = settleGrownComponents(state, { ...next, components: kept })
  return settleDroppedComponents(settled, { ...next, layout: settled.layout }, new Set(next.components.filter(comp => !existing.has(comp.id)).map(comp => comp.id)))
}

/** Collects upstream columns flowing into `targetComponentId` via incoming Data Flow paths. */
export function collectUpstreamColumns(
  components: readonly SsisDataFlowComponentDto[],
  paths: readonly SsisDataFlowPathDto[],
  targetComponentId: string
): readonly SsisDataFlowColumnDto[] {
  const compById = new Map(components.map(c => [c.id, c]))
  const seen = new Set<string>()
  const visitedComps = new Set<string>([targetComponentId])
  const queue: string[] = []

  for (const p of paths) {
    if (p.targetComponentId === targetComponentId && !visitedComps.has(p.sourceComponentId)) {
      visitedComps.add(p.sourceComponentId)
      queue.push(p.sourceComponentId)
    }
  }

  const out: SsisDataFlowColumnDto[] = []
  let head = 0
  while (head < queue.length) {
    const cid = queue[head++]!
    const comp = compById.get(cid)
    if (!comp) continue
    for (const col of comp.columns) {
      if (col.isErrorColumn) continue
      const key = col.lineageId || col.name
      if (seen.has(key)) continue
      seen.add(key)
      out.push(col)
    }
    for (const p of paths) {
      if (p.targetComponentId === cid && !p.isErrorOutput && !visitedComps.has(p.sourceComponentId)) {
        visitedComps.add(p.sourceComponentId)
        queue.push(p.sourceComponentId)
      }
    }
  }
  return out
}

export function toComponentEdits(components: readonly SsisDataFlowComponentDto[]): readonly SsisDataFlowComponentEditDto[] {
  return components.map(c => ({
    id: c.id,
    name: c.name,
    componentClassId: c.componentClassId,
    ...(c.refId ? { refId: c.refId } : {}),
    ...(c.description !== undefined ? { description: c.description } : {}),
    ...(c.properties ? { properties: c.properties } : {}),
    ...(c.connections ? { connections: c.connections } : {}),
    ...(c.inputDetails ? { inputDetails: c.inputDetails } : {}),
    ...(c.outputDetails ? { outputDetails: c.outputDetails } : {})
  }))
}

export function toPathEdits(paths: readonly SsisDataFlowPathDto[]): readonly SsisDataFlowPathEditDto[] {
  return paths.map(p => ({
    id: p.id,
    startId: p.startId,
    endId: p.endId,
    ...(p.refId ? { refId: p.refId } : {}),
    ...(p.name ? { name: p.name } : {})
  }))
}

/** One component through every snapshot of a history. Its id is not enough: a new component can get the id that a deleted or renamed one had. */
interface ComponentIdentity {
  id: string
  initialDestinationTarget?: OleDbDestinationTarget
}

export interface MetadataRefresh {
  readonly component: SsisDataFlowComponentDto
  readonly tableName: string
  readonly sqlCommand: string
}

export type DataFlowComponentIdentity = Readonly<ComponentIdentity>
type ComponentIdentities = ReadonlyMap<string, ComponentIdentity>

interface HistoryEntry {
  readonly model: DataFlowModelState
  readonly refreshedTargets?: ReadonlyMap<DataFlowComponentIdentity, OleDbDestinationTarget>
  readonly logicalVersion: number
  readonly layoutVersion: number
}

/**
 * Undo/Redo stack separating logical `.dtsx` revisions from `.varia.json` layout-only revisions
 * (Clean Git: dragging cards never dirties `.dtsx`!).
 */
export class DataFlowHistory {
  private entries: HistoryEntry[]
  private index = 0
  private savedLogicalVersion = 0
  private savedLayoutVersion = 0
  private nextLogical = 0
  private nextLayout = 0
  /** Every identity handed out, whose ids follow the saves and the names of the task. */
  private readonly identities = new Set<ComponentIdentity>()
  /** Which component each id means, for the components of a snapshot. */
  private readonly identitiesOf = new WeakMap<readonly SsisDataFlowComponentDto[], ComponentIdentities>()
  /** The components that the package has, as far as this history read or saved it. */
  private inPackage: ReadonlySet<DataFlowComponentIdentity>

  constructor(initial: DataFlowModelState, private readonly maxEntries = 100) {
    this.entries = [{ model: initial, logicalVersion: 0, layoutVersion: 0 }]
    this.inPackage = new Set(this.identify(initial.components, new Map()).values())
  }

  /** Those with an id in `from` are the components it means, and the others are new. */
  private identify(components: readonly SsisDataFlowComponentDto[], from: ComponentIdentities): ComponentIdentities {
    let found = this.identitiesOf.get(components)
    if (!found) {
      found = new Map(components.map(comp => {
        const identity = from.get(comp.id) ?? this.newIdentity(comp.id)
        // Apply and Save retain existing external columns. Remember the target they came from even after a rename.
        if (comp.kind === 'OleDbDestination' && comp.inputDetails?.[0]?.externalMetadataColumns.length)
          identity.initialDestinationTarget ??= oleDbDestinationTarget(comp)
        return [comp.id, identity]
      }))
      this.identitiesOf.set(components, found)
    }
    return found
  }

  private newIdentity(id: string): ComponentIdentity {
    const identity = { id }
    this.identities.add(identity)
    return identity
  }

  private identitiesIn(model: DataFlowModelState): ComponentIdentities { return this.identify(model.components, new Map()) }

  /** Gives the components of every snapshot, and those that are in none any more, their new ids. */
  private rekeyEntries(rekeyId: (id: string) => string, rekeyModel: (model: DataFlowModelState) => DataFlowModelState): void {
    this.entries = this.entries.map(entry => {
      const model = rekeyModel(entry.model)
      this.identify(model.components, new Map([...this.identitiesIn(entry.model)].map(([id, identity]) => [rekeyId(id), identity])))
      return { ...entry, model }
    })
    for (const identity of this.identities) identity.id = rekeyId(identity.id)
  }

  get current(): DataFlowModelState { return this.entries[this.index]!.model }
  get canUndo(): boolean { return this.index > 0 }
  get canRedo(): boolean { return this.index < this.entries.length - 1 }
  get logicalRevision(): number { return this.entries[this.index]!.logicalVersion }
  get layoutRevision(): number { return this.entries[this.index]!.layoutVersion }
  get isLogicalDirty(): boolean { return this.logicalRevision !== this.savedLogicalVersion }
  get isLayoutDirty(): boolean { return this.layoutRevision !== this.savedLayoutVersion }

  /** External columns belong to the last refresh in this snapshot, including through Apply and Save. */
  destinationTargetOf(id: string): OleDbDestinationTarget | undefined {
    const identity = this.identitiesIn(this.current).get(id)
    return identity && (this.entries[this.index]!.refreshedTargets?.get(identity) ?? identity.initialDestinationTarget)
  }

  pushLogical(model: DataFlowModelState, refresh?: MetadataRefresh): void {
    const before = new Map(this.current.components.map(comp => [comp.id, comp]))
    const identities = this.identify(model.components, this.identitiesIn(this.current))
    const gained = new Map(model.components.filter(comp => {
      const earlier = before.get(comp.id)
      return earlier && earlier.properties !== comp.properties && withDefaultsSetLater(earlier, comp) !== earlier
    }).map(comp => [comp.id, comp]))
    this.entries = this.entries.slice(0, this.index + 1)
    if (gained.size > 0) {
      this.updateSnapshots(comp => gained.has(comp.id) ? withDefaultsSetLater(comp, gained.get(comp.id)!) : comp)
    }
    const cur = this.entries[this.index]!
    let refreshedTargets = cur.refreshedTargets
    if (refresh?.component.kind === 'OleDbDestination') {
      const identity = identities.get(refresh.component.id)
      // The refresh drawer can override the saved query or table without editing the component.
      const saved = oleDbDestinationTarget(refresh.component)
      if (identity) refreshedTargets = new Map(refreshedTargets).set(identity, {
        ...saved,
        openRowset: refresh.tableName.trim() || saved.openRowset,
        sqlCommand: refresh.sqlCommand.trim() || saved.sqlCommand
      })
    }
    this.entries.push({
      model,
      refreshedTargets,
      logicalVersion: ++this.nextLogical,
      layoutVersion: model.layout !== cur.model.layout ? ++this.nextLayout : cur.layoutVersion
    })
    if (this.entries.length > this.maxEntries) this.entries.shift()
    this.index = this.entries.length - 1
  }

  private updateSnapshots(update: (component: SsisDataFlowComponentDto, identity: DataFlowComponentIdentity) => SsisDataFlowComponentDto): void {
    this.entries = this.entries.map(entry => {
      const identities = this.identitiesIn(entry.model)
      const components = entry.model.components.map(comp => update(comp, identities.get(comp.id)!))
      this.identify(components, identities)
      return { ...entry, model: { ...entry.model, components } }
    })
  }

  pushLayout(model: DataFlowModelState): void {
    const cur = this.entries[this.index]!
    this.identify(model.components, this.identitiesIn(cur.model))
    this.entries = this.entries.slice(0, this.index + 1)
    this.entries.push({
      model,
      refreshedTargets: cur.refreshedTargets,
      logicalVersion: cur.logicalVersion,
      layoutVersion: ++this.nextLayout
    })
    if (this.entries.length > this.maxEntries) this.entries.shift()
    this.index = this.entries.length - 1
  }

  replaceLayoutInPlace(layout: SsisCanvasLayoutDto): void {
    const cur = this.entries[this.index]!
    this.entries[this.index] = {
      ...cur,
      model: { ...cur.model, layout }
    }
  }

  /** H-14: Syncs backend-canonicalized components/paths/traces/diagnostics in-place after save without altering revisions. */
  replaceCanonicalModelInPlace(patch: Partial<DataFlowModelState>): void {
    if (patch.components) {
      this.followIds(this.current.components, patch.components)
      this.identify(patch.components, this.identitiesIn(this.current))
    }
    const cur = this.entries[this.index]!
    const patched: DataFlowModelState = { ...cur.model, ...patch }
    const model = patch.layout === undefined && (patch.components !== undefined || patch.paths !== undefined)
      ? settleGrownComponents(cur.model, patched)
      : patched
    this.entries[this.index] = {
      ...cur,
      model
    }
  }

  /** Changes the component in every snapshot, for what the package has now and Undo does not take back. */
  updateComponentInPlace(target: DataFlowComponentIdentity, update: (component: SsisDataFlowComponentDto) => SsisDataFlowComponentDto): void {
    this.updateSnapshots((comp, identity) => identity === target ? update(comp) : comp)
  }

  /** After a save of `sent`, which the package now has as `saved`. Returns the new ids if there are any, for what else names components by id. */
  adoptSavedIds(sent: readonly SsisDataFlowComponentDto[], saved: readonly SsisDataFlowComponentDto[]): ComponentIdRekey | undefined {
    this.inPackage = new Set(this.identify(sent, this.identitiesIn(this.current)).values())
    return this.followIds(sent, saved)
  }

  /**
   * A rename leaves the id of a component, and the save makes the new RefId its id. Every snapshot follows, or the save after an
   * undo would not find the component in the package and would write a new one, without what the designer does not have.
   */
  private followIds(sent: readonly SsisDataFlowComponentDto[], saved: readonly SsisDataFlowComponentDto[]): ComponentIdRekey | undefined {
    const moves = sent.map((comp): ComponentIdMove => [comp.id, findSavedComponent(saved, comp)?.id ?? comp.id]).filter(([from, to]) => from !== to)
    if (moves.length === 0) return undefined
    const next = componentIdMoves(moves), rekey: ComponentIdRekey = id => next.get(id.toLowerCase()) ?? id
    this.rekeyEntries(rekey, model => rekeyDataFlowComponentIds(model, moves))
    return rekey
  }

  /** Metadata refresh reads the saved package. A replacement can reuse a deleted component's id. */
  hasSavedComponent(id: string): boolean {
    const identity = this.identitiesIn(this.current).get(id)
    return identity !== undefined && this.inPackage.has(identity)
  }

  /** The component that has `id` now, to find it again with `componentOf`. One that is not there is a component that nothing has yet. */
  identityOf(id: string): DataFlowComponentIdentity { return this.identitiesIn(this.current).get(id) ?? this.newIdentity(id) }

  /** The component as it is now, or undefined while it is deleted, also when a new one has its id. */
  componentOf(identity: DataFlowComponentIdentity): SsisDataFlowComponentDto | undefined {
    const identities = this.identitiesIn(this.current)
    return this.current.components.find(comp => identities.get(comp.id) === identity)
  }

  /** The id to find the component under when the package is read again, or undefined when the package has another component under it. */
  packageId(identity: DataFlowComponentIdentity): string | undefined {
    return this.inPackage.has(identity) || ![...this.inPackage].some(other => other.id === identity.id) ? identity.id : undefined
  }

  /** H-10 / H-11: Rekeys every snapshot in this task's undo history when the owning task or container is renamed/reparented. */
  rekeyTaskRefIdInPlace(oldTaskRefId: string, newTaskRefId: string): void {
    if (!oldTaskRefId || !newTaskRefId || oldTaskRefId === newTaskRefId) return
    this.rekeyEntries(id => remapTaskRefId(id, oldTaskRefId, newTaskRefId), model => rekeyDataFlowModelForTaskRename(model, oldTaskRefId, newTaskRefId))
  }

  reset(model: DataFlowModelState): void {
    this.identify(model.components, this.identitiesIn(this.current))
    this.nextLogical = 0
    this.nextLayout = 0
    this.savedLogicalVersion = 0
    this.savedLayoutVersion = 0
    this.entries = [{ model, logicalVersion: 0, layoutVersion: 0 }]
    this.index = 0
  }

  undo(): DataFlowModelState | null {
    if (!this.canUndo) return null
    this.index--
    return this.current
  }

  redo(): DataFlowModelState | null {
    if (!this.canRedo) return null
    this.index++
    return this.current
  }

  markLogicalSaved(revision?: number): void { this.savedLogicalVersion = revision ?? this.logicalRevision }
  markLayoutSaved(revision?: number): void { this.savedLayoutVersion = revision ?? this.layoutRevision }
}

/** Utility: checks whether a lineage trace highlights a given component, path, or column. */
export function buildLineageHighlightSets(trace: SsisColumnTraceDto | null): {
  readonly components: ReadonlySet<string>
  readonly paths: ReadonlySet<string>
  readonly errorPaths: ReadonlySet<string>
  readonly lineageIds: ReadonlySet<string>
} | null {
  if (!trace) return null
  return {
    components: new Set(trace.highlightedComponentIds),
    paths: new Set(trace.highlightedPathIds),
    errorPaths: new Set(trace.errorBranchPathIds),
    lineageIds: new Set(trace.highlightedLineageIds)
  }
}

/** Whether a trace fades an item: everything off the traced path, except what is selected (a new component, say). */
export function lineageDims(sets: ReturnType<typeof buildLineageHighlightSets>, lit: boolean, selected: boolean): boolean {
  return sets !== null && !lit && !selected
}

/**
 * Pure helper creating a Data Flow Script Component backed by a Solution Library shared script
 * (Insert Linked or Insert as Copy) as a single undoable canvas operation (PR 6B).
 */
export function addLibraryScriptComponentToDataFlow(
  state: DataFlowModelState,
  spec: {
    readonly displayName: string
    readonly vstaProjectName: string
  },
  position: Point,
  taskRefId: string
): { readonly state: DataFlowModelState; readonly created: SsisDataFlowComponentDto } {
  const baseName = spec.displayName.trim() || 'Script Component'
  const { name, refId } = allocateUniqueComponentIdentity(state.components, baseName, taskRefId, 2)
  const inputRef = `${refId}.Inputs[Input 0]`
  const outputRef = `${refId}.Outputs[Output 0]`
  const errorOutRef = `${refId}.Outputs[Script Component Error Output]`
  const inputs: SsisDataFlowEndpointDto[] = [{
    id: inputRef,
    refId: inputRef,
    name: 'Input 0',
    isErrorOut: false,
    columnCount: 0
  }]
  const outputs: SsisDataFlowEndpointDto[] = [
    {
      id: outputRef,
      refId: outputRef,
      name: 'Output 0',
      isErrorOut: false,
      synchronousInputId: inputRef,
      columnCount: 0
    },
    {
      id: errorOutRef,
      refId: errorOutRef,
      name: 'Script Component Error Output',
      isErrorOut: true,
      synchronousInputId: inputRef,
      columnCount: 2
    }
  ]
  // C-07: Populate inputDetails & outputDetails so Library Script components preserve Input 0 / Output 0 on Save.
  const inputDetails = buildInputDetailsFromEndpoints(inputs, false)
  const outputDetails = buildOutputDetailsFromEndpoints(outputs)
  const columns = columnsOnCard({ id: refId, name, inputDetails, outputDetails })
  const created: SsisDataFlowComponentDto = {
    id: refId,
    refId,
    name,
    componentClassId: 'Microsoft.ManagedComponentHost',
    kind: 'ScriptComponent',
    role: 'Transform',
    displayLabel: 'Script Component',
    inputs,
    outputs,
    inputDetails,
    outputDetails,
    columns,
    properties: [
      { name: 'UserComponentTypeName', value: 'Microsoft.ScriptComponentHost', dataType: 'System.String' },
      { name: 'VSTAProjectName', value: spec.vstaProjectName, dataType: 'System.String' },
      { name: 'ScriptLanguage', value: 'CSharp', dataType: 'System.String' }
    ]
  }

  const next: DataFlowModelState = {
    ...state,
    components: [...state.components, created],
    layout: {
      ...state.layout,
      nodes: {
        ...state.layout.nodes,
        [refId]: {
          x: Math.round(position.x),
          y: Math.round(position.y),
          width: DF_CARD_WIDTH,
          height: measureCardHeight(refId, columns)
        }
      }
    }
  }
  return { created, state: settleDroppedComponents(state, next, new Set([created.id])) }
}
