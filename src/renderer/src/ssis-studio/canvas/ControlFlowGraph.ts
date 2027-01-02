// Pure Control Flow layout, container auto-sizing, constraint routing, hit-testing, and Undo/Redo engine (PR 3A).
// Zero DOM / PixiJS imports so every algorithm is fast and deterministic in Vitest.

import {
  classifyExecutableKind,
  isContainerKind,
  toolboxItemForKind,
  type SsisCanvasLayoutDto,
  type SsisConstraintEvalOp,
  type SsisConstraintValue,
  type SsisEventHandlerDto,
  type SsisExecutableDto,
  type SsisExecutableKind,
  type SsisLayoutSidecarDto,
  type SsisNodeGeometryDto,
  type SsisPackagePropertiesDto,
  type SsisPrecedenceConstraintDto
} from '../../../../shared/ssis-studio/graph.ts'
import type { SsisExtensionTaskView } from '../../../../shared/ssis-studio/extensions.ts'
import type { Rect } from '../../plans/geometry'
import { cardsTooClose, makeRoomFor, nearestFreeOffset, NORMAL_VIEW_SHAPE, type CardSpacing } from './free-spot.ts'

export const TASK_WIDTH = 228
export const TASK_HEIGHT = 64
export const CONTAINER_HEADER_HEIGHT = 32
export const CONTAINER_PAD_X = 24
export const CONTAINER_PAD_TOP = 46
export const CONTAINER_PAD_BOTTOM = 24
export const CONTAINER_MIN_WIDTH = 280
export const CONTAINER_MIN_HEIGHT = 128
export const CONTAINER_COLLAPSED_WIDTH = 240
/** A collapsed container is its header, so the toggle and the title stay where they were. */
export const CONTAINER_COLLAPSED_HEIGHT = CONTAINER_HEADER_HEIGHT
export const PORT_RADIUS = 6
/** The badges at the right of a task or component box: the state's and the Heat Map's are one height, with a gap between the two rows. */
export const CARD_BADGE_HEIGHT = 16
export const CARD_FIRST_BADGE_MIDDLE = 22
export const CARD_SECOND_BADGE_MIDDLE = 42
/** Whether a box is high enough for the second row; in a lower one its badge goes beside the first, as in a container's header. */
export const secondBadgeFits = (cardHeight: number) => cardHeight >= CARD_SECOND_BADGE_MIDDLE + CARD_BADGE_HEIGHT / 2 + 4
export const COLLAPSE_BTN_SIZE = 18
/** Where the icon and the title of a container header start, after the collapse toggle. */
export const CONTAINER_ICON_LEFT = 32
export const CONTAINER_TITLE_LEFT = 54

/** At the start of the header: its other end moves when the container collapses. */
function collapseButtonRectAt(x: number, y: number): Rect {
  return { x: x + 8, y: y + Math.round((CONTAINER_HEADER_HEIGHT - COLLAPSE_BTN_SIZE) / 2), width: COLLAPSE_BTN_SIZE, height: COLLAPSE_BTN_SIZE }
}

export interface Point {
  readonly x: number
  readonly y: number
}

export interface PlacedControlFlowNode extends Rect {
  readonly id: string
  readonly refId: string
  readonly parentId: string | null
  readonly scopeKey: string
  readonly depth: number
  readonly executable: SsisExecutableDto
  readonly isContainer: boolean
  readonly collapsed: boolean
  readonly descendantCount: number
  readonly inputPort: Point
  readonly outputPort: Point
  readonly collapseButtonRect?: Rect
}

export interface PlacedConstraint {
  readonly id: string
  readonly scopeKey: string
  readonly constraint: SsisPrecedenceConstraintDto
  readonly fromId: string
  readonly toId: string
  readonly p0: Point
  readonly cp1: Point
  readonly cp2: Point
  readonly p3: Point
  readonly samples: readonly Point[]
  readonly mid: Point
  readonly endAngle: number
  readonly badgeText: string
  readonly bounds: Rect
}

export interface PlacedCanvasAnnotation extends Rect {
  readonly id: string
  readonly text: string
  readonly parentId?: string
}

export interface ControlFlowScene {
  readonly nodes: readonly PlacedControlFlowNode[]
  readonly nodeById: ReadonlyMap<string, PlacedControlFlowNode>
  readonly nodeByRefId: ReadonlyMap<string, PlacedControlFlowNode>
  readonly constraints: readonly PlacedConstraint[]
  readonly constraintById: ReadonlyMap<string, PlacedConstraint>
  readonly annotations?: readonly PlacedCanvasAnnotation[]
  readonly bounds: Rect
  /** How far the separation of overlapping siblings moved a node, with its containers, from its saved position. */
  readonly shifts: ReadonlyMap<string, Point>
  /** The containers, null for the package, whose loose nodes stand in a wrapped block. */
  readonly wrappedScopes: ReadonlySet<string | null>
}

const CARD_SPACING: CardSpacing = { minX: 20, minY: 20, gapX: 26, gapY: 26 }

/** Rejects SSIS object names containing characters forbidden in DTS:refId / SSIS ObjectName (C-09). */
export function isValidSsisObjectName(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return false
  return !/[\\/:*?"<>|[\]\x00-\x1f]/.test(trimmed)
}

/** Places read-only SSDT `<AnnotationLayout>` notes from sidecar `layout.annotations` (L-01). */
export function placeCanvasAnnotations(layout: SsisCanvasLayoutDto): readonly PlacedCanvasAnnotation[] {
  if (!layout.annotations || layout.annotations.length === 0) return []
  const placed: PlacedCanvasAnnotation[] = []
  for (let i = 0; i < layout.annotations.length; i++) {
    const ann = layout.annotations[i]!
    const text = ann.text?.trim() ?? ''
    if (!text) continue
    const width = ann.width >= 80 ? Math.round(ann.width) : Math.min(340, Math.max(160, Math.round(text.length * 6.5) + 28))
    const lines = Math.max(1, text.split(/\r?\n/).reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / Math.max(16, Math.floor((width - 20) / 6.5)))), 0))
    const height = ann.height >= 36 ? Math.round(ann.height) : Math.min(260, Math.max(44, lines * 16 + 20))
    placed.push({
      id: ann.id || `annotation-${i + 1}`,
      text,
      x: Math.round(ann.x),
      y: Math.round(ann.y),
      width,
      height,
      ...(ann.parentId ? { parentId: ann.parentId } : {})
    })
  }
  return placed
}

export type CanvasHitTarget =
  | { readonly kind: 'collapseButton'; readonly nodeId: string }
  | { readonly kind: 'port'; readonly nodeId: string; readonly port: 'in' | 'out' }
  | { readonly kind: 'node'; readonly nodeId: string; readonly isContainer: boolean }
  | { readonly kind: 'constraint'; readonly constraintId: string }
  | { readonly kind: 'canvas' }

/** Stable layout key for a node in `.varia.json` (prefers RefId for SSDT seeding compatibility, falls back to id). */
export function layoutKeyOf(exec: Pick<SsisExecutableDto, 'refId' | 'id'>): string {
  return exec.refId || exec.id
}

function findGeometry(
  exec: Pick<SsisExecutableDto, 'refId' | 'id' | 'dtsId'>,
  nodes: Readonly<Record<string, SsisNodeGeometryDto>>,
  lowerNodes?: ReadonlyMap<string, SsisNodeGeometryDto>
): SsisNodeGeometryDto | undefined {
  if (exec.refId && nodes[exec.refId]) return nodes[exec.refId]
  if (exec.dtsId && nodes[exec.dtsId]) return nodes[exec.dtsId]
  if (exec.id && nodes[exec.id]) return nodes[exec.id]
  if (lowerNodes) {
    if (exec.refId) {
      const hit = lowerNodes.get(exec.refId.toLowerCase())
      if (hit) return hit
    }
    if (exec.dtsId) {
      const hit = lowerNodes.get(exec.dtsId.toLowerCase())
      if (hit) return hit
    }
    if (exec.id) {
      const hit = lowerNodes.get(exec.id.toLowerCase())
      if (hit) return hit
    }
  }
  return undefined
}

function countDescendants(exec: SsisExecutableDto): number {
  let count = 0
  for (const child of exec.executables) {
    count += 1 + countDescendants(child)
  }
  return count
}

interface AutoPlacement {
  readonly positions: Map<string, Point>
  /** Whether the nodes without a constraint stand in a block of their own. */
  readonly wrapped: boolean
}

/** Fits about five tasks beside each other. */
const MIN_WRAP_WIDTH = 1400

/**
 * Deterministic layered positions for a list of siblings: each node in the layer after its predecessors. With `wrapLoose`, nodes
 * without a constraint that would make the first layer too wide go into rows below the graph, where no line can cross them.
 */
export function computeAutoPositions(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  sizes: ReadonlyMap<string, { readonly width: number; readonly height: number }>,
  originX = 48,
  originY = 48,
  wrapLoose = true
): AutoPlacement {
  const positions = new Map<string, Point>()
  if (executables.length === 0) return { positions, wrapped: false }

  const byRef = new Map<string, SsisExecutableDto>()
  for (const exec of executables) {
    byRef.set(exec.refId || exec.id, exec)
    byRef.set(exec.id, exec)
  }

  const incoming = new Map<string, number>()
  const outgoing = new Map<string, string[]>()
  for (const exec of executables) {
    incoming.set(exec.id, 0)
    outgoing.set(exec.id, [])
  }

  for (const pc of constraints) {
    const from = byRef.get(pc.fromRefId)
    const to = byRef.get(pc.toRefId)
    if (!from || !to || from.id === to.id) continue
    outgoing.get(from.id)!.push(to.id)
    incoming.set(to.id, (incoming.get(to.id) ?? 0) + 1)
  }

  // Kahn's topological layering with cycle fallback.
  const layer = new Map<string, number>()
  const queue: string[] = []
  for (const exec of executables) {
    if ((incoming.get(exec.id) ?? 0) === 0) {
      layer.set(exec.id, 0)
      queue.push(exec.id)
    }
  }
  const visited = new Set<string>(queue)
  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]!
    const curLayer = layer.get(cur) ?? 0
    for (const next of outgoing.get(cur) ?? []) {
      layer.set(next, Math.max(layer.get(next) ?? 0, curLayer + 1))
      const rem = (incoming.get(next) ?? 1) - 1
      incoming.set(next, rem)
      if (rem <= 0 && !visited.has(next)) {
        visited.add(next)
        queue.push(next)
      }
    }
  }
  // Any cycle nodes go on the next layer.
  let maxLayer = 0
  for (const l of layer.values()) maxLayer = Math.max(maxLayer, l)
  for (const exec of executables) {
    if (!layer.has(exec.id)) {
      maxLayer += 1
      layer.set(exec.id, maxLayer)
    }
  }

  const rows = new Map<number, SsisExecutableDto[]>()
  for (const exec of executables) {
    const l = layer.get(exec.id) ?? 0
    const list = rows.get(l) ?? []
    list.push(exec)
    rows.set(l, list)
  }

  const gapX = 48
  const gapY = 56
  const sizeOf = (item: SsisExecutableDto) => sizes.get(item.id) ?? { width: TASK_WIDTH, height: TASK_HEIGHT }
  const widthOf = (items: readonly SsisExecutableDto[]) => items.reduce((sum, item, index) => sum + sizeOf(item).width + (index > 0 ? gapX : 0), 0)

  const constrained = new Set(constraints.flatMap(pc => [pc.fromRefId, pc.toRefId]))
  const isLoose = (exec: SsisExecutableDto) => !constrained.has(exec.id) && !constrained.has(exec.refId)
  const loose = wrapLoose ? executables.filter(isLoose) : []
  const widestGraphRow = Math.max(0, ...[...rows.values()].map(items => widthOf(items.filter(item => !isLoose(item)))))
  const wrapped = loose.length > 0 && widthOf(rows.get(0) ?? []) > Math.max(MIN_WRAP_WIDTH, widestGraphRow)

  const lines = [...rows.keys()].sort((a, b) => a - b).map(l => wrapped ? rows.get(l)!.filter(item => !isLoose(item)) : rows.get(l)!).filter(items => items.length > 0)
  const graphRows = lines.length
  let blockWidth = 0
  if (wrapped) {
    const area = loose.reduce((sum, item) => sum + (sizeOf(item).width + gapX) * (sizeOf(item).height + gapY), 0)
    const maxWidth = Math.max(MIN_WRAP_WIDTH, widestGraphRow, Math.sqrt(area * NORMAL_VIEW_SHAPE))
    const block: SsisExecutableDto[][] = []
    for (const item of loose) {
      const line = block.at(-1)
      if (line && widthOf([...line, item]) <= maxWidth) line.push(item)
      else block.push([item])
    }
    blockWidth = Math.max(...block.map(widthOf))
    lines.push(...block)
  }

  // Shorter layers stay centered. The rows of the block start at its left edge, so that their cards stand in columns.
  const widest = Math.max(blockWidth, ...lines.map(widthOf))
  let y = originY
  for (const [index, items] of lines.entries()) {
    let x = originX + Math.max(0, Math.round((widest - (index >= graphRows ? blockWidth : widthOf(items))) / 2))
    let maxH = 0
    for (const item of items) {
      const sz = sizeOf(item)
      positions.set(item.id, { x, y })
      x += sz.width + gapX
      maxH = Math.max(maxH, sz.height)
    }
    y += maxH + gapY
  }

  return { positions, wrapped }
}

/** Evaluates a cubic Bezier at parameter t in [0, 1]. */
export function cubicPoint(p0: Point, cp1: Point, cp2: Point, p3: Point, t: number): Point {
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

export function constraintBadgeText(pc: Pick<SsisPrecedenceConstraintDto, 'evalOp' | 'logicalAnd' | 'value'>, nameOutcome = false): string {
  // Success is what an arrow without a word means.
  if (nameOutcome && pc.value !== 'Success') return [pc.value, constraintBadgeText(pc)].filter(Boolean).join(' · ')
  const hasFx = pc.evalOp !== 'Constraint'
  const isOr = !pc.logicalAnd
  if (hasFx && isOr) return 'fx · OR'
  if (hasFx) return 'fx'
  if (isOr) return 'OR'
  return ''
}

/** What decides whether a constraint is met. The value of one that evaluates only its expression does not count. */
export function constraintOutcomeText(pc: Pick<SsisPrecedenceConstraintDto, 'evalOp' | 'value'>): string {
  if (pc.evalOp === 'Expression') return 'Expression'
  return pc.evalOp === 'Constraint' ? pc.value : `${pc.value} · fx`
}

/** About half of a badge's drawn width, and how far to each side of its middle it can be clicked. */
const badgeHalfWidth = (text: string) => 7 + text.length * 3
const badgeReach = (text: string) => Math.max(28, 8 + text.length * 3.5)
const onBadge = ({ badgeText, mid }: PlacedConstraint, x: number, y: number, reach: number) => badgeText !== '' && Math.abs(x - mid.x) <= reach && Math.abs(y - mid.y) <= 12

function routeConstraint(
  pc: SsisPrecedenceConstraintDto,
  scopeKey: string,
  from: PlacedControlFlowNode,
  to: PlacedControlFlowNode,
  parallelIndex: number,
  parallelCount: number,
  nameOutcome: boolean
): PlacedConstraint {
  const offset = parallelCount > 1 ? (parallelIndex - (parallelCount - 1) / 2) * 24 : 0
  const dx = (to.x + to.width / 2) - (from.x + from.width / 2)
  const dy = to.y - (from.y + from.height)

  let p0: Point
  let p3: Point
  let cp1: Point
  let cp2: Point

  if (dy >= -16) {
    // Top-to-bottom natural flow
    p0 = { x: from.outputPort.x + offset * 0.4, y: from.outputPort.y }
    p3 = { x: to.inputPort.x + offset * 0.4, y: to.inputPort.y }
    const bend = Math.max(36, Math.min(140, Math.abs(p3.y - p0.y) * 0.55 + Math.abs(p3.x - p0.x) * 0.15))
    cp1 = { x: p0.x + offset, y: p0.y + bend }
    cp2 = { x: p3.x + offset, y: p3.y - bend }
  } else if (Math.abs(dx) >= from.width * 0.65) {
    // Side-to-side horizontal flow when target is beside/above source
    const goingRight = dx >= 0
    p0 = { x: goingRight ? from.x + from.width : from.x, y: from.y + from.height / 2 + offset * 0.4 }
    p3 = { x: goingRight ? to.x : to.x + to.width, y: to.y + to.height / 2 + offset * 0.4 }
    const bend = Math.max(44, Math.min(140, Math.abs(p3.x - p0.x) * 0.45))
    cp1 = { x: p0.x + (goingRight ? bend : -bend), y: p0.y }
    cp2 = { x: p3.x + (goingRight ? -bend : bend), y: p3.y }
  } else {
    // Back-edge loop around the side
    const side = offset < 0 ? -1 : 1
    p0 = { x: from.outputPort.x, y: from.outputPort.y }
    p3 = { x: to.inputPort.x, y: to.inputPort.y }
    const detourX = (side > 0 ? Math.max(from.x + from.width, to.x + to.width) + 56 : Math.min(from.x, to.x) - 56) + offset
    cp1 = { x: detourX, y: p0.y + 44 }
    cp2 = { x: detourX, y: p3.y - 44 }
  }

  const steps = 20
  const samples: Point[] = []
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (let i = 0; i <= steps; i++) {
    const pt = cubicPoint(p0, cp1, cp2, p3, i / steps)
    samples.push(pt)
    minX = Math.min(minX, pt.x)
    minY = Math.min(minY, pt.y)
    maxX = Math.max(maxX, pt.x)
    maxY = Math.max(maxY, pt.y)
  }

  const mid = cubicPoint(p0, cp1, cp2, p3, 0.5)
  const badgeText = constraintBadgeText(pc, nameOutcome)
  if (badgeText) {
    // A badge can be wider than its line's own box, and it is drawn and hit only inside the constraint's.
    minX = Math.min(minX, mid.x - badgeReach(badgeText))
    maxX = Math.max(maxX, mid.x + badgeReach(badgeText))
  }
  const prev = samples[samples.length - 2] ?? p0
  const endAngle = Math.atan2(p3.y - prev.y, p3.x - prev.x)

  return {
    id: pc.id,
    scopeKey,
    constraint: pc,
    fromId: from.id,
    toId: to.id,
    p0,
    cp1,
    cp2,
    p3,
    samples,
    mid,
    endAngle,
    badgeText,
    bounds: { x: minX - 10, y: minY - 10, width: Math.max(20, maxX - minX + 20), height: Math.max(20, maxY - minY + 20) }
  }
}

/**
 * Builds the complete placed Control Flow scene (recursively auto-sizing expanded containers to enclose children,
 * shrinking collapsed containers and hiding internal descendants, and routing all visible precedence constraints).
 */
export function buildControlFlowScene(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  layout: SsisCanvasLayoutDto,
  rootScopeKey = 'Package',
  collapsedOverride?: ReadonlySet<string>,
  /** Say Failure and Completion in the constraints' badges, where color cannot tell them. */
  nameOutcomes = false
): ControlFlowScene {
  const placedList: PlacedControlFlowNode[] = []
  const nodeById = new Map<string, PlacedControlFlowNode>()
  const nodeByRefId = new Map<string, PlacedControlFlowNode>()
  const placedConstraints: PlacedConstraint[] = []
  const constraintById = new Map<string, PlacedConstraint>()
  const shifts = new Map<string, Point>()
  const lowerNodes = new Map<string, SsisNodeGeometryDto>()
  for (const [key, geom] of Object.entries(layout.nodes)) {
    const lower = key.toLowerCase()
    if (!lowerNodes.has(lower)) lowerNodes.set(lower, geom)
  }

  /** A diagram that somebody has arranged keeps its nodes where they are, so only one without any saved position is wrapped. */
  const nonePlaced = (list: readonly SsisExecutableDto[]) => !list.some(exec => findGeometry(exec, layout.nodes, lowerNodes))

  // Step 1: Measure desired sizes bottom-up so auto-layout knows container footprints.
  const measuredSizes = new Map<string, { width: number; height: number }>()
  const measureSubtree = (list: readonly SsisExecutableDto[], siblingConstraints: readonly SsisPrecedenceConstraintDto[]) => {
    for (const exec of list) {
      const geom = findGeometry(exec, layout.nodes, lowerNodes)
      const isContainer = exec.isContainer || isContainerKind(exec.kind)
      if (!isContainer) {
        measuredSizes.set(exec.id, {
          width: geom && geom.width >= 140 ? geom.width : TASK_WIDTH,
          height: geom && geom.height >= 44 ? geom.height : TASK_HEIGHT
        })
        continue
      }
      const collapsed = collapsedOverride ? collapsedOverride.has(exec.id) : !!geom?.collapsed
      if (collapsed) {
        measuredSizes.set(exec.id, { width: CONTAINER_COLLAPSED_WIDTH, height: CONTAINER_COLLAPSED_HEIGHT })
        continue
      }
      measureSubtree(exec.executables, exec.precedenceConstraints)
      if (exec.executables.length === 0) {
        measuredSizes.set(exec.id, {
          width: Math.max(CONTAINER_MIN_WIDTH, geom?.width ?? CONTAINER_MIN_WIDTH),
          height: Math.max(CONTAINER_MIN_HEIGHT, geom?.height ?? CONTAINER_MIN_HEIGHT)
        })
      } else {
        // Compute natural child footprint — skip computeAutoPositions when all children already have saved geometry (M-07).
        const allChildrenPlaced = exec.executables.every(child => Boolean(findGeometry(child, layout.nodes, lowerNodes)))
        if (allChildrenPlaced) {
          let minX = Infinity
          let minY = Infinity
          let maxR = -Infinity
          let maxB = -Infinity
          for (const child of exec.executables) {
            const g = findGeometry(child, layout.nodes, lowerNodes)!
            const sz = measuredSizes.get(child.id) ?? { width: TASK_WIDTH, height: TASK_HEIGHT }
            minX = Math.min(minX, g.x)
            minY = Math.min(minY, g.y)
            maxR = Math.max(maxR, g.x + sz.width)
            maxB = Math.max(maxB, g.y + sz.height)
          }
          const spanW = Number.isFinite(minX) ? maxR - minX : 0
          const spanH = Number.isFinite(minY) ? maxB - minY : 0
          measuredSizes.set(exec.id, {
            width: Math.max(CONTAINER_MIN_WIDTH, spanW + CONTAINER_PAD_X * 2, geom?.width ?? 0),
            height: Math.max(CONTAINER_MIN_HEIGHT, spanH + CONTAINER_PAD_TOP + CONTAINER_PAD_BOTTOM, geom?.height ?? 0)
          })
        } else {
          const { positions: childPositions } = computeAutoPositions(exec.executables, exec.precedenceConstraints, measuredSizes, 0, 0, nonePlaced(exec.executables))
          let maxR = 0
          let maxB = 0
          for (const child of exec.executables) {
            const pos = childPositions.get(child.id) ?? { x: 0, y: 0 }
            const sz = measuredSizes.get(child.id) ?? { width: TASK_WIDTH, height: TASK_HEIGHT }
            maxR = Math.max(maxR, pos.x + sz.width)
            maxB = Math.max(maxB, pos.y + sz.height)
          }
          measuredSizes.set(exec.id, {
            width: Math.max(CONTAINER_MIN_WIDTH, maxR + CONTAINER_PAD_X * 2, geom?.width ?? 0),
            height: Math.max(CONTAINER_MIN_HEIGHT, maxB + CONTAINER_PAD_TOP + CONTAINER_PAD_BOTTOM, geom?.height ?? 0)
          })
        }
      }
    }
    void siblingConstraints
  }
  measureSubtree(executables, constraints)

  // Track placed indices, subtree index ranges, and container-scoped annotations so gentle intra-scope
  // de-overlap shifts containers together with all descendants AND owned annotations rigidly before routing.
  const indexById = new Map<string, number>()
  const subtreeRangeById = new Map<string, { start: number; end: number }>()
  const pendingConstraintScopes: { readonly scopeConstraints: readonly SsisPrecedenceConstraintDto[]; readonly scopeKey: string }[] = []
  const annotationList: PlacedCanvasAnnotation[] = [...placeCanvasAnnotations(layout)]
  const claimedAnnotationIndices = new Set<number>()
  const hiddenAnnotationIndices = new Set<number>()
  const annotationsByContainerId = new Map<string, number[]>()

  const claimContainerAnnotations = (
    exec: SsisExecutableDto,
    geom: SsisNodeGeometryDto | undefined
  ): number[] => {
    const owned: number[] = []
    const matchKeys = new Set<string>()
    if (exec.refId) matchKeys.add(exec.refId.toLowerCase())
    if (exec.dtsId) matchKeys.add(exec.dtsId.toLowerCase())
    if (exec.id) matchKeys.add(exec.id.toLowerCase())

    for (let i = 0; i < annotationList.length; i++) {
      if (claimedAnnotationIndices.has(i)) continue
      const ann = annotationList[i]!
      if (ann.parentId) {
        if (matchKeys.has(ann.parentId.toLowerCase())) {
          claimedAnnotationIndices.add(i)
          owned.push(i)
        }
      } else if (geom && geom.width > 0 && geom.height > 0) {
        // Legacy sidecar fallback (before parentId was persisted): claim annotations seeded strictly inside the container's initial SSDT rect.
        if (ann.x >= geom.x && ann.x <= geom.x + geom.width && ann.y >= geom.y && ann.y <= geom.y + geom.height) {
          claimedAnnotationIndices.add(i)
          owned.push(i)
        }
      }
    }
    return owned
  }

  const shiftPlacedSubtree = (rootNodeId: string, dx: number, dy: number): void => {
    if (dx === 0 && dy === 0) return
    const range = subtreeRangeById.get(rootNodeId)
    if (!range) return
    for (let i = range.start; i < range.end; i++) {
      const n = placedList[i]!
      const nx = Math.round(n.x + dx)
      const ny = Math.round(n.y + dy)
      const updated: PlacedControlFlowNode = {
        ...n,
        x: nx,
        y: ny,
        inputPort: { x: nx + n.width / 2, y: ny },
        outputPort: { x: nx + n.width / 2, y: ny + n.height },
        ...(n.collapseButtonRect ? { collapseButtonRect: collapseButtonRectAt(nx, ny) } : {})
      }
      placedList[i] = updated
      nodeById.set(updated.id, updated)
      nodeByRefId.set(updated.refId, updated)
      const shifted = shifts.get(updated.id)
      shifts.set(updated.id, { x: (shifted?.x ?? 0) + dx, y: (shifted?.y ?? 0) + dy })
      const ownedAnns = annotationsByContainerId.get(updated.id)
      if (ownedAnns) {
        for (const annIdx of ownedAnns) {
          const ann = annotationList[annIdx]!
          annotationList[annIdx] = { ...ann, x: Math.round(ann.x + dx), y: Math.round(ann.y + dy) }
        }
      }
    }
  }

  /**
   * The spot a card was given: its saved position, at its saved size where it is drawn larger. An expanded container counts
   * as its header, because the cards around it may have been placed while it was collapsed.
   */
  const savedSpot = (node: PlacedControlFlowNode): Rect => {
    const shift = shifts.get(node.id) ?? { x: 0, y: 0 }, at = { x: node.x - shift.x, y: node.y - shift.y }
    if (node.isContainer && !node.collapsed) return { ...at, width: CONTAINER_COLLAPSED_WIDTH, height: CONTAINER_COLLAPSED_HEIGHT }
    const saved = findGeometry(node.executable, layout.nodes, lowerNodes)
    return { ...at, width: Math.min(node.width, saved?.width || node.width), height: Math.min(node.height, saved?.height || node.height) }
  }

  /**
   * On which side of `a` the card `b` was placed, when the spots of both tell; it then gives way in that direction. One that
   * was below the header of an expanded container goes below it, unless it is mostly to the right of the container anyway.
   */
  const placedSide = (a: PlacedControlFlowNode, b: PlacedControlFlowNode): 'below' | 'right' | undefined => {
    const from = savedSpot(a), to = savedSpot(b)
    const below = to.y >= from.y + from.height, right = to.x >= from.x + from.width
    if (below && right) return !a.isContainer || a.collapsed ? undefined : to.x + b.width / 2 <= from.x + a.width ? 'below' : 'right'
    return below ? 'below' : right ? 'right' : undefined
  }

  const resolveScopeOverlaps = (scopeIds: readonly string[]): void => {
    if (scopeIds.length < 2) return
    const ordered = [...scopeIds].sort((aId, bId) => {
      const a = nodeById.get(aId)!
      const b = nodeById.get(bId)!
      if (Math.abs(a.y - b.y) > 8) return a.y - b.y
      if (Math.abs(a.x - b.x) > 8) return a.x - b.x
      return a.id.localeCompare(b.id)
    })

    for (let iter = 0; iter < 8; iter++) {
      let moved = false
      for (let i = 0; i < ordered.length; i++) {
        let a = nodeById.get(ordered[i]!)!
        for (let j = i + 1; j < ordered.length; j++) {
          const b = nodeById.get(ordered[j]!)!
          // Separate nodes that overlap OR were squeezed below the minimum clearance along their stacking axis
          // (e.g. SSDT 150x42 tasks expanding to Varia's 64px height collapses a 24px arrow gap to 2px).
          const { vertically: tooCloseVertically, horizontally: tooCloseHorizontally } = cardsTooClose(a, b, CARD_SPACING)
          if (!tooCloseVertically && !tooCloseHorizontally) continue

          // A card a little above the header of an expanded container, and beside it, makes room for the container.
          if (tooCloseHorizontally && b.isContainer && !b.collapsed && placedSide(b, a) === 'right' && savedSpot(a).y + savedSpot(a).height > savedSpot(b).y) {
            shiftPlacedSubtree(a.id, Math.round(b.x + b.width + CARD_SPACING.gapX - a.x), 0)
            a = nodeById.get(a.id)!
            moved = true
            continue
          }

          const dxCenter = (b.x + b.width / 2) - (a.x + a.width / 2)
          const dyCenter = (b.y + b.height / 2) - (a.y + a.height / 2)
          const side = placedSide(a, b)
          const down = side ? side === 'below' || !tooCloseHorizontally : tooCloseVertically && (!tooCloseHorizontally || Math.abs(dyCenter) >= Math.abs(dxCenter) * 0.6)
          if (down) {
            const dy = Math.round(a.y + a.height + CARD_SPACING.gapY - b.y)
            if (dy > 0) {
              shiftPlacedSubtree(b.id, 0, dy)
              moved = true
            }
          } else {
            const dx = Math.round(a.x + a.width + CARD_SPACING.gapX - b.x)
            if (dx > 0) {
              shiftPlacedSubtree(b.id, dx, 0)
              moved = true
            }
          }
        }
      }
      if (!moved) break
    }
  }

  const wrappedScopes = new Set<string | null>()

  // Step 2: Place nodes recursively (parent-first for coordinates, then bottom-up container bound expansion).
  const placeScope = (
    list: readonly SsisExecutableDto[],
    scopeConstraints: readonly SsisPrecedenceConstraintDto[],
    parentId: string | null,
    scopeKey: string,
    depth: number,
    originX: number,
    originY: number
  ): PlacedControlFlowNode[] => {
    const needsAuto = list.some(exec => !findGeometry(exec, layout.nodes, lowerNodes))
    const auto = needsAuto ? computeAutoPositions(list, scopeConstraints, measuredSizes, originX, originY, nonePlaced(list)) : undefined
    if (auto?.wrapped) wrappedScopes.add(parentId)
    const scopeIds: string[] = []

    for (const exec of list) {
      const geom = findGeometry(exec, layout.nodes, lowerNodes)
      const isContainer = exec.isContainer || isContainerKind(exec.kind)
      const collapsed = isContainer && (collapsedOverride ? collapsedOverride.has(exec.id) : !!geom?.collapsed)
      const autoPos = auto?.positions.get(exec.id) ?? { x: originX, y: originY }
      const x = geom ? geom.x : autoPos.x
      const y = geom ? geom.y : autoPos.y
      const measured = measuredSizes.get(exec.id) ?? { width: TASK_WIDTH, height: TASK_HEIGHT }
      let width = collapsed ? CONTAINER_COLLAPSED_WIDTH : measured.width
      let height = collapsed ? CONTAINER_COLLAPSED_HEIGHT : measured.height

      let boxX = x
      let boxY = y

      // Place container first in draw order (so children render above their container background)
      const placeholderIndex = placedList.length
      placedList.push(null as unknown as PlacedControlFlowNode)

      let childPlaced: PlacedControlFlowNode[] = []
      if (isContainer && !collapsed && exec.executables.length > 0) {
        childPlaced = placeScope(
          exec.executables,
          exec.precedenceConstraints,
          exec.id,
          exec.refId || exec.id,
          depth + 1,
          x + CONTAINER_PAD_X,
          y + CONTAINER_PAD_TOP
        )
      }

      // Claim container-scoped SSDT annotations after inner containers have claimed theirs.
      const ownedAnnotationIndices = isContainer ? claimContainerAnnotations(exec, geom) : []
      if (isContainer && collapsed) {
        for (const annIdx of ownedAnnotationIndices) {
          hiddenAnnotationIndices.add(annIdx)
        }
      }

      if (isContainer && !collapsed && (childPlaced.length > 0 || ownedAnnotationIndices.length > 0)) {
        // Auto-size expanded container to enclose all placed children AND container-scoped annotations with clean padding!
        let minChildX = Infinity
        let minChildY = Infinity
        let maxChildR = -Infinity
        let maxChildB = -Infinity
        for (const child of childPlaced) {
          minChildX = Math.min(minChildX, child.x)
          minChildY = Math.min(minChildY, child.y)
          maxChildR = Math.max(maxChildR, child.x + child.width)
          maxChildB = Math.max(maxChildB, child.y + child.height)
        }

        if (ownedAnnotationIndices.length > 0) {
          const ANN_CLEARANCE = 14
          const ANN_GAP = 18
          const placedAnnsInContainer: Rect[] = []
          for (const annIdx of ownedAnnotationIndices) {
            let ann = annotationList[annIdx]!
            const collidesWithContent = (rect: Rect): boolean => {
              for (const child of childPlaced) {
                const ox = Math.min(rect.x + rect.width, child.x + child.width) - Math.max(rect.x, child.x)
                const oy = Math.min(rect.y + rect.height, child.y + child.height) - Math.max(rect.y, child.y)
                if (ox > -ANN_CLEARANCE && oy > -ANN_CLEARANCE) return true
              }
              for (const prev of placedAnnsInContainer) {
                const ox = Math.min(rect.x + rect.width, prev.x + prev.width) - Math.max(rect.x, prev.x)
                const oy = Math.min(rect.y + rect.height, prev.y + prev.height) - Math.max(rect.y, prev.y)
                if (ox > -ANN_CLEARANCE && oy > -ANN_CLEARANCE) return true
              }
              return false
            }

            if (collidesWithContent(ann)) {
              const anchorBottom = Math.max(
                Number.isFinite(maxChildB) ? maxChildB : boxY + CONTAINER_PAD_TOP,
                ...placedAnnsInContainer.map(r => r.y + r.height)
              )
              const targetX = Math.max(ann.x, Number.isFinite(minChildX) ? minChildX : boxX + CONTAINER_PAD_X)
              ann = { ...ann, x: Math.round(targetX), y: Math.round(anchorBottom + ANN_GAP) }
              annotationList[annIdx] = ann
            }

            placedAnnsInContainer.push(ann)
            minChildX = Math.min(minChildX, ann.x)
            minChildY = Math.min(minChildY, ann.y)
            maxChildR = Math.max(maxChildR, ann.x + ann.width)
            maxChildB = Math.max(maxChildB, ann.y + ann.height)
          }
        }

        if (Number.isFinite(minChildX)) {
          const neededLeft = minChildX - CONTAINER_PAD_X
          const neededTop = minChildY - CONTAINER_PAD_TOP
          const neededRight = maxChildR + CONTAINER_PAD_X
          const neededBottom = maxChildB + CONTAINER_PAD_BOTTOM
          // Measured from the tasks' own corner, which can lie outside the saved box, the size would reach too far from there.
          const right = Math.max(boxX + (geom?.width ?? width), neededRight)
          const bottom = Math.max(boxY + (geom?.height ?? height), neededBottom)
          boxX = Math.min(boxX, neededLeft)
          boxY = Math.min(boxY, neededTop)
          width = Math.max(CONTAINER_MIN_WIDTH, right - boxX)
          height = Math.max(CONTAINER_MIN_HEIGHT, bottom - boxY)
        }
      }

      const placed: PlacedControlFlowNode = {
        id: exec.id,
        refId: exec.refId || exec.id,
        parentId,
        scopeKey,
        depth,
        executable: exec,
        isContainer,
        collapsed,
        descendantCount: isContainer ? countDescendants(exec) : 0,
        x: boxX,
        y: boxY,
        width,
        height,
        inputPort: { x: boxX + width / 2, y: boxY },
        outputPort: { x: boxX + width / 2, y: boxY + height },
        ...(isContainer ? { collapseButtonRect: collapseButtonRectAt(boxX, boxY) } : {})
      }

      placedList[placeholderIndex] = placed
      indexById.set(placed.id, placeholderIndex)
      subtreeRangeById.set(placed.id, { start: placeholderIndex, end: placedList.length })
      if (ownedAnnotationIndices.length > 0) {
        annotationsByContainerId.set(placed.id, ownedAnnotationIndices)
      }
      nodeById.set(placed.id, placed)
      nodeByRefId.set(placed.refId, placed)
      scopeIds.push(placed.id)
    }

    // Gently separate any overlapping siblings (e.g. compact SSDT 150x42 cards expanded to Varia's 64px card height).
    resolveScopeOverlaps(scopeIds)
    pendingConstraintScopes.push({ scopeConstraints, scopeKey })

    return scopeIds.map(id => nodeById.get(id)!)
  }

  placeScope(executables, constraints, null, rootScopeKey, 0, 64, 56)

  // Step 3: Route all precedence constraints from final non-overlapping node positions.
  for (const { scopeConstraints, scopeKey } of pendingConstraintScopes) {
    const pairCounts = new Map<string, number>()
    for (const pc of scopeConstraints) {
      const from = nodeByRefId.get(pc.fromRefId) ?? nodeById.get(pc.fromRefId)
      const to = nodeByRefId.get(pc.toRefId) ?? nodeById.get(pc.toRefId)
      if (!from || !to) continue
      const key = `${from.id}->${to.id}`
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1)
    }
    const pairSeen = new Map<string, number>()
    for (const pc of scopeConstraints) {
      const from = nodeByRefId.get(pc.fromRefId) ?? nodeById.get(pc.fromRefId)
      const to = nodeByRefId.get(pc.toRefId) ?? nodeById.get(pc.toRefId)
      if (!from || !to) continue
      const key = `${from.id}->${to.id}`
      const idx = pairSeen.get(key) ?? 0
      pairSeen.set(key, idx + 1)
      const routed = routeConstraint(pc, scopeKey, from, to, idx, pairCounts.get(key) ?? 1, nameOutcomes)
      placedConstraints.push(routed)
      constraintById.set(routed.id, routed)
    }
  }
  const placedAnnotations = annotationList.filter((_, idx) => !hiddenAnnotationIndices.has(idx))

  // Compute overall scene bounding box (including read-only SSDT annotations, L-01)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const node of placedList) {
    minX = Math.min(minX, node.x)
    minY = Math.min(minY, node.y)
    maxX = Math.max(maxX, node.x + node.width)
    maxY = Math.max(maxY, node.y + node.height)
  }
  for (const edge of placedConstraints) {
    minX = Math.min(minX, edge.bounds.x)
    minY = Math.min(minY, edge.bounds.y)
    maxX = Math.max(maxX, edge.bounds.x + edge.bounds.width)
    maxY = Math.max(maxY, edge.bounds.y + edge.bounds.height)
  }
  for (const ann of placedAnnotations) {
    minX = Math.min(minX, ann.x)
    minY = Math.min(minY, ann.y)
    maxX = Math.max(maxX, ann.x + ann.width)
    maxY = Math.max(maxY, ann.y + ann.height)
  }
  const bounds: Rect = Number.isFinite(minX)
    ? { x: minX - 40, y: minY - 40, width: Math.max(320, maxX - minX + 80), height: Math.max(240, maxY - minY + 80) }
    : { x: 0, y: 0, width: 800, height: 500 }

  return {
    nodes: placedList,
    nodeById,
    nodeByRefId,
    constraints: placedConstraints,
    constraintById,
    annotations: placedAnnotations,
    bounds,
    shifts,
    wrappedScopes
  }
}

// ============================================================================
// Hit-Testing
// ============================================================================

function pointInRect(x: number, y: number, rect: Rect, pad = 0): boolean {
  return x >= rect.x - pad && x <= rect.x + rect.width + pad && y >= rect.y - pad && y <= rect.y + rect.height + pad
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

export function hitTestScene(scene: ControlFlowScene, worldX: number, worldY: number): CanvasHitTarget {
  // 1. Container collapse buttons (deepest first)
  for (let i = scene.nodes.length - 1; i >= 0; i--) {
    const node = scene.nodes[i]!
    if (node.collapseButtonRect && pointInRect(worldX, worldY, node.collapseButtonRect, 3)) {
      return { kind: 'collapseButton', nodeId: node.id }
    }
  }

  // 2. Non-container task ports first (deepest first)
  for (let i = scene.nodes.length - 1; i >= 0; i--) {
    const node = scene.nodes[i]!
    if (node.isContainer) continue
    if (Math.hypot(worldX - node.outputPort.x, worldY - node.outputPort.y) <= PORT_RADIUS + 4) {
      return { kind: 'port', nodeId: node.id, port: 'out' }
    }
    if (Math.hypot(worldX - node.inputPort.x, worldY - node.inputPort.y) <= PORT_RADIUS + 4) {
      return { kind: 'port', nodeId: node.id, port: 'in' }
    }
  }

  // 3. Task bodies BEFORE parent container ports so child tasks inside containers are never hijacked by enclosing ports (M-23).
  for (let i = scene.nodes.length - 1; i >= 0; i--) {
    const node = scene.nodes[i]!
    if (!node.isContainer && pointInRect(worldX, worldY, node)) {
      return { kind: 'node', nodeId: node.id, isContainer: false }
    }
  }

  // 4. Container ports (deepest first)
  for (let i = scene.nodes.length - 1; i >= 0; i--) {
    const node = scene.nodes[i]!
    if (!node.isContainer) continue
    if (Math.hypot(worldX - node.outputPort.x, worldY - node.outputPort.y) <= PORT_RADIUS + 4) {
      return { kind: 'port', nodeId: node.id, port: 'out' }
    }
    if (Math.hypot(worldX - node.inputPort.x, worldY - node.inputPort.y) <= PORT_RADIUS + 4) {
      return { kind: 'port', nodeId: node.id, port: 'in' }
    }
  }

  // 5. Constraints before outer container background so edges inside containers are clickable!
  // A badge comes before another constraint's line, which is drawn under it.
  for (let i = scene.constraints.length - 1; i >= 0; i--) {
    const edge = scene.constraints[i]!
    if (onBadge(edge, worldX, worldY, badgeHalfWidth(edge.badgeText))) return { kind: 'constraint', constraintId: edge.id }
  }
  const hitRadiusSq = 9 * 9
  for (let i = scene.constraints.length - 1; i >= 0; i--) {
    const edge = scene.constraints[i]!
    if (!pointInRect(worldX, worldY, edge.bounds, 12)) continue
    if (onBadge(edge, worldX, worldY, badgeReach(edge.badgeText))) return { kind: 'constraint', constraintId: edge.id }
    for (let s = 1; s < edge.samples.length; s++) {
      if (distToSegmentSq(worldX, worldY, edge.samples[s - 1]!, edge.samples[s]!) <= hitRadiusSq) {
        return { kind: 'constraint', constraintId: edge.id }
      }
    }
  }

  // 6. Containers (deepest first)
  for (let i = scene.nodes.length - 1; i >= 0; i--) {
    const node = scene.nodes[i]!
    if (node.isContainer && pointInRect(worldX, worldY, node)) {
      return { kind: 'node', nodeId: node.id, isContainer: true }
    }
  }

  return { kind: 'canvas' }
}

/** Finds the deepest expanded container enclosing point `(worldX, worldY)` (for Toolbox drag-drop into containers). */
export function findContainerAtPoint(scene: ControlFlowScene, worldX: number, worldY: number, excludeIds?: ReadonlySet<string>): PlacedControlFlowNode | undefined {
  for (let i = scene.nodes.length - 1; i >= 0; i--) {
    const node = scene.nodes[i]!
    if (!node.isContainer || node.collapsed) continue
    if (excludeIds?.has(node.id)) continue
    if (pointInRect(worldX, worldY, node)) return node
  }
  return undefined
}

export function nodesInMarquee(scene: ControlFlowScene, marquee: Rect): string[] {
  const rx = marquee.width >= 0 ? marquee.x : marquee.x + marquee.width
  const ry = marquee.height >= 0 ? marquee.y : marquee.y + marquee.height
  const rw = Math.abs(marquee.width)
  const rh = Math.abs(marquee.height)
  const hits: string[] = []
  for (const node of scene.nodes) {
    if (node.x <= rx + rw && node.x + node.width >= rx && node.y <= ry + rh && node.y + node.height >= ry) {
      hits.push(node.id)
    }
  }
  return hits
}

// ============================================================================
// Immutable Graph Mutations (Clean Git: Logical vs Layout separation!)
// ============================================================================

export interface GraphScopeState {
  readonly executables: readonly SsisExecutableDto[]
  readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
  readonly layout: SsisCanvasLayoutDto
}

function newGuidBrace(): string {
  const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().toUpperCase()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
      const r = Math.floor(Math.random() * 16)
      const v = ch === 'x' ? r : (r & 0x3) | 0x8
      return v.toString(16).toUpperCase()
    })
  return `{${id}}`
}

function newScriptProjectName(prefix: 'ST' | 'SC'): string {
  const hex = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replaceAll('-', '').toLowerCase()
    : 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16))
  return `${prefix}_${hex}`
}

function createInitialScriptTaskObjectDataXml(projectName: string): string {
  return `<DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts"><ScriptProject Name="${projectName}" VSTAMajorVersion="17" VSTAMinorVersion="0" Language="CSharp" EntryPoint="Main" /></DTS:ObjectData>`
}

function collectSiblingNames(list: readonly SsisExecutableDto[]): Set<string> {
  return new Set(list.map(item => item.objectName.toLowerCase()))
}

function uniqueName(base: string, existing: ReadonlySet<string>): string {
  if (!existing.has(base.toLowerCase())) return base
  let n = 1
  while (existing.has(`${base} ${n}`.toLowerCase())) n++
  return `${base} ${n}`
}

export function findExecutableById(list: readonly SsisExecutableDto[], id: string): SsisExecutableDto | undefined {
  for (const exec of list) {
    if (exec.id === id) return exec
    const nested = findExecutableById(exec.executables, id)
    if (nested) return nested
  }
  return undefined
}

/** Returns lowercase objectNames of all siblings sharing the same parent container/package scope as `targetId` (excluding `targetId`). */
export function findSiblingExecutableNames(list: readonly SsisExecutableDto[], targetId: string): ReadonlySet<string> {
  if (list.some(exec => exec.id === targetId)) {
    const names = new Set<string>()
    for (const exec of list) {
      if (exec.id !== targetId) names.add(exec.objectName.toLowerCase())
    }
    return names
  }
  for (const exec of list) {
    if (exec.executables.length === 0) continue
    const nested = findSiblingExecutableNames(exec.executables, targetId)
    if (nested.size > 0 || findExecutableById(exec.executables, targetId)) return nested
  }
  return new Set()
}

/** Returns outer-to-inner ancestor container IDs enclosing `targetId` (empty when top-level or not found). */
export function findAncestorContainerIds(list: readonly SsisExecutableDto[], targetId: string): readonly string[] {
  for (const exec of list) {
    if (exec.id === targetId) return []
    if (exec.executables.length > 0 && findExecutableById(exec.executables, targetId)) {
      return [exec.id, ...findAncestorContainerIds(exec.executables, targetId)]
    }
  }
  return []
}

/** Room for the badge on the middle of a constraint, whether or not it has one. */
export const constraintBadgeRoom = ({ mid }: PlacedConstraint): Rect => ({ x: mid.x - 20, y: mid.y - 9, width: 40, height: 18 })

/** The shown nodes that stand for a task or constraint: itself, a constraint's two ends, or the innermost shown container around it. */
export function shownNodesFor(scene: ControlFlowScene, executables: readonly SsisExecutableDto[], id: string): readonly string[] {
  const constraint = scene.constraintById.get(id)
  if (constraint) return [constraint.fromId, constraint.toId]
  if (scene.nodeById.has(id)) return [id]
  const containersAround = (list: readonly SsisExecutableDto[]): readonly string[] | undefined => {
    for (const exec of list) {
      if (exec.precedenceConstraints.some(pc => pc.id === id) || exec.executables.some(child => child.id === id)) return [exec.id]
      const inner = containersAround(exec.executables)
      if (inner) return [...inner, exec.id]
    }
    return undefined
  }
  const shown = containersAround(executables)?.find(container => scene.nodeById.has(container))
  return shown ? [shown] : []
}

export function collectDescendantIds(exec: SsisExecutableDto, out = new Set<string>()): Set<string> {
  for (const child of exec.executables) {
    out.add(child.id)
    collectDescendantIds(child, out)
  }
  return out
}

export function addExecutableFromToolbox(
  state: GraphScopeState,
  kind: SsisExecutableKind,
  position: Point,
  parentContainerId: string | null,
  rootScopeRefId = 'Package'
): { readonly state: GraphScopeState; readonly created: SsisExecutableDto } {
  const spec = toolboxItemForKind(kind)
  const dtsId = newGuidBrace()
  let created!: SsisExecutableDto

  const makeNode = (siblings: readonly SsisExecutableDto[], parentRefId: string): SsisExecutableDto => {
    const objectName = uniqueName(spec.defaultName, collectSiblingNames(siblings))
    const refId = `${parentRefId}\\${objectName}`
    created = {
      id: dtsId,
      refId,
      dtsId,
      objectName,
      creationName: spec.creationName,
      executableType: spec.executableType,
      kind: spec.kind,
      isContainer: spec.isContainer,
      disabled: false,
      delayValidation: false,
      hasDataFlow: spec.kind === 'DataFlow',
      dataFlowComponentCount: 0,
      propertyExpressions: [],
      executables: [],
      precedenceConstraints: [],
      eventHandlers: [],
      ...(spec.kind === 'ScriptTask'
        ? { objectDataXml: createInitialScriptTaskObjectDataXml(newScriptProjectName('ST')) }
        : {})
    }
    return created
  }

  let nextExecutables: readonly SsisExecutableDto[]
  if (!parentContainerId) {
    const node = makeNode(state.executables, rootScopeRefId)
    nextExecutables = [...state.executables, node]
  } else {
    let inserted = false
    const insertInto = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] => list.map(exec => {
      if (exec.id === parentContainerId && (exec.isContainer || isContainerKind(exec.kind))) {
        inserted = true
        const node = makeNode(exec.executables, exec.refId || exec.id)
        return { ...exec, executables: [...exec.executables, node] }
      }
      if (exec.executables.length > 0) {
        const nextChildren = insertInto(exec.executables)
        if (nextChildren !== exec.executables) return { ...exec, executables: nextChildren }
      }
      return exec
    })
    nextExecutables = insertInto(state.executables)
    if (!inserted) {
      const node = makeNode(state.executables, rootScopeRefId)
      nextExecutables = [...state.executables, node]
    }
  }

  const width = spec.isContainer ? CONTAINER_MIN_WIDTH : TASK_WIDTH
  const height = spec.isContainer ? CONTAINER_MIN_HEIGHT : TASK_HEIGHT
  const nextNodes: Record<string, SsisNodeGeometryDto> = {
    ...state.layout.nodes,
    [layoutKeyOf(created)]: {
      x: Math.round(position.x),
      y: Math.round(position.y),
      width,
      height,
      ...(spec.isContainer ? { collapsed: false } : {})
    }
  }

  const next: GraphScopeState = {
    executables: nextExecutables,
    precedenceConstraints: state.precedenceConstraints,
    layout: { ...state.layout, nodes: nextNodes }
  }
  return { created, state: settleDroppedNodes(state, next, new Set([created.id]), rootScopeRefId) }
}

/** Inserts a dynamically discovered 3rd-party / Feature Pack SSIS Control Flow task onto the canvas (PR 3C-5). */
export function addExtensionTaskFromToolbox(
  state: GraphScopeState,
  extension: SsisExtensionTaskView,
  position: Point,
  parentContainerId: string | null,
  rootScopeRefId = 'Package'
): { readonly state: GraphScopeState; readonly created: SsisExecutableDto } {
  const dtsId = newGuidBrace()
  const kind = classifyExecutableKind(extension.creationName, extension.creationName)
  const baseName = extension.name.trim() || 'Custom Task'
  let created!: SsisExecutableDto

  const makeNode = (siblings: readonly SsisExecutableDto[], parentRefId: string): SsisExecutableDto => {
    const objectName = uniqueName(baseName, collectSiblingNames(siblings))
    const refId = `${parentRefId}\\${objectName}`
    created = {
      id: dtsId,
      refId,
      dtsId,
      objectName,
      creationName: extension.creationName,
      executableType: extension.creationName,
      ...(extension.uiTypeName ? { uiTypeName: extension.uiTypeName } : {}),
      kind,
      isContainer: false,
      ...(extension.description ? { description: extension.description } : {}),
      disabled: false,
      delayValidation: false,
      hasDataFlow: kind === 'DataFlow',
      dataFlowComponentCount: 0,
      propertyExpressions: [],
      executables: [],
      precedenceConstraints: [],
      eventHandlers: []
    }
    return created
  }

  let nextExecutables: readonly SsisExecutableDto[]
  if (!parentContainerId) {
    const node = makeNode(state.executables, rootScopeRefId)
    nextExecutables = [...state.executables, node]
  } else {
    let inserted = false
    const insertInto = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] => list.map(exec => {
      if (exec.id === parentContainerId && (exec.isContainer || isContainerKind(exec.kind))) {
        inserted = true
        const node = makeNode(exec.executables, exec.refId || exec.id)
        return { ...exec, executables: [...exec.executables, node] }
      }
      if (exec.executables.length > 0) {
        const nextChildren = insertInto(exec.executables)
        if (nextChildren !== exec.executables) return { ...exec, executables: nextChildren }
      }
      return exec
    })
    nextExecutables = insertInto(state.executables)
    if (!inserted) {
      const node = makeNode(state.executables, rootScopeRefId)
      nextExecutables = [...state.executables, node]
    }
  }

  const nextNodes: Record<string, SsisNodeGeometryDto> = {
    ...state.layout.nodes,
    [layoutKeyOf(created)]: {
      x: Math.round(position.x),
      y: Math.round(position.y),
      width: TASK_WIDTH,
      height: TASK_HEIGHT
    }
  }

  const next: GraphScopeState = {
    executables: nextExecutables,
    precedenceConstraints: state.precedenceConstraints,
    layout: { ...state.layout, nodes: nextNodes }
  }
  return { created, state: settleDroppedNodes(state, next, new Set([created.id]), rootScopeRefId) }
}

/** Pure layout-only move: updates node coordinates (and rigidly moves descendants of moved containers, including hidden descendants of collapsed containers) without touching logical XML! */
export function moveNodesLayoutOnly(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  layout: SsisCanvasLayoutDto,
  selectedIds: ReadonlySet<string>,
  dx: number,
  dy: number,
  rootScopeKey = 'Package'
): SsisCanvasLayoutDto {
  if (selectedIds.size === 0 || (dx === 0 && dy === 0)) return layout
  const scene = buildControlFlowScene(executables, constraints, layout, rootScopeKey)

  // Expand moved set to include all descendants of any selected container (avoiding double-moving if both parent & child are selected)
  const effectiveIds = new Set<string>(selectedIds)
  for (const id of selectedIds) {
    const exec = findExecutableById(executables, id)
    if (exec) collectDescendantIds(exec, effectiveIds)
  }

  const nextNodes: Record<string, SsisNodeGeometryDto> = { ...layout.nodes }
  saveWrappedAround(scene, selectedIds, nextNodes)
  const movedVisibleIds = new Set<string>()
  for (const node of scene.nodes) {
    const key = layoutKeyOf(node.executable)
    if (!effectiveIds.has(node.id)) continue
    movedVisibleIds.add(node.id)
    const existing = findGeometry(node.executable, nextNodes)
    const baseW = node.collapsed ? (existing?.width ?? CONTAINER_MIN_WIDTH) : node.width
    const baseH = node.collapsed ? (existing?.height ?? CONTAINER_MIN_HEIGHT) : node.height
    nextNodes[key] = {
      x: Math.round(node.x + dx),
      y: Math.round(node.y + dy),
      width: baseW,
      height: baseH,
      ...(node.collapsed ? { collapsed: true } : existing?.collapsed !== undefined ? { collapsed: existing.collapsed } : {})
    }
  }

  // Translate hidden descendants of collapsed containers so expanding later never stretches geometry back to old coordinates (P1-12).
  // The container was saved where it was drawn, so they also take over how far the separation of siblings had moved it.
  const translateHidden = (list: readonly SsisExecutableDto[], containerShift: Point) => {
    for (const exec of list) {
      if (effectiveIds.has(exec.id) && !movedVisibleIds.has(exec.id)) {
        const existing = findGeometry(exec, nextNodes)
        if (existing) {
          const key = layoutKeyOf(exec)
          nextNodes[key] = {
            ...existing,
            x: Math.round(existing.x + dx + containerShift.x),
            y: Math.round(existing.y + dy + containerShift.y)
          }
        }
      }
      if (exec.executables.length > 0) translateHidden(exec.executables, movedVisibleIds.has(exec.id) ? scene.shifts.get(exec.id) ?? { x: 0, y: 0 } : containerShift)
    }
  }
  translateHidden(executables, { x: 0, y: 0 })

  return { ...layout, nodes: nextNodes }
}

/** Moves the saved positions of a node and everything in it, collapsed or not. */
function translateSaved(exec: SsisExecutableDto, dx: number, dy: number, nodes: Record<string, SsisNodeGeometryDto>): void {
  const saved = findGeometry(exec, nodes)
  if (saved) nodes[layoutKeyOf(exec)] = { ...saved, x: Math.round(saved.x + dx), y: Math.round(saved.y + dy) }
  for (const child of exec.executables) translateSaved(child, dx, dy, nodes)
}

/** Saves nodes that have no position of their own yet, which an automatic layout places, where `was` drew them. */
function saveWhereDrawn(was: ControlFlowScene, automatic: readonly PlacedControlFlowNode[], nodes: Record<string, SsisNodeGeometryDto>): void {
  for (const { id, x, y, width, height, executable } of automatic) {
    const shift = was.shifts.get(id) ?? { x: 0, y: 0 }
    nodes[layoutKeyOf(executable)] = { x: x - shift.x, y: y - shift.y, width, height }
  }
}

/**
 * Saves the wrapped blocks that the nodes `ids` or their containers are in where `was` drew them. A block is wrapped anew when
 * one of its nodes is saved or a container in it changes its size, which would throw its other nodes across the canvas.
 */
function saveWrappedAround(was: ControlFlowScene, ids: ReadonlySet<string>, nodes: Record<string, SsisNodeGeometryDto>): void {
  for (const scope of was.wrappedScopes) {
    const siblings = was.nodes.filter(node => node.parentId === scope)
    if (siblings.some(node => [...ids].some(id => isAncestorInScene(was, node.id, id)))) saveWhereDrawn(was, siblings, nodes)
  }
}

/**
 * A move from the keyboard: the nodes go exactly that far, also in a container that is drawn away from its saved position.
 * Where that would push their container against a card that does not give way, they go as far as there is room, or stay:
 * a distance that is saved but not drawn would have to be undone key by key, or end in a jump past that card.
 */
export function nudgeNodesLayoutOnly(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  layout: SsisCanvasLayoutDto,
  selectedIds: ReadonlySet<string>,
  dx: number,
  dy: number,
  rootScopeKey = 'Package'
): SsisCanvasLayoutDto {
  const nodes = { ...layout.nodes }
  saveWrappedAround(buildControlFlowScene(executables, constraints, layout, rootScopeKey), selectedIds, nodes)
  const standing = { ...layout, nodes }
  const nudged = nudgeStandingNodes(executables, constraints, standing, selectedIds, dx, dy, rootScopeKey)
  return nudged === standing ? layout : nudged
}

function nudgeStandingNodes(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  layout: SsisCanvasLayoutDto,
  selectedIds: ReadonlySet<string>,
  dx: number,
  dy: number,
  rootScopeKey: string
): SsisCanvasLayoutDto {
  const moved = moveNodesLayoutOnly(executables, constraints, layout, selectedIds, dx, dy, rootScopeKey)
  if (moved === layout) return layout
  const build = (nodes: SsisCanvasLayoutDto['nodes']) => buildControlFlowScene(executables, constraints, { ...layout, nodes }, rootScopeKey)
  const was = build(layout.nodes)
  const inside = was.nodes.filter(({ id, parentId }) => parentId && selectedIds.has(id) && ![...selectedIds].some(other => isAncestorInScene(was, other, parentId)))
  if (inside.length === 0) return moved
  const shiftIn = (scene: ControlFlowScene, id: string | null): Point => (id && scene.shifts.get(id)) || { x: 0, y: 0 }

  // The move saves where the nodes are drawn, which includes how far their container was moved. That is not saved.
  const nodes: Record<string, SsisNodeGeometryDto> = { ...moved.nodes }
  for (const { parentId, executable } of inside) {
    const { x, y } = shiftIn(was, parentId)
    translateSaved(executable, -x, -y, nodes)
  }
  const now = build(nodes)
  if (inside.every(({ parentId }) => shiftIn(now, parentId).x === shiftIn(was, parentId).x && shiftIn(now, parentId).y === shiftIn(was, parentId).y)) return { ...moved, nodes }

  // The containers around them would be drawn elsewhere, so start from containers that are saved where they are drawn.
  const pushedBack = (scene: ControlFlowScene) => inside.map(({ parentId }) => shiftIn(scene, parentId)).find(shift => shift.x !== 0 || shift.y !== 0)
  const savedAsDrawn = (moving: readonly PlacedControlFlowNode[]) => {
    const standing: Record<string, SsisNodeGeometryDto> = { ...layout.nodes }
    saveWhereDrawn(was, was.nodes.filter(node => !findGeometry(node.executable, standing) && moving.some(({ id }) => isAncestorInScene(was, id, node.id))), standing)
    for (const { id, parentId, executable } of moving) {
      const own = shiftIn(was, id), outer = shiftIn(was, parentId)
      translateSaved(executable, own.x - outer.x, own.y - outer.y, standing)
    }
    return { ...layout, nodes: standing }
  }
  let stood = savedAsDrawn(was.nodes.filter(node => inside.some(({ parentId }) => isAncestorInScene(was, node.id, parentId))))
  // Cards that are saved close together can push such a container again; saved where they are drawn, none of them does.
  if (pushedBack(build(stood.nodes))) stood = savedAsDrawn(was.nodes)
  const attempt = (x: number, y: number) => {
    const next = moveNodesLayoutOnly(executables, constraints, stood, selectedIds, x, y, rootScopeKey)
    return { next, back: pushedBack(build(next.nodes)) }
  }
  const whole = attempt(dx, dy)
  if (!whole.back) return whole.next
  const x = dx + whole.back.x, y = dy + whole.back.y
  if (x * dx < 0 || y * dy < 0 || Math.abs(x) > Math.abs(dx) || Math.abs(y) > Math.abs(dy) || (x === 0 && y === 0)) return layout
  const part = attempt(x, y)
  return part.back ? layout : part.next
}

/**
 * Keeps nodes where `was` drew them. Separating compact cards starts from their saved positions and an automatic layout
 * makes room for new nodes, so a change can move nodes it is not about; one that would move is saved where it stood.
 * A node that still has to give way, to a container that grew, does so from there. `held` lists containers before their children.
 * Returns the scene too, because building one takes a while in a large package; `drawn` is that of `after` when there is one.
 */
function holdNodesInPlace(
  was: ControlFlowScene, after: GraphScopeState, held: readonly PlacedControlFlowNode[], rootScopeKey: string, drawn?: ControlFlowScene
): DrawnScope {
  const none: Point = { x: 0, y: 0 }
  const nodes: Record<string, SsisNodeGeometryDto> = { ...after.layout.nodes }
  const build = () => buildControlFlowScene(after.executables, after.precedenceConstraints, { ...after.layout, nodes: { ...nodes } }, rootScopeKey)
  const wasShift = (id: string | null): Point => (id && was.shifts.get(id)) || none
  let next = drawn ?? build()
  let changed = false

  // Not those that the change deleted: their positions would stay behind in the layout.
  const automatic = held.filter(node => next.nodeById.has(node.id) && !findGeometry(node.executable, nodes))
  if (automatic.some(stood => {
    const node = next.nodeById.get(stood.id)
    return node && (node.x !== stood.x || node.y !== stood.y)
  })) {
    saveWhereDrawn(was, automatic, nodes)
    changed = true
    next = build()
  }

  /** How far the saved positions of a node were moved here, with its containers. */
  const applied = new Map<string, Point>()
  const appliedTo = (id: string | null): Point => (id && applied.get(id)) || none
  // Holding one node can change what separates the others, so look again until all of them stay.
  for (let round = 0; round < 12; round++) {
    let moved = false
    const strayed = (id: string | null): Point => {
      const shift = (id && next.shifts.get(id)) || none
      return { x: shift.x + appliedTo(id).x - wasShift(id).x, y: shift.y + appliedTo(id).y - wasShift(id).y }
    }
    for (const { id, parentId } of held) {
      // As it is now: with what was dropped into it, without what left it.
      const executable = next.nodeById.get(id)?.executable
      if (!executable) continue
      const own = strayed(id), container = strayed(parentId)
      if (own.x === container.x && own.y === container.y) continue
      const dx = appliedTo(parentId).x + wasShift(id).x - wasShift(parentId).x - appliedTo(id).x
      const dy = appliedTo(parentId).y + wasShift(id).y - wasShift(parentId).y - appliedTo(id).y
      if (dx === 0 && dy === 0) continue
      translateSaved(executable, dx, dy, nodes)
      for (const inside of collectDescendantIds(executable, new Set([id]))) applied.set(inside, { x: appliedTo(inside).x + dx, y: appliedTo(inside).y + dy })
      moved = true
    }
    if (!moved) break
    changed = true
    next = build()
  }
  return { state: changed ? { ...after, layout: { ...after.layout, nodes } } : after, scene: next }
}

/**
 * The automatic layout follows the constraints, so drawing or deleting one would lay out every node without a saved position
 * again. Those nodes stay where `before` drew them.
 */
function keepNodesWhereDrawn(before: GraphScopeState, after: GraphScopeState, rootScopeKey: string): GraphScopeState {
  const was = buildControlFlowScene(before.executables, before.precedenceConstraints, before.layout, rootScopeKey)
  return holdNodesInPlace(was, after, was.nodes, rootScopeKey).state
}

/** The top left corner that nodes in a container are not moved out past. */
function innerCorner(scene: ControlFlowScene, containerId: string | null): Point | undefined {
  const container = containerId ? scene.nodeById.get(containerId) : undefined
  return container && { x: container.x + CONTAINER_PAD_X, y: container.y + CONTAINER_PAD_TOP }
}

interface DrawnScope { readonly state: GraphScopeState; readonly scene: ControlFlowScene }

/**
 * Keeps the containers in `around` that became larger than `was` drew them in place: what they now cover makes room. The
 * innermost go first, because that can make the next ones grow. `places` is where the nodes are to be drawn and `nodes` their
 * saved positions, both changed here; `redraw` draws those.
 */
function makeRoomAround(
  was: ControlFlowScene, around: readonly PlacedControlFlowNode[], others: readonly PlacedControlFlowNode[],
  places: Map<string, Rect>, nodes: Record<string, SsisNodeGeometryDto>, drawn: DrawnScope, redraw: () => DrawnScope
): DrawnScope {
  let settled = drawn
  for (const depth of [...new Set(around.map(node => node.depth))].sort((a, b) => b - a)) {
    const { scene } = settled
    const grown = new Map<string | null, Set<string>>()
    for (const container of around) {
      const now = scene.nodeById.get(container.id)
      if (container.depth !== depth || !now) continue
      const children = scene.nodes.filter(node => node.parentId === container.id).map(node => places.get(node.id) ?? node)
      const x = Math.min(container.x, ...children.map(child => child.x - CONTAINER_PAD_X)), y = Math.min(container.y, ...children.map(child => child.y - CONTAINER_PAD_TOP))
      if (x === container.x && y === container.y && now.width <= container.width && now.height <= container.height) continue
      places.set(container.id, { x, y, width: now.width, height: now.height })
      grown.set(container.parentId, (grown.get(container.parentId) ?? new Set<string>()).add(container.id))
    }
    let moved = false
    for (const [parentId, containers] of grown) {
      const siblings = scene.nodes.filter(node => node.parentId === parentId)
      const moves = makeRoomFor(containers, new Map(siblings.map(node => [node.id, places.get(node.id) ?? node])), CARD_SPACING, innerCorner(was, parentId))
      if (moves.size > 0 && !moved) saveWhereDrawn(was, others.filter(node => !findGeometry(node.executable, nodes)), nodes)
      for (const [id, { x: dx, y: dy }] of moves) {
        const { executable, x, y, width, height } = scene.nodeById.get(id)!
        translateSaved(executable, dx, dy, nodes)
        const place = places.get(id) ?? { x, y, width, height }
        places.set(id, { x: place.x + dx, y: place.y + dy, width: place.width, height: place.height })
        moved = true
      }
    }
    if (moved) settled = redraw()
  }
  return settled
}

/**
 * Finishes a drop: the dropped nodes move to the nearest free spot of their container (or the package), and all others stay
 * where `before` drew them, also those the dropped nodes left behind. Only the nodes that a container meets when it grows
 * around a dropped one make room for it. `after` is the change with the dropped nodes saved where they were let go.
 */
export function settleDroppedNodes(
  before: GraphScopeState,
  after: GraphScopeState,
  droppedIds: ReadonlySet<string>,
  rootScopeKey = 'Package'
): GraphScopeState {
  const was = buildControlFlowScene(before.executables, before.precedenceConstraints, before.layout, rootScopeKey)
  const now = buildControlFlowScene(after.executables, after.precedenceConstraints, after.layout, rootScopeKey)
  const insideDropped = (id: string | null) => [...droppedIds].some(dropped => isAncestorInScene(now, dropped, id))
  const groups = new Map<string | null, PlacedControlFlowNode[]>()
  for (const node of now.nodes) {
    if (!droppedIds.has(node.id) || insideDropped(node.parentId)) continue
    groups.set(node.parentId, [...groups.get(node.parentId) ?? [], node])
  }

  const nodes: Record<string, SsisNodeGeometryDto> = { ...after.layout.nodes }
  // Where every node is to be drawn, its container not counted.
  const places = new Map<string, Rect>()
  let changed = false
  for (const [parentId, dropped] of groups) {
    const ids = new Set(dropped.map(node => node.id))
    const siblings = now.nodes.filter(node => node.parentId === parentId && !ids.has(node.id)).map(node => {
      const stood = was.nodeById.get(node.id)
      return stood?.parentId === parentId ? stood : node
    })
    // Drawn positions include how far the container itself was moved; saved ones do not.
    const shift = (parentId && was.shifts.get(parentId)) || { x: 0, y: 0 }
    const cards = dropped.map(node => {
      const saved = findGeometry(node.executable, after.layout.nodes)
      return { x: saved?.x ?? node.x, y: saved?.y ?? node.y, width: node.width, height: node.height }
    })
    const offset = nearestFreeOffset(cards, siblings, CARD_SPACING, innerCorner(was, parentId))
    dropped.forEach((node, index) => places.set(node.id, { ...cards[index]!, x: cards[index]!.x + offset.x, y: cards[index]!.y + offset.y }))
    const dx = offset.x - shift.x, dy = offset.y - shift.y
    if (dx === 0 && dy === 0) continue
    changed = true
    for (const node of dropped) translateSaved(node.executable, dx, dy, nodes)
  }

  const others = was.nodes.filter(node => now.nodeById.get(node.id)?.parentId === node.parentId && !insideDropped(node.id))
  for (const node of others) places.set(node.id, node)
  // An automatic layout sizes a container for all its nodes in rows, also for one that was dropped below them.
  const automatic = others.filter(node => !findGeometry(node.executable, nodes))
  if (automatic.some(node => node.parentId && groups.has(node.parentId))) {
    saveWhereDrawn(was, automatic, nodes)
    changed = true
  }
  const held = () => changed
    ? holdNodesInPlace(was, { ...after, layout: { ...after.layout, nodes: { ...nodes } } }, others, rootScopeKey)
    : holdNodesInPlace(was, after, others, rootScopeKey, now)

  // Only the containers around a dropped node can have grown.
  const around = others.filter(node => node.isContainer && !node.collapsed && [...groups.keys()].some(parentId => isAncestorInScene(now, node.id, parentId)))
  return makeRoomAround(was, around, others, places, nodes, held(), () => { changed = true; return held() }).state
}

export interface DragReparentTarget {
  readonly reparent: true
  readonly targetContainerId: string | null
  readonly targetContainer?: PlacedControlFlowNode
  readonly leavingContainer?: PlacedControlFlowNode
}

function isAncestorInScene(scene: ControlFlowScene, ancestorId: string, nodeId: string | null): boolean {
  let curId = nodeId
  let guard = 0
  while (curId && guard++ < 64) {
    if (curId === ancestorId) return true
    curId = scene.nodeById.get(curId)?.parentId ?? null
  }
  return false
}

function rectsDisjoint(a: Rect, b: Rect): boolean {
  return a.x + a.width < b.x || a.x > b.x + b.width || a.y + a.height < b.y || a.y > b.y + b.height
}

/**
 * Resolves Visual Studio SSDT drag-to-reparent target during a Control Flow node drag (P1-13):
 * - Dropping onto a different expanded container reparents into it (with cycle guard).
 * - Dragging a child completely outside its parent container reparents to the enclosing container or package root.
 * - Nudging inside the same container returns `undefined` (pure layout-only move, Clean Git preserved).
 */
export function resolveDropTargetContainer(
  scene: ControlFlowScene,
  draggedIds: ReadonlySet<string>,
  dx: number,
  dy: number,
  primaryNodeId?: string
): DragReparentTarget | undefined {
  if (draggedIds.size === 0 || (dx === 0 && dy === 0)) return undefined

  const placedDragged: PlacedControlFlowNode[] = []
  for (const id of draggedIds) {
    const placed = scene.nodeById.get(id)
    if (placed) placedDragged.push(placed)
  }
  if (placedDragged.length === 0) return undefined

  // Keep only top-most dragged ancestors (descendants move automatically with their container)
  const topDragged = placedDragged.filter(node => {
    let p = node.parentId
    let guard = 0
    while (p && guard++ < 64) {
      if (draggedIds.has(p)) return false
      p = scene.nodeById.get(p)?.parentId ?? null
    }
    return true
  })
  if (topDragged.length === 0) return undefined

  // Guard against cycles: cannot drop any container into itself or its own descendants
  const forbidden = new Set<string>()
  for (const node of topDragged) {
    forbidden.add(node.id)
    collectDescendantIds(node.executable, forbidden)
  }

  // Drop probe point: primary dragged node center (if in topDragged) else bounding-box center
  const primary = primaryNodeId ? topDragged.find(n => n.id === primaryNodeId) : undefined
  let dropX: number
  let dropY: number
  if (primary) {
    dropX = primary.x + dx + primary.width / 2
    dropY = primary.y + dy + primary.height / 2
  } else {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const n of topDragged) {
      minX = Math.min(minX, n.x + dx)
      minY = Math.min(minY, n.y + dy)
      maxX = Math.max(maxX, n.x + dx + n.width)
      maxY = Math.max(maxY, n.y + dy + n.height)
    }
    dropX = (minX + maxX) / 2
    dropY = (minY + maxY) / 2
  }

  const deepestHit = findContainerAtPoint(scene, dropX, dropY, forbidden)

  // Case 1: Dragging into a different expanded container (excluding ancestors of a child that still overlaps its current parent)
  if (deepestHit) {
    const wouldChangeParent = topDragged.some(n => n.parentId !== deepestHit.id)
    const isJustAncestorOfPartiallyOverlappingChild = topDragged.some(n => {
      if (!n.parentId || n.parentId === deepestHit.id) return false
      if (!isAncestorInScene(scene, deepestHit.id, n.parentId)) return false
      const curParent = scene.nodeById.get(n.parentId)
      if (!curParent) return false
      const movedRect: Rect = { x: n.x + dx, y: n.y + dy, width: n.width, height: n.height }
      return !rectsDisjoint(movedRect, curParent)
    })
    if (wouldChangeParent && !isJustAncestorOfPartiallyOverlappingChild) {
      return {
        reparent: true,
        targetContainerId: deepestHit.id,
        targetContainer: deepestHit
      }
    }
  }

  // Case 2: Dragging child node(s) completely outside their current parent container -> reparent to enclosing container or package root
  const childNodesWithParent = topDragged.filter(n => n.parentId !== null)
  if (childNodesWithParent.length > 0 && childNodesWithParent.length === topDragged.length) {
    const sharedParentId = childNodesWithParent[0]!.parentId!
    if (childNodesWithParent.every(n => n.parentId === sharedParentId)) {
      const parentNode = scene.nodeById.get(sharedParentId)
      if (parentNode) {
        const allOutsideParent = childNodesWithParent.every(n =>
          rectsDisjoint({ x: n.x + dx, y: n.y + dy, width: n.width, height: n.height }, parentNode)
        )
        if (allOutsideParent) {
          const exclude = new Set<string>(forbidden)
          exclude.add(parentNode.id)
          const enclosing = findContainerAtPoint(scene, dropX, dropY, exclude)
          return {
            reparent: true,
            targetContainerId: enclosing?.id ?? null,
            ...(enclosing ? { targetContainer: enclosing } : {}),
            leavingContainer: parentNode
          }
        }
      }
    }
  }

  return undefined
}

export interface ReparentResult {
  readonly state: GraphScopeState
  readonly reparentedIds: readonly string[]
  readonly refIdChanges: readonly { readonly oldRefId: string; readonly newRefId: string }[]
  /** Constraints between a moved item and one that stayed: a constraint cannot cross a container border. */
  readonly removedConstraints: number
}

/**
 * Logically reparents selected executable(s) into `targetContainerId` (or package root when `null`) as a single
 * undoable operation: preserves drop world coordinates, ensures unique sibling names, cascades `refId`s across
 * descendants/constraints/eventHandlers/layout keys, preserves intra-selection constraints, and prunes invalid
 * cross-scope precedence constraints (P1-13).
 */
export function reparentExecutables(
  state: GraphScopeState,
  selectedIds: ReadonlySet<string>,
  targetContainerId: string | null,
  dx: number,
  dy: number,
  rootScopeRefId = 'Package'
): ReparentResult {
  if (selectedIds.size === 0) return { state, reparentedIds: [], refIdChanges: [], removedConstraints: 0 }

  // Index parentId and executable by id across the tree
  const parentById = new Map<string, string | null>()
  const execById = new Map<string, SsisExecutableDto>()
  const indexTree = (list: readonly SsisExecutableDto[], parentId: string | null) => {
    for (const exec of list) {
      parentById.set(exec.id, parentId)
      execById.set(exec.id, exec)
      if (exec.executables.length > 0) indexTree(exec.executables, exec.id)
    }
  }
  indexTree(state.executables, null)

  // Keep only top-most selected ancestors
  const topSelected: SsisExecutableDto[] = []
  for (const id of selectedIds) {
    const exec = execById.get(id)
    if (!exec) continue
    let p = parentById.get(id) ?? null
    let ancestorSelected = false
    let guard = 0
    while (p && guard++ < 64) {
      if (selectedIds.has(p)) { ancestorSelected = true; break }
      p = parentById.get(p) ?? null
    }
    if (!ancestorSelected) topSelected.push(exec)
  }
  if (topSelected.length === 0) return { state, reparentedIds: [], refIdChanges: [], removedConstraints: 0 }

  // Cycle & target container validity guard
  const forbidden = new Set<string>()
  for (const exec of topSelected) {
    forbidden.add(exec.id)
    collectDescendantIds(exec, forbidden)
  }
  let targetContainer: SsisExecutableDto | undefined
  if (targetContainerId !== null) {
    if (forbidden.has(targetContainerId)) return { state, reparentedIds: [], refIdChanges: [], removedConstraints: 0 }
    targetContainer = execById.get(targetContainerId)
    if (!targetContainer || !(targetContainer.isContainer || isContainerKind(targetContainer.kind))) {
      return { state, reparentedIds: [], refIdChanges: [], removedConstraints: 0 }
    }
  }

  // Only reparent nodes whose parent actually changes
  const movingNodes = topSelected.filter(exec => (parentById.get(exec.id) ?? null) !== targetContainerId)
  if (movingNodes.length === 0) return { state, reparentedIds: [], refIdChanges: [], removedConstraints: 0 }

  const movingIdSet = new Set(movingNodes.map(n => n.id))
  const oldParentIds = new Set<string>()
  for (const n of movingNodes) {
    const p = parentById.get(n.id)
    if (p) oldParentIds.add(p)
  }

  // Step 1: Translate coordinates for all selected nodes (and their descendants) first so drop coordinates are exact
  const movedLayout = moveNodesLayoutOnly(
    state.executables,
    state.precedenceConstraints,
    state.layout,
    selectedIds,
    dx,
    dy,
    rootScopeRefId
  )

  // Step 2: Compute destination sibling names and cascaded RefIds for every moving node
  const destSiblings = (targetContainer ? targetContainer.executables : state.executables)
    .filter(e => !movingIdSet.has(e.id))
  const destNames = collectSiblingNames(destSiblings)
  const targetParentRefId = targetContainer ? (targetContainer.refId || targetContainer.id) : rootScopeRefId

  const refIdChanges: { readonly oldRefId: string; readonly newRefId: string }[] = []
  const movedOldToNewRef = new Map<string, string>()

  const cascadeExec = (exec: SsisExecutableDto, oldPrefix: string, newPrefix: string): SsisExecutableDto => {
    const rewrite = (ref: string): string => {
      if (!oldPrefix || !newPrefix) return ref
      if (ref === oldPrefix) return newPrefix
      if (ref.startsWith(`${oldPrefix}\\`)) return `${newPrefix}${ref.slice(oldPrefix.length)}`
      if (ref.startsWith(`${oldPrefix}.`)) return `${newPrefix}${ref.slice(oldPrefix.length)}`
      return ref
    }
    const rewriteConstraints = (list: readonly SsisPrecedenceConstraintDto[]): readonly SsisPrecedenceConstraintDto[] =>
      list.map(pc => ({
        ...pc,
        refId: rewrite(pc.refId),
        fromRefId: rewrite(pc.fromRefId),
        toRefId: rewrite(pc.toRefId)
      }))
    const walk = (node: SsisExecutableDto): SsisExecutableDto => ({
      ...node,
      refId: rewrite(node.refId),
      executables: node.executables.map(walk),
      precedenceConstraints: rewriteConstraints(node.precedenceConstraints),
      eventHandlers: node.eventHandlers.map(eh => ({
        ...eh,
        refId: rewrite(eh.refId),
        executables: eh.executables.map(walk),
        precedenceConstraints: rewriteConstraints(eh.precedenceConstraints)
      }))
    })
    return walk(exec)
  }

  const transformedMoving: SsisExecutableDto[] = movingNodes.map(node => {
    const nextName = uniqueName(node.objectName, destNames)
    destNames.add(nextName.toLowerCase())
    const oldRef = node.refId || node.id
    const newRef = `${targetParentRefId}\\${nextName}`
    if (oldRef !== newRef) {
      refIdChanges.push({ oldRefId: oldRef, newRefId: newRef })
    }
    movedOldToNewRef.set(oldRef, newRef)
    movedOldToNewRef.set(node.id, newRef)
    return cascadeExec({ ...node, objectName: nextName, refId: oldRef }, oldRef, newRef)
  })

  // Step 3: Extract moving nodes from their source scopes, collecting intra-selection constraints and pruning cross-scope ones
  const transferredConstraints: SsisPrecedenceConstraintDto[] = []
  let removedConstraints = 0
  const isMovedEndpoint = (ref: string): boolean => movedOldToNewRef.has(ref)

  const partitionConstraints = (
    list: readonly SsisPrecedenceConstraintDto[],
    scopeParentId: string | null
  ): readonly SsisPrecedenceConstraintDto[] => {
    if (scopeParentId === targetContainerId) return list
    const kept: SsisPrecedenceConstraintDto[] = []
    for (const pc of list) {
      const fromMoved = isMovedEndpoint(pc.fromRefId)
      const toMoved = isMovedEndpoint(pc.toRefId)
      if (fromMoved && toMoved) {
        transferredConstraints.push(pc)
      } else if (!fromMoved && !toMoved) {
        kept.push(pc)
      } else {
        // Cross-scope (only one endpoint moved): intentionally pruned!
        removedConstraints++
      }
    }
    return kept
  }

  const removeFromTree = (
    list: readonly SsisExecutableDto[]
  ): readonly SsisExecutableDto[] =>
    list
      .filter(exec => !movingIdSet.has(exec.id))
      .map(exec => {
        const nextChildren = exec.executables.length > 0 ? removeFromTree(exec.executables) : exec.executables
        const nextConstraints = partitionConstraints(exec.precedenceConstraints, exec.id)
        if (nextChildren !== exec.executables || nextConstraints !== exec.precedenceConstraints) {
          return { ...exec, executables: nextChildren, precedenceConstraints: nextConstraints }
        }
        return exec
      })

  const rootConstraintsAfterRemove = partitionConstraints(state.precedenceConstraints, null)
  const execsAfterRemove = removeFromTree(state.executables)

  // Step 4: Re-key transferred intra-selection constraints for the destination scope
  const existingDestConstraints = targetContainer ? targetContainer.precedenceConstraints : rootConstraintsAfterRemove
  const destConstraintNames = new Set(existingDestConstraints.map(c => c.objectName.toLowerCase()))
  const rekeyedTransferred: SsisPrecedenceConstraintDto[] = transferredConstraints.map(pc => {
    const nextName = uniqueName(pc.objectName || 'Constraint', destConstraintNames)
    destConstraintNames.add(nextName.toLowerCase())
    return {
      ...pc,
      objectName: nextName,
      refId: `${targetParentRefId}.PrecedenceConstraints[${nextName}]`,
      fromRefId: movedOldToNewRef.get(pc.fromRefId) ?? pc.fromRefId,
      toRefId: movedOldToNewRef.get(pc.toRefId) ?? pc.toRefId
    }
  })

  // Step 5: Insert transformed moving nodes & transferred constraints into destination scope
  let nextExecutables: readonly SsisExecutableDto[]
  let nextRootConstraints = rootConstraintsAfterRemove
  if (targetContainerId === null) {
    nextExecutables = [...execsAfterRemove, ...transformedMoving]
    nextRootConstraints = [...rootConstraintsAfterRemove, ...rekeyedTransferred]
  } else {
    const insertInto = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] =>
      list.map(exec => {
        if (exec.id === targetContainerId) {
          return {
            ...exec,
            executables: [...exec.executables, ...transformedMoving],
            precedenceConstraints: [...exec.precedenceConstraints, ...rekeyedTransferred]
          }
        }
        if (exec.executables.length > 0) {
          const nextChildren = insertInto(exec.executables)
          if (nextChildren !== exec.executables) return { ...exec, executables: nextChildren }
        }
        return exec
      })
    nextExecutables = insertInto(execsAfterRemove)
  }

  // Step 6: Re-key layout.nodes for all cascaded RefId changes and relax old parent container saved bounds so they shrink snugly
  const rewriteLayoutKey = (key: string): string => {
    for (const { oldRefId, newRefId } of refIdChanges) {
      if (key === oldRefId) return newRefId
      if (key.startsWith(`${oldRefId}\\`)) return `${newRefId}${key.slice(oldRefId.length)}`
      if (key.startsWith(`${oldRefId}.`)) return `${newRefId}${key.slice(oldRefId.length)}`
    }
    return key
  }

  const nextLayoutNodes: Record<string, SsisNodeGeometryDto> = {}
  for (const [k, geom] of Object.entries(movedLayout.nodes)) {
    nextLayoutNodes[rewriteLayoutKey(k)] = geom
  }
  const shrunkAncestors = new Set<string>()
  for (const oldParentId of oldParentIds) {
    let curId: string | null = oldParentId
    while (curId && !shrunkAncestors.has(curId)) {
      shrunkAncestors.add(curId)
      const ancestor = execById.get(curId)
      if (ancestor) {
        const key = rewriteLayoutKey(layoutKeyOf(ancestor))
        const existing = nextLayoutNodes[key]
        if (existing && !existing.collapsed) {
          nextLayoutNodes[key] = {
            ...existing,
            width: CONTAINER_MIN_WIDTH,
            height: CONTAINER_MIN_HEIGHT
          }
        }
      }
      curId = parentById.get(curId) ?? null
    }
  }

  return {
    state: {
      executables: nextExecutables,
      precedenceConstraints: nextRootConstraints,
      layout: { ...movedLayout, nodes: nextLayoutNodes }
    },
    reparentedIds: movingNodes.map(n => n.id),
    refIdChanges,
    removedConstraints
  }
}

/** Pure layout-only container collapse toggle: writes strictly to `.varia.json` without dirtying `.dtsx`! */
export function toggleContainerCollapsedLayoutOnly(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  layout: SsisCanvasLayoutDto,
  containerId: string,
  rootScopeKey = 'Package'
): SsisCanvasLayoutDto {
  const exec = findExecutableById(executables, containerId)
  if (!exec || !(exec.isContainer || isContainerKind(exec.kind))) return layout
  const scene = buildControlFlowScene(executables, constraints, layout, rootScopeKey)
  const placed = scene.nodeById.get(containerId)
  const existing = findGeometry(exec, layout.nodes)
  const nextCollapsed = !(existing?.collapsed ?? false)
  // Collapsing starts from the corner on screen, which can lie outside the saved box, so the toggle stays where it was
  // clicked. How far the separation of siblings moved it is not saved: that is worked out again for every drawing.
  const shift = scene.shifts.get(containerId) ?? { x: 0, y: 0 }
  const shown = placed && !placed.collapsed ? { x: placed.x - shift.x, y: placed.y - shift.y, width: placed.width, height: placed.height } : undefined
  const from = nextCollapsed && shown && (shown.x !== existing?.x || shown.y !== existing.y) ? shown : existing ?? shown
  const toggledNodes: Record<string, SsisNodeGeometryDto> = { ...layout.nodes }
  saveWrappedAround(scene, new Set([containerId]), toggledNodes)
  toggledNodes[layoutKeyOf(exec)] = {
    x: Math.round(from?.x ?? placed?.x ?? 64),
    y: Math.round(from?.y ?? placed?.y ?? 56),
    width: Math.round(from?.width ?? CONTAINER_MIN_WIDTH),
    height: Math.round(from?.height ?? CONTAINER_MIN_HEIGHT),
    collapsed: nextCollapsed
  }
  const toggled: SsisCanvasLayoutDto = { ...layout, nodes: toggledNodes }
  // The new size can change how far that is. Then everything outside the container keeps its place, so that the toggle stays
  // under the pointer and the next click gives the same picture again.
  const drawn = buildControlFlowScene(executables, constraints, toggled, rootScopeKey), now = drawn.nodeById.get(containerId)
  if (!placed || !now || (now.x === placed.x && now.y === placed.y)) return toggled
  const outside = scene.nodes.filter(node => node.id === containerId || !isAncestorInScene(scene, containerId, node.id))
  const inPlace = ({ scene: { nodeById } }: DrawnScope) => nodeById.get(containerId)?.x === placed.x && nodeById.get(containerId)?.y === placed.y
  const held = holdNodesInPlace(scene, { executables, precedenceConstraints: constraints, layout: toggled }, outside, rootScopeKey, drawn)
  if (inPlace(held)) return held.state.layout

  // A node saved above the container but drawn beside or below it can still push the container away. Once all are saved where
  // they are drawn, the container pushes such a node, which returns when the container collapses again.
  const nodes: Record<string, SsisNodeGeometryDto> = { ...toggled.nodes }
  saveWhereDrawn(scene, outside.filter(node => !findGeometry(node.executable, nodes)), nodes)
  for (const { id, parentId, executable } of outside) {
    const own = scene.shifts.get(id) ?? { x: 0, y: 0 }, container = (parentId && scene.shifts.get(parentId)) || { x: 0, y: 0 }
    if (own.x !== container.x || own.y !== container.y) translateSaved(executable, own.x - container.x, own.y - container.y, nodes)
  }
  const redraw = (): DrawnScope => {
    const state: GraphScopeState = { executables, precedenceConstraints: constraints, layout: { ...toggled, nodes: { ...nodes } } }
    return { state, scene: buildControlFlowScene(executables, constraints, state.layout, rootScopeKey) }
  }
  const saved = redraw()
  if (inPlace(saved)) return saved.state.layout

  // What is still in the way starts higher, such as an expanded container beside it, and moves for good.
  const around = outside.filter(node => isAncestorInScene(scene, node.id, containerId))
  return makeRoomAround(scene, around, outside, new Map(outside.map(node => [node.id, node])), nodes, saved, redraw).state.layout
}

/** Explicit collapse/expand layout-only setter (M-15). */
export function setContainerCollapsedLayoutOnly(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  layout: SsisCanvasLayoutDto,
  containerId: string,
  collapsed: boolean,
  rootScopeKey = 'Package'
): SsisCanvasLayoutDto {
  const exec = findExecutableById(executables, containerId)
  if (!exec || !(exec.isContainer || isContainerKind(exec.kind))) return layout
  const existing = findGeometry(exec, layout.nodes)
  if (!!existing?.collapsed === collapsed) return layout
  return toggleContainerCollapsedLayoutOnly(executables, constraints, layout, containerId, rootScopeKey)
}

/** Renames an executable and cascades its RefId prefix across descendants, constraints, and layout sidecar keys (C-09). */
export function renameExecutable(
  state: GraphScopeState,
  nodeId: string,
  newNameRaw: string
): GraphScopeState {
  const newName = newNameRaw.trim()
  if (!isValidSsisObjectName(newName)) return state

  let renamed = false
  let oldRefId = ''
  let newRefId = ''

  const renamePrefix = (ref: string): string => {
    if (!oldRefId || !newRefId || oldRefId === newRefId) return ref
    if (ref === oldRefId) return newRefId
    if (ref.startsWith(`${oldRefId}\\`)) return `${newRefId}${ref.slice(oldRefId.length)}`
    if (ref.startsWith(`${oldRefId}.`)) return `${newRefId}${ref.slice(oldRefId.length)}`
    return ref
  }

  const updateConstraints = (list: readonly SsisPrecedenceConstraintDto[]): readonly SsisPrecedenceConstraintDto[] =>
    list.map(pc => ({
      ...pc,
      refId: renamePrefix(pc.refId),
      fromRefId: renamePrefix(pc.fromRefId),
      toRefId: renamePrefix(pc.toRefId)
    }))

  const cascadeSubtree = (exec: SsisExecutableDto): SsisExecutableDto => ({
    ...exec,
    refId: renamePrefix(exec.refId),
    executables: exec.executables.map(cascadeSubtree),
    precedenceConstraints: updateConstraints(exec.precedenceConstraints),
    eventHandlers: exec.eventHandlers.map(eh => ({
      ...eh,
      refId: renamePrefix(eh.refId),
      executables: eh.executables.map(cascadeSubtree),
      precedenceConstraints: updateConstraints(eh.precedenceConstraints)
    }))
  })

  const visit = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] => list.map(exec => {
    if (exec.id === nodeId) {
      if (exec.objectName === newName) return exec
      // Refuse duplicate sibling name so DTS:refId stays unique within the container/package scope.
      const collides = list.some(sibling => sibling.id !== exec.id && sibling.objectName.toLowerCase() === newName.toLowerCase())
      if (collides) return exec
      renamed = true
      oldRefId = exec.refId
      if (oldRefId) {
        const slash = oldRefId.lastIndexOf('\\')
        newRefId = slash >= 0 ? `${oldRefId.slice(0, slash + 1)}${newName}` : newName
      } else {
        // Legacy SSIS 2008 packages without DTS:refId still rename objectName cleanly (C-09).
        newRefId = ''
      }
      // Cascade prefix ONLY onto descendants, constraints, and eventHandlers — never re-run renamePrefix on newRefId (C-09).
      return {
        ...exec,
        objectName: newName,
        refId: newRefId,
        executables: exec.executables.map(cascadeSubtree),
        precedenceConstraints: updateConstraints(exec.precedenceConstraints),
        eventHandlers: exec.eventHandlers.map(eh => ({
          ...eh,
          refId: renamePrefix(eh.refId),
          executables: eh.executables.map(cascadeSubtree),
          precedenceConstraints: updateConstraints(eh.precedenceConstraints)
        }))
      }
    }
    if (exec.executables.length > 0) {
      const nextChildren = visit(exec.executables)
      if (nextChildren !== exec.executables) {
        return {
          ...exec,
          executables: nextChildren,
          precedenceConstraints: updateConstraints(exec.precedenceConstraints)
        }
      }
    }
    return exec
  })

  const nextExecutables = visit(state.executables)
  if (!renamed) return state

  const nextConstraints = oldRefId && newRefId && oldRefId !== newRefId
    ? updateConstraints(state.precedenceConstraints)
    : state.precedenceConstraints
  let nextLayout = state.layout
  if (oldRefId && newRefId && oldRefId !== newRefId) {
    const nextLayoutNodes: Record<string, SsisNodeGeometryDto> = {}
    for (const [k, geom] of Object.entries(state.layout.nodes)) {
      nextLayoutNodes[renamePrefix(k)] = geom
    }
    nextLayout = { ...state.layout, nodes: nextLayoutNodes }
  }

  return {
    executables: nextExecutables,
    precedenceConstraints: nextConstraints,
    layout: nextLayout
  }
}

export function setExecutablesDisabled(
  state: GraphScopeState,
  nodeIds: ReadonlySet<string>,
  disabled: boolean
): GraphScopeState {
  if (nodeIds.size === 0) return state
  let changed = false
  const applyIn = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] => {
    let listChanged = false
    const next = list.map(exec => {
      const nextChildren = exec.executables.length > 0 ? applyIn(exec.executables) : exec.executables
      const nextDisabled = nodeIds.has(exec.id) ? disabled : exec.disabled
      if (nextDisabled !== exec.disabled || nextChildren !== exec.executables) {
        listChanged = true
        changed = true
        return { ...exec, disabled: nextDisabled, executables: nextChildren }
      }
      return exec
    })
    return listChanged ? next : list
  }
  const nextExecutables = applyIn(state.executables)
  return changed ? { ...state, executables: nextExecutables } : state
}

export function toggleExecutablesDisabled(
  state: GraphScopeState,
  nodeIds: ReadonlySet<string>
): GraphScopeState {
  if (nodeIds.size === 0) return state
  const toggleIn = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] => list.map(exec => {
    const nextChildren = exec.executables.length > 0 ? toggleIn(exec.executables) : exec.executables
    const toggled = nodeIds.has(exec.id) ? !exec.disabled : exec.disabled
    if (toggled !== exec.disabled || nextChildren !== exec.executables) {
      return { ...exec, disabled: toggled, executables: nextChildren }
    }
    return exec
  })
  return { ...state, executables: toggleIn(state.executables) }
}

export function deleteGraphSelection(
  state: GraphScopeState,
  selectedNodeIds: ReadonlySet<string>,
  selectedConstraintIds: ReadonlySet<string>,
  rootScopeKey = 'Package'
): GraphScopeState {
  if (selectedNodeIds.size === 0 && selectedConstraintIds.size === 0) return state

  // Collect all RefIds & IDs of removed nodes (including descendants of removed containers)
  const removedIds = new Set<string>()
  const removedRefs = new Set<string>()
  const markSubtree = (exec: SsisExecutableDto) => {
    removedIds.add(exec.id)
    if (exec.refId) removedRefs.add(exec.refId)
    for (const child of exec.executables) markSubtree(child)
  }
  const scanRemoved = (list: readonly SsisExecutableDto[]) => {
    for (const exec of list) {
      if (selectedNodeIds.has(exec.id)) markSubtree(exec)
      else scanRemoved(exec.executables)
    }
  }
  scanRemoved(state.executables)

  const filterConstraints = (list: readonly SsisPrecedenceConstraintDto[]): readonly SsisPrecedenceConstraintDto[] =>
    list.filter(pc =>
      !selectedConstraintIds.has(pc.id)
      && !removedIds.has(pc.fromRefId)
      && !removedIds.has(pc.toRefId)
      && !removedRefs.has(pc.fromRefId)
      && !removedRefs.has(pc.toRefId)
    )

  const filterExecs = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] =>
    list
      .filter(exec => !removedIds.has(exec.id))
      .map(exec => ({
        ...exec,
        executables: filterExecs(exec.executables),
        precedenceConstraints: filterConstraints(exec.precedenceConstraints)
      }))

  const nextLayoutNodes: Record<string, SsisNodeGeometryDto> = {}
  for (const [key, geom] of Object.entries(state.layout.nodes)) {
    if (!removedIds.has(key) && !removedRefs.has(key)) nextLayoutNodes[key] = geom
  }

  return keepNodesWhereDrawn(state, {
    executables: filterExecs(state.executables),
    precedenceConstraints: filterConstraints(state.precedenceConstraints),
    layout: { ...state.layout, nodes: nextLayoutNodes }
  }, rootScopeKey)
}

// Older packages can identify a destination by its DTSID instead of the path the canvas writes.
function matchesConstraintTarget(siblings: readonly SsisExecutableDto[], ref: string): (pc: SsisPrecedenceConstraintDto) => boolean {
  const key = (value: string) => value.trim().toLowerCase()
  const target = key(ref)
  const keys = (task: SsisExecutableDto) => [task.refId, task.id, task.dtsId, task.dtsId.replace(/^\{|\}$/g, ''), task.objectName].filter(Boolean).map(key)
  const task = siblings.find(node => keys(node).includes(target))
  const aliases = new Set(task ? keys(task) : [target])
  return pc => aliases.has(key(pc.toRefId))
}

/**
 * Adds a Precedence Constraint between two sibling executables in the same scope (root or same container).
 * Refuses self-loops, cross-container edges, or duplicate `(from, to)` edges.
 */
export function addPrecedenceConstraint(
  state: GraphScopeState,
  fromNodeId: string,
  toNodeId: string,
  value: SsisConstraintValue = 'Success',
  rootScopeRefId = 'Package'
): { readonly state: GraphScopeState; readonly created?: SsisPrecedenceConstraintDto } {
  if (fromNodeId === toNodeId) return { state }

  let created: SsisPrecedenceConstraintDto | undefined

  const tryAddInScope = (
    siblings: readonly SsisExecutableDto[],
    constraints: readonly SsisPrecedenceConstraintDto[],
    scopeRefId: string
  ): readonly SsisPrecedenceConstraintDto[] | null => {
    const fromExec = siblings.find(e => e.id === fromNodeId)
    const toExec = siblings.find(e => e.id === toNodeId)
    if (!fromExec || !toExec) return null
    const fromRef = fromExec.refId || fromExec.id
    const toRef = toExec.refId || toExec.id
    if (constraints.some(pc => pc.fromRefId === fromRef && pc.toRefId === toRef)) return constraints
    const dtsId = newGuidBrace()
    const existingNames = new Set(constraints.map(c => c.objectName.toLowerCase()))
    const objectName = uniqueName('Constraint', existingNames)
    created = {
      id: dtsId,
      refId: `${scopeRefId}.PrecedenceConstraints[${objectName}]`,
      dtsId,
      objectName,
      fromRefId: fromRef,
      toRefId: toRef,
      value,
      evalOp: 'Constraint',
      logicalAnd: constraints.find(matchesConstraintTarget(siblings, toRef))?.logicalAnd ?? true,
      disabled: false
    }
    return [...constraints, created]
  }

  const rootAttempt = tryAddInScope(state.executables, state.precedenceConstraints, rootScopeRefId)
  if (rootAttempt) {
    return {
      created,
      state: created ? keepNodesWhereDrawn(state, { ...state, precedenceConstraints: rootAttempt }, rootScopeRefId) : state
    }
  }

  const updateContainers = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] => list.map(exec => {
    const attempt = tryAddInScope(exec.executables, exec.precedenceConstraints, exec.refId || exec.id)
    if (attempt) return { ...exec, precedenceConstraints: attempt }
    if (exec.executables.length > 0) {
      const nextChildren = updateContainers(exec.executables)
      if (nextChildren !== exec.executables) return { ...exec, executables: nextChildren }
    }
    return exec
  })

  const nextExecutables = updateContainers(state.executables)
  return {
    created,
    state: created ? keepNodesWhereDrawn(state, { ...state, executables: nextExecutables }, rootScopeRefId) : state
  }
}

export interface ConstraintPatch {
  readonly value?: SsisConstraintValue
  readonly evalOp?: SsisConstraintEvalOp
  readonly expression?: string
  readonly logicalAnd?: boolean
  readonly disabled?: boolean
}

export function updatePrecedenceConstraint(
  state: GraphScopeState,
  constraintId: string,
  patch: ConstraintPatch
): GraphScopeState {
  return editConstraintInScope(state, constraintId, pc => ({
    ...pc,
    ...(patch.value !== undefined ? { value: patch.value } : {}),
    ...(patch.evalOp !== undefined ? { evalOp: patch.evalOp } : {}),
    ...(patch.expression !== undefined ? { expression: patch.expression } : {}),
    ...(patch.logicalAnd !== undefined ? { logicalAnd: patch.logicalAnd } : {}),
    ...(patch.disabled !== undefined ? { disabled: patch.disabled } : {})
  }))
}

/** Replaces an edited executable in the graph scope (re-keying RefId & constraints via renameExecutable when objectName changed). */
export function replaceExecutableInScope(
  state: GraphScopeState,
  updated: SsisExecutableDto
): GraphScopeState {
  const existing = findExecutableById(state.executables, updated.id)
  if (!existing) return state

  const renamedState = existing.objectName !== updated.objectName
    ? renameExecutable(state, updated.id, updated.objectName)
    : state

  const targetRef = findExecutableById(renamedState.executables, updated.id)
  const merged: SsisExecutableDto = {
    ...updated,
    refId: targetRef?.refId ?? updated.refId,
    objectName: targetRef?.objectName ?? updated.objectName,
    executables: targetRef?.executables ?? updated.executables,
    precedenceConstraints: targetRef?.precedenceConstraints ?? updated.precedenceConstraints,
    eventHandlers: targetRef?.eventHandlers ?? updated.eventHandlers
  }

  const visit = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] =>
    list.map(exec => {
      if (exec.id === updated.id) return merged
      if (exec.executables.length > 0) {
        const nextChildren = visit(exec.executables)
        if (nextChildren !== exec.executables) return { ...exec, executables: nextChildren }
      }
      return exec
    })

  return {
    ...renamedState,
    executables: visit(renamedState.executables)
  }
}

/** Replaces an edited precedence constraint in the graph scope. */
export function replaceConstraintInScope(
  state: GraphScopeState,
  updated: SsisPrecedenceConstraintDto
): GraphScopeState {
  return editConstraintInScope(state, updated.id, () => updated)
}

// The dialog, Properties and context menu push one history entry for this whole mutation.
// Only LogicalAnd belongs to the destination. Each line keeps its own outcome and expression.
function editConstraintInScope(
  state: GraphScopeState,
  id: string,
  edit: (pc: SsisPrecedenceConstraintDto) => SsisPrecedenceConstraintDto
): GraphScopeState {
  const apply = (scope: Pick<GraphScopeState, 'executables' | 'precedenceConstraints'>): readonly SsisPrecedenceConstraintDto[] => {
    const current = scope.precedenceConstraints.find(pc => pc.id === id)
    if (!current) return scope.precedenceConstraints
    const updated = edit(current)
    const sameTarget = matchesConstraintTarget(scope.executables, updated.toRefId)
    return scope.precedenceConstraints.map(pc => {
      if (pc === current) return updated
      return sameTarget(pc) && pc.logicalAnd !== updated.logicalAnd ? { ...pc, logicalAnd: updated.logicalAnd } : pc
    })
  }

  const visitExecs = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] => list.map(exec => ({
    ...exec,
    precedenceConstraints: apply(exec),
    executables: visitExecs(exec.executables)
  }))

  return { ...state, executables: visitExecs(state.executables), precedenceConstraints: apply(state) }
}

/**
 * Re-keys matching entries in `eventHandlers` and `dataFlows` sidecar layouts after an executable is renamed
 * so event handler & data flow canvas geometry stays attached to the renamed `RefId`.
 */
export function rekeySidecarLayoutsOnRename(
  layout: SsisLayoutSidecarDto,
  oldRefId: string,
  newRefId: string
): SsisLayoutSidecarDto {
  if (!oldRefId || !newRefId || oldRefId === newRefId) return layout
  const renamePrefix = (ref: string): string => {
    if (ref === oldRefId) return newRefId
    if (ref.startsWith(`${oldRefId}\\`)) return `${newRefId}${ref.slice(oldRefId.length)}`
    if (ref.startsWith(`${oldRefId}.`)) return `${newRefId}${ref.slice(oldRefId.length)}`
    return ref
  }
  const rekeyCanvas = (canvas: SsisCanvasLayoutDto): SsisCanvasLayoutDto => {
    let changed = false
    const nextNodes: Record<string, SsisNodeGeometryDto> = {}
    for (const [k, geom] of Object.entries(canvas.nodes)) {
      const nk = renamePrefix(k)
      if (nk !== k) changed = true
      nextNodes[nk] = geom
    }
    return changed ? { ...canvas, nodes: nextNodes } : canvas
  }
  const rekeyMap = (map: Readonly<Record<string, SsisCanvasLayoutDto>>): Readonly<Record<string, SsisCanvasLayoutDto>> => {
    let changed = false
    const next: Record<string, SsisCanvasLayoutDto> = {}
    for (const [k, v] of Object.entries(map)) {
      const nk = renamePrefix(k)
      const nv = rekeyCanvas(v)
      if (nk !== k || nv !== v) changed = true
      next[nk] = nv
    }
    return changed ? next : map
  }
  const nextEh = rekeyMap(layout.eventHandlers)
  const nextDf = rekeyMap(layout.dataFlows)

  // Also rekey sidecar.scripts entries when present at runtime, preserving VSTAProjectName fallback keys & fields.
  type SidecarWithScripts = SsisLayoutSidecarDto & {
    readonly scripts?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  }
  const rawScripts = (layout as SidecarWithScripts).scripts
  let nextScripts: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined = rawScripts
  if (rawScripts && typeof rawScripts === 'object') {
    let scriptsChanged = false
    const updatedScripts: Record<string, Readonly<Record<string, unknown>>> = {}
    for (const [k, entry] of Object.entries(rawScripts)) {
      const nk = renamePrefix(k)
      let nextEntry = entry
      if (entry && typeof entry === 'object' && typeof entry.targetId === 'string') {
        const nextTargetId = renamePrefix(entry.targetId)
        if (nextTargetId !== entry.targetId) {
          nextEntry = { ...entry, targetId: nextTargetId }
          scriptsChanged = true
        }
      }
      if (nk !== k) scriptsChanged = true
      updatedScripts[nk] = nextEntry
    }
    if (scriptsChanged) nextScripts = updatedScripts
  }

  if (nextEh === layout.eventHandlers && nextDf === layout.dataFlows && nextScripts === rawScripts) return layout
  const nextLayout: SidecarWithScripts = {
    ...layout,
    eventHandlers: nextEh,
    dataFlows: nextDf,
    ...(rawScripts !== undefined ? { scripts: nextScripts } : {})
  }
  return nextLayout
}

/**
 * H-10 / H-11: Simultaneously re-keys `dataFlows` sidecar entries and their inner component node keys
 * across one or more `{ oldRefId, newRefId }` transitions (e.g., Control Flow Undo/Redo of a task/container rename or reparent)
 * using longest-prefix-first single-pass matching so chained or swapped renames never collide.
 */
export function rekeyDataFlowLayoutsForChanges(
  dataFlows: Readonly<Record<string, SsisCanvasLayoutDto>>,
  changes: readonly { readonly oldRefId: string; readonly newRefId: string }[]
): { readonly dataFlows: Readonly<Record<string, SsisCanvasLayoutDto>>; readonly changed: boolean } {
  const valid = changes
    .filter(c => c.oldRefId && c.newRefId && c.oldRefId !== c.newRefId)
    .sort((a, b) => b.oldRefId.length - a.oldRefId.length)
  if (valid.length === 0) return { dataFlows, changed: false }

  const remap = (ref: string): string => {
    if (!ref) return ref
    const lower = ref.toLowerCase()
    for (const ch of valid) {
      const oldLower = ch.oldRefId.toLowerCase()
      if (lower === oldLower) return ch.newRefId
      if (lower.startsWith(oldLower)) {
        const nextCh = ref[ch.oldRefId.length]
        if (nextCh === '\\' || nextCh === '.') {
          return ch.newRefId + ref.slice(ch.oldRefId.length)
        }
      }
    }
    return ref
  }

  let changed = false
  const next: Record<string, SsisCanvasLayoutDto> = {}
  for (const [taskKey, canvas] of Object.entries(dataFlows)) {
    const nextTaskKey = remap(taskKey)
    let nodesChanged = false
    const nextNodes: Record<string, SsisNodeGeometryDto> = {}
    for (const [nodeKey, geom] of Object.entries(canvas.nodes)) {
      const nextNodeKey = remap(nodeKey)
      if (nextNodeKey !== nodeKey) nodesChanged = true
      nextNodes[nextNodeKey] = geom
    }
    if (nextTaskKey !== taskKey || nodesChanged) changed = true
    next[nextTaskKey] = nodesChanged ? { ...canvas, nodes: nextNodes } : canvas
  }
  return changed ? { dataFlows: next, changed: true } : { dataFlows, changed: false }
}

/** Pure layout-only auto-layout: recomputes tidy layered positions for all visible nodes without touching `.dtsx`. */
export function autoLayoutCanvasOnly(
  executables: readonly SsisExecutableDto[],
  constraints: readonly SsisPrecedenceConstraintDto[],
  layout: SsisCanvasLayoutDto,
  rootScopeKey = 'Package'
): SsisCanvasLayoutDto {
  // Collect collapsed container IDs so auto-layout measures them at collapsed bounds instead of expanded bounds.
  const collapsedIds = new Set<string>()
  const collectCollapsed = (list: readonly SsisExecutableDto[]) => {
    for (const exec of list) {
      const isContainer = exec.isContainer || isContainerKind(exec.kind)
      if (isContainer && findGeometry(exec, layout.nodes)?.collapsed) {
        collapsedIds.add(exec.id)
      }
      if (exec.executables.length > 0) collectCollapsed(exec.executables)
    }
  }
  collectCollapsed(executables)

  const emptyLayout: SsisCanvasLayoutDto = {
    nodes: {},
    annotations: layout.annotations,
    ...(layout.viewport ? { viewport: layout.viewport } : {})
  }
  const freshScene = buildControlFlowScene(executables, constraints, emptyLayout, rootScopeKey, collapsedIds)
  const nextNodes: Record<string, SsisNodeGeometryDto> = {}
  for (const node of freshScene.nodes) {
    const key = layoutKeyOf(node.executable)
    nextNodes[key] = {
      x: Math.round(node.x),
      y: Math.round(node.y),
      width: Math.round(node.width),
      height: Math.round(node.height),
      ...(collapsedIds.has(node.id) ? { collapsed: true } : {})
    }
  }
  return { ...layout, nodes: nextNodes }
}

// ============================================================================
// Event Handler Helpers
// ============================================================================

export interface EventHandlerTargetOption {
  readonly targetId: string
  readonly targetRefId: string
  readonly label: string
  readonly depth: number
  readonly isPackage: boolean
  readonly eventHandlers: readonly SsisEventHandlerDto[]
}

export function listEventHandlerTargets(
  packageName: string,
  packageRefId: string,
  packageEventHandlers: readonly SsisEventHandlerDto[],
  executables: readonly SsisExecutableDto[]
): EventHandlerTargetOption[] {
  const out: EventHandlerTargetOption[] = [{
    targetId: '__package__',
    targetRefId: packageRefId || 'Package',
    label: packageName,
    depth: 0,
    isPackage: true,
    eventHandlers: packageEventHandlers
  }]
  const walk = (list: readonly SsisExecutableDto[], depth: number) => {
    for (const exec of list) {
      out.push({
        targetId: exec.id,
        targetRefId: exec.refId || exec.id,
        label: exec.objectName,
        depth,
        isPackage: false,
        eventHandlers: exec.eventHandlers
      })
      if (exec.executables.length > 0) walk(exec.executables, depth + 1)
    }
  }
  walk(executables, 1)
  return out
}

export function createEventHandler(
  parentRefId: string,
  eventName: string
): SsisEventHandlerDto {
  const dtsId = newGuidBrace()
  return {
    id: dtsId,
    refId: `${parentRefId}.EventHandlers[${eventName}]`,
    dtsId,
    eventName,
    disabled: false,
    executables: [],
    precedenceConstraints: []
  }
}

// ============================================================================
// Full Undo / Redo History Stack (Clean Git: tracks logical vs layout revisions)
// ============================================================================

export interface PackageDesignerModel {
  readonly executables: readonly SsisExecutableDto[]
  readonly precedenceConstraints: readonly SsisPrecedenceConstraintDto[]
  readonly eventHandlers: readonly SsisEventHandlerDto[]
  readonly layout: SsisLayoutSidecarDto
  /** Root `.dtsx` properties tracked inside history so edits are undoable (Ctrl+Z/Ctrl+Y) and saved with Ctrl+S. */
  readonly packageProperties?: SsisPackagePropertiesDto
}

/** Finds an event handler anywhere in the package (root or nested inside any executable). */
export function findEventHandlerInModel(
  model: PackageDesignerModel,
  eventHandlerId: string,
  packageName: string
): { readonly handler: SsisEventHandlerDto; readonly parentLabel: string } | undefined {
  const rootMatch = model.eventHandlers.find(eh => eh.id === eventHandlerId)
  if (rootMatch) return { handler: rootMatch, parentLabel: packageName }
  const walk = (list: readonly SsisExecutableDto[]): { readonly handler: SsisEventHandlerDto; readonly parentLabel: string } | undefined => {
    for (const exec of list) {
      const hit = exec.eventHandlers.find(eh => eh.id === eventHandlerId)
      if (hit) return { handler: hit, parentLabel: exec.objectName }
      const nested = walk(exec.executables)
      if (nested) return nested
    }
    return undefined
  }
  return walk(model.executables)
}

/** Replaces an event handler's metadata/properties anywhere in the package while preserving its inner graph. */
export function replaceEventHandlerInModel(
  model: PackageDesignerModel,
  updated: SsisEventHandlerDto
): PackageDesignerModel {
  let changed = false
  const replaceList = (list: readonly SsisEventHandlerDto[]): readonly SsisEventHandlerDto[] =>
    list.map(eh => {
      if (eh.id !== updated.id) return eh
      changed = true
      return {
        ...updated,
        executables: eh.executables,
        precedenceConstraints: eh.precedenceConstraints
      }
    })
  const nextRoot = replaceList(model.eventHandlers)
  const walk = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] =>
    list.map(exec => {
      const nextEhs = exec.eventHandlers.length > 0 ? replaceList(exec.eventHandlers) : exec.eventHandlers
      const nextKids = exec.executables.length > 0 ? walk(exec.executables) : exec.executables
      if (nextEhs !== exec.eventHandlers || nextKids !== exec.executables) {
        return { ...exec, eventHandlers: nextEhs, executables: nextKids }
      }
      return exec
    })
  const nextExecs = changed ? model.executables : walk(model.executables)
  if (!changed) return model
  return { ...model, executables: nextExecs, eventHandlers: nextRoot }
}

/** Batch-replaces multiple executables in a scope (single undo step for multi-select property edits). */
export function replaceExecutablesInScope(
  state: GraphScopeState,
  updatesById: ReadonlyMap<string, SsisExecutableDto>
): GraphScopeState {
  if (updatesById.size === 0) return state
  let nextState = state
  for (const updated of updatesById.values()) {
    nextState = replaceExecutableInScope(nextState, updated)
  }
  return nextState
}

interface HistoryEntry {
  readonly model: PackageDesignerModel
  readonly logicalRevision: number
  readonly layoutRevision: number
}

function forEachExecutable(model: PackageDesignerModel, visit: (exec: SsisExecutableDto) => void): void {
  const walk = (list: readonly SsisExecutableDto[]) => {
    for (const exec of list) {
      visit(exec)
      walk(exec.executables)
      for (const handler of exec.eventHandlers) walk(handler.executables)
    }
  }
  walk(model.executables)
  for (const handler of model.eventHandlers) walk(handler.executables)
}

/** The task as a package read from the file has it. Saving gives one without a DTSID its first, so its id there can differ. */
export function findSavedExecutable(saved: PackageDesignerModel, task: Pick<SsisExecutableDto, 'dtsId' | 'refId'>): SsisExecutableDto | undefined {
  let byDtsId: SsisExecutableDto | undefined, byRefId: SsisExecutableDto | undefined
  forEachExecutable(saved, exec => {
    if (task.dtsId && exec.dtsId?.toLowerCase() === task.dtsId.toLowerCase()) byDtsId ??= exec
    if (task.refId && exec.refId === task.refId) byRefId ??= exec
  })
  return byDtsId ?? byRefId
}

/** The constraint as a package read from the file has it. One without a RefId in the file is known by the tasks it joins. */
export function findSavedConstraint(saved: PackageDesignerModel, line: Pick<SsisPrecedenceConstraintDto, 'dtsId' | 'refId' | 'fromRefId' | 'toRefId'>): SsisPrecedenceConstraintDto | undefined {
  const scopes: Pick<PackageDesignerModel, 'precedenceConstraints'>[] = [saved, ...saved.eventHandlers]
  forEachExecutable(saved, exec => { scopes.push(exec, ...exec.eventHandlers) })
  const all = scopes.flatMap(scope => scope.precedenceConstraints)
  return (line.dtsId ? all.find(pc => pc.dtsId?.toLowerCase() === line.dtsId.toLowerCase()) : undefined)
    ?? (line.refId ? all.find(pc => pc.refId === line.refId) : all.find(pc => pc.fromRefId === line.fromRefId && pc.toRefId === line.toRefId))
}

function mapExecutables(model: PackageDesignerModel, change: (exec: SsisExecutableDto) => SsisExecutableDto): PackageDesignerModel {
  const each = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] => list.map(exec => change({
    ...exec,
    executables: each(exec.executables),
    eventHandlers: exec.eventHandlers.map(handler => ({ ...handler, executables: each(handler.executables) }))
  }))
  return { ...model, executables: each(model.executables), eventHandlers: model.eventHandlers.map(handler => ({ ...handler, executables: each(handler.executables) })) }
}

type SavedItem = Pick<SsisExecutableDto, 'id' | 'refId' | 'dtsId'>

/** Changes every task, constraint and event handler of the model. */
function mapItems(model: PackageDesignerModel, change: <T extends SavedItem>(item: T) => T): PackageDesignerModel {
  type Scope = Pick<PackageDesignerModel, 'executables' | 'precedenceConstraints' | 'eventHandlers'>
  const inner = ({ executables, precedenceConstraints }: Omit<Scope, 'eventHandlers'>) => ({
    executables: executables.map(exec => change({ ...exec, ...scope(exec) })), precedenceConstraints: precedenceConstraints.map(change)
  })
  const scope = (item: Scope): Scope => ({ ...inner(item), eventHandlers: item.eventHandlers.map(handler => change({ ...handler, ...inner(handler) })) })
  return { ...model, ...scope(model) }
}

function savedItems(model: PackageDesignerModel): readonly SavedItem[] {
  const items: SavedItem[] = []
  mapItems(model, item => { items.push({ id: item.id, refId: item.refId, dtsId: item.dtsId ?? '' }); return item })
  return items
}

/** The model with empty settings, rather than none known, for those of the given tasks that had none yet. */
function withoutSettings(model: PackageDesignerModel, ids: ReadonlySet<string>): PackageDesignerModel {
  return mapExecutables(model, exec => ids.has(exec.id) && exec.objectDataXml === undefined ? { ...exec, objectDataXml: '' } : exec)
}

export class ControlFlowHistory {
  private readonly stack: HistoryEntry[]
  private index = 0
  private nextLogicalRev = 1
  private nextLayoutRev = 1
  private savedLogicalRev = 0
  private savedLayoutRev = 0
  private savedModel: PackageDesignerModel

  constructor(initial: PackageDesignerModel, private readonly maxEntries = 100) {
    this.savedModel = initial
    this.stack = [{ model: initial, logicalRevision: 0, layoutRevision: 0 }]
  }

  get current(): PackageDesignerModel {
    return this.stack[this.index]!.model
  }

  get logicalRevision(): number {
    return this.stack[this.index]!.logicalRevision
  }

  get layoutRevision(): number {
    return this.stack[this.index]!.layoutRevision
  }

  get canUndo(): boolean {
    return this.index > 0
  }

  get canRedo(): boolean {
    return this.index < this.stack.length - 1
  }

  /** True strictly when logical `.dtsx` XML differs from the last saved `.dtsx` state. */
  get isLogicalDirty(): boolean {
    return this.stack[this.index]!.logicalRevision !== this.savedLogicalRev
  }

  /** True when `.varia.json` geometry/pan/zoom/collapse differs from last saved sidecar. */
  get isLayoutDirty(): boolean {
    return this.stack[this.index]!.layoutRevision !== this.savedLayoutRev
  }

  pushLogical(next: PackageDesignerModel): void {
    // Saving leaves the settings of a task alone that is sent without any, so undoing its first ones has to say that it had none.
    const unset = new Set<string>(), gained = new Set<string>()
    forEachExecutable(this.current, exec => { if (exec.objectDataXml === undefined) unset.add(exec.id) })
    if (unset.size > 0) forEachExecutable(next, exec => { if (exec.objectDataXml && unset.has(exec.id)) gained.add(exec.id) })
    if (gained.size > 0) for (const [index, entry] of this.stack.entries()) this.stack[index] = { ...entry, model: withoutSettings(entry.model, gained) }
    const rev = this.nextLogicalRev++
    const layoutRev = this.nextLayoutRev++
    this.append({ model: next, logicalRevision: rev, layoutRevision: layoutRev })
  }

  pushLayout(next: PackageDesignerModel): void {
    const curLogical = this.stack[this.index]!.logicalRevision
    const layoutRev = this.nextLayoutRev++
    this.append({ model: next, logicalRevision: curLogical, layoutRevision: layoutRev })
  }

  /** Updates viewport pan/zoom in place without polluting Undo history or marking `.dtsx` dirty. */
  replaceLayoutInPlace(nextLayout: SsisLayoutSidecarDto): void {
    const entry = this.stack[this.index]!
    this.stack[this.index] = {
      ...entry,
      model: { ...entry.model, layout: nextLayout }
    }
  }

  /** Changes the task in every snapshot, for what the package has now and Undo does not take back. */
  updateExecutableInPlace(id: string, update: (exec: SsisExecutableDto) => SsisExecutableDto): void {
    const change = (model: PackageDesignerModel) => mapExecutables(model, exec => exec.id === id ? update(exec) : exec)
    for (const [index, entry] of this.stack.entries()) this.stack[index] = { ...entry, model: change(entry.model) }
    this.savedModel = change(this.savedModel)
  }

  /** Updates a Data Flow Task's component count across all snapshots without marking the package dirty or adding an Undo step. */
  updateDataFlowComponentCountInPlace(taskId: string, taskRefId: string | undefined, count: number): void {
    const matches = (exec: SsisExecutableDto) =>
      exec.id === taskId || (!!taskRefId && exec.refId.toLowerCase() === taskRefId.toLowerCase())
    const change = (model: PackageDesignerModel) => mapExecutables(model, exec => (
      matches(exec) && exec.dataFlowComponentCount !== count
        ? { ...exec, dataFlowComponentCount: count }
        : exec
    ))
    for (const [index, entry] of this.stack.entries()) this.stack[index] = { ...entry, model: change(entry.model) }
    this.savedModel = change(this.savedModel)
  }

  /**
   * Takes over the DTSIDs that saving gave the tasks, constraints and event handlers without one. The next save finds each of them in
   * the file by that: by the RefId it would find another one, if that had the name before.
   */
  takeSavedIds(file: PackageDesignerModel): void {
    const saved = savedItems(this.savedModel)
    const known = new Set(saved.map(item => item.dtsId.toLowerCase()))
    const inFile = new Map<string, SavedItem | null>()
    for (const item of savedItems(file)) if (item.refId) inFile.set(item.refId, inFile.has(item.refId) ? null : item)
    const given = new Map<string, string>()
    for (const { id, refId, dtsId } of saved) {
      const found = dtsId ? undefined : inFile.get(refId)?.dtsId
      if (found && !known.has(found.toLowerCase())) given.set(id, found)
    }
    if (given.size === 0) return
    const take = <T extends SavedItem>(item: T): T => item.dtsId || !given.has(item.id) ? item : { ...item, dtsId: given.get(item.id)! }
    for (const [index, entry] of this.stack.entries()) this.stack[index] = { ...entry, model: mapItems(entry.model, take) }
    this.savedModel = mapItems(this.savedModel, take)
  }

  /** What the file was read as or last saved with: the names there can differ from those on the canvas, the ids here cannot. */
  get saved(): PackageDesignerModel {
    return this.savedModel
  }

  undo(): PackageDesignerModel | undefined {
    if (!this.canUndo) return undefined
    this.index -= 1
    return this.current
  }

  redo(): PackageDesignerModel | undefined {
    if (!this.canRedo) return undefined
    this.index += 1
    return this.current
  }

  markLogicalSaved(revision?: number, model = this.current): void {
    this.savedLogicalRev = revision ?? this.stack[this.index]!.logicalRevision
    this.savedModel = model
  }

  markLayoutSaved(revision?: number): void {
    this.savedLayoutRev = revision ?? this.stack[this.index]!.layoutRevision
  }

  private append(entry: HistoryEntry): void {
    if (this.index < this.stack.length - 1) {
      this.stack.splice(this.index + 1)
    }
    this.stack.push(entry)
    if (this.stack.length > this.maxEntries) {
      this.stack.shift()
    }
    this.index = this.stack.length - 1
  }
}

/**
 * Pure helper merging instantiated Blueprint executables, constraints, and translated layout nodes
 * into either the root scope or a target container as a single atomic state transition (PR 6B).
 */
export function mergeBlueprintIntoControlFlowScope(
  scope: GraphScopeState,
  addedExecutables: readonly SsisExecutableDto[],
  addedConstraints: readonly SsisPrecedenceConstraintDto[],
  addedLayoutNodes: Readonly<Record<string, SsisNodeGeometryDto>>,
  targetContainerId: string | null,
  rootScopeKey = 'Package'
): GraphScopeState {
  if (addedExecutables.length === 0) return scope
  const settle = (next: GraphScopeState) => settleDroppedNodes(scope, next, new Set(addedExecutables.map(exec => exec.id)), rootScopeKey)

  const nextNodes: Record<string, SsisNodeGeometryDto> = { ...scope.layout.nodes }
  for (const [k, geom] of Object.entries(addedLayoutNodes)) {
    nextNodes[k] = geom
  }

  if (!targetContainerId) {
    return settle({
      executables: [...scope.executables, ...addedExecutables],
      precedenceConstraints: [...scope.precedenceConstraints, ...addedConstraints],
      layout: { ...scope.layout, nodes: nextNodes }
    })
  }

  let inserted = false
  const visit = (list: readonly SsisExecutableDto[]): readonly SsisExecutableDto[] =>
    list.map(exec => {
      if (exec.id === targetContainerId) {
        inserted = true
        return {
          ...exec,
          executables: [...exec.executables, ...addedExecutables],
          precedenceConstraints: [...exec.precedenceConstraints, ...addedConstraints]
        }
      }
      if (exec.executables.length > 0) {
        const nextChildren = visit(exec.executables)
        if (nextChildren !== exec.executables) return { ...exec, executables: nextChildren }
      }
      return exec
    })

  const updatedExecs = visit(scope.executables)
  if (!inserted) {
    return settle({
      executables: [...scope.executables, ...addedExecutables],
      precedenceConstraints: [...scope.precedenceConstraints, ...addedConstraints],
      layout: { ...scope.layout, nodes: nextNodes }
    })
  }
  return settle({
    executables: updatedExecs,
    precedenceConstraints: scope.precedenceConstraints,
    layout: { ...scope.layout, nodes: nextNodes }
  })
}

/**
 * Pure helper creating a Control Flow Script Task node backed by a Solution Library shared script
 * (Insert Linked or Insert as Copy) as a single undoable canvas operation (PR 6B).
 */
export function addLibraryScriptTaskToScope(
  scope: GraphScopeState,
  spec: {
    readonly dtsId: string
    readonly displayName: string
    readonly objectDataXml?: string | null
  },
  position: Point,
  parentContainerId: string | null,
  scopeKey = 'Package'
): { readonly state: GraphScopeState; readonly createdId: string } {
  const parentExec = parentContainerId ? findExecutableById(scope.executables, parentContainerId) : undefined
  const siblingList = parentExec ? parentExec.executables : scope.executables
  const existingNames = new Set(siblingList.map(e => e.objectName.toLowerCase()))
  let objectName = spec.displayName.trim() || 'Script Task'
  let suffix = 2
  while (existingNames.has(objectName.toLowerCase())) {
    objectName = `${spec.displayName.trim() || 'Script Task'} ${suffix++}`
  }

  const parentPrefix = parentExec?.refId || scopeKey || 'Package'
  const refId = `${parentPrefix}\\${objectName}`
  const created: SsisExecutableDto = {
    id: spec.dtsId,
    refId,
    dtsId: spec.dtsId,
    objectName,
    creationName: 'Microsoft.ScriptTask',
    executableType: 'Microsoft.ScriptTask',
    kind: 'ScriptTask',
    isContainer: false,
    disabled: false,
    delayValidation: false,
    hasDataFlow: false,
    dataFlowComponentCount: 0,
    propertyExpressions: [],
    executables: [],
    precedenceConstraints: [],
    eventHandlers: [],
    ...(spec.objectDataXml ? { objectDataXml: spec.objectDataXml } : {})
  }

  const nextState = mergeBlueprintIntoControlFlowScope(
    scope,
    [created],
    [],
    {
      [refId]: {
        x: Math.round(position.x),
        y: Math.round(position.y),
        width: TASK_WIDTH,
        height: TASK_HEIGHT
      }
    },
    parentExec ? parentExec.id : null,
    scopeKey
  )
  return { state: nextState, createdId: created.id }
}
