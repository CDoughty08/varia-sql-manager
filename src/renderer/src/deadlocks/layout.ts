import { labelProcesses, type LabeledProcess } from '../../../shared/deadlocks/parser'
import type { DeadlockEdge, DeadlockGraph } from '../../../shared/deadlocks/schema'
import { union, type Rect } from '../plans/geometry'

export interface DeadlockLayoutNode extends Rect {
  readonly id: string
  readonly kind: 'process' | 'resource'
  readonly index: number
}

export interface DeadlockPoint {
  readonly x: number
  readonly y: number
}

export interface DeadlockLayoutEdge {
  readonly id: string
  readonly edge: DeadlockEdge
  /** Control points: [start, control, end] quadratic Bezier curve. */
  readonly start: DeadlockPoint
  readonly control: DeadlockPoint
  readonly end: DeadlockPoint
  readonly labelPoint: DeadlockPoint
  readonly bounds: Rect
}

export interface DeadlockLayout {
  readonly processes: readonly LabeledProcess[]
  readonly nodes: readonly DeadlockLayoutNode[]
  readonly edges: readonly DeadlockLayoutEdge[]
  readonly bounds: Rect
}

export const deadlockCard = {
  processWidth: 256,
  processHeight: 110,
  resourceWidth: 244,
  resourceHeight: 84,
  columnGap: 112,
  rowGap: 152,
  siblingGap: 40,
  margin: 40
} as const

function quadPoint(p0: DeadlockPoint, p1: DeadlockPoint, p2: DeadlockPoint, t: number): DeadlockPoint {
  const mt = 1 - t
  return {
    x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
    y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y
  }
}

function edgeBounds(start: DeadlockPoint, control: DeadlockPoint, end: DeadlockPoint): Rect {
  const minX = Math.min(start.x, control.x, end.x) - 44
  const minY = Math.min(start.y, control.y, end.y) - 20
  const maxX = Math.max(start.x, control.x, end.x) + 44
  const maxY = Math.max(start.y, control.y, end.y) + 20
  return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) }
}

function anchorPoint(from: Rect, to: Rect, lateralOffset: number): DeadlockPoint {
  const fx = from.x + from.width / 2
  const fy = from.y + from.height / 2
  const tx = to.x + to.width / 2
  const ty = to.y + to.height / 2
  const dx = tx - fx
  const dy = ty - fy
  if (Math.abs(dx) >= Math.abs(dy)) {
    const x = dx >= 0 ? from.x + from.width : from.x
    const y = Math.max(from.y + 18, Math.min(from.y + from.height - 18, fy + lateralOffset))
    return { x, y }
  }
  const y = dy >= 0 ? from.y + from.height : from.y
  const x = Math.max(from.x + 24, Math.min(from.x + from.width - 24, fx + lateralOffset))
  return { x, y }
}

/**
 * Deterministic deadlock graph layout:
 * - For the classic 2-process deadlock with 1..3 resources, arranges a left-center-right ring so the circular
 *   wait cycle (Process -> Resource -> Process -> Resource) is readable at a single glance.
 * - For larger graphs, uses a centered two-row bipartite layout (processes on top, resources on bottom).
 */
export function layoutDeadlockGraph(graph: DeadlockGraph): DeadlockLayout {
  const nodes: DeadlockLayoutNode[] = []
  const byId = new Map<string, DeadlockLayoutNode>()

  // Sort processes so victims appear first (leftmost), then by SPID for stable visuals.
  const sortedProcs = graph.processes
    .map((p, index) => ({ p, index }))
    .sort((a, b) => Number(b.p.isVictim) - Number(a.p.isVictim) || (a.p.spid ?? 0) - (b.p.spid ?? 0) || a.index - b.index)

  const classicRing = sortedProcs.length === 2 && graph.resources.length >= 1 && graph.resources.length <= 3

  if (classicRing) {
    const resCount = graph.resources.length
    const resStackHeight = resCount * deadlockCard.resourceHeight + (resCount - 1) * 96
    const centerY = deadlockCard.margin + Math.max(resStackHeight, deadlockCard.processHeight) / 2
    const leftX = deadlockCard.margin
    const midX = leftX + deadlockCard.processWidth + deadlockCard.columnGap
    const rightX = midX + deadlockCard.resourceWidth + deadlockCard.columnGap

    const leftNode: DeadlockLayoutNode = {
      id: sortedProcs[0].p.id,
      kind: 'process',
      index: sortedProcs[0].index,
      x: leftX,
      y: centerY - deadlockCard.processHeight / 2,
      width: deadlockCard.processWidth,
      height: deadlockCard.processHeight
    }
    const rightNode: DeadlockLayoutNode = {
      id: sortedProcs[1].p.id,
      kind: 'process',
      index: sortedProcs[1].index,
      x: rightX,
      y: centerY - deadlockCard.processHeight / 2,
      width: deadlockCard.processWidth,
      height: deadlockCard.processHeight
    }
    nodes.push(leftNode, rightNode)
    byId.set(leftNode.id, leftNode)
    byId.set(rightNode.id, rightNode)

    const resTop = centerY - resStackHeight / 2
    for (let i = 0; i < resCount; i++) {
      const res = graph.resources[i]
      const rNode: DeadlockLayoutNode = {
        id: res.id,
        kind: 'resource',
        index: i,
        x: midX,
        y: resTop + i * (deadlockCard.resourceHeight + 96),
        width: deadlockCard.resourceWidth,
        height: deadlockCard.resourceHeight
      }
      nodes.push(rNode)
      byId.set(rNode.id, rNode)
    }
  } else {
    const procRowWidth = sortedProcs.length * deadlockCard.processWidth + Math.max(0, sortedProcs.length - 1) * deadlockCard.siblingGap
    const resRowWidth = graph.resources.length * deadlockCard.resourceWidth + Math.max(0, graph.resources.length - 1) * deadlockCard.siblingGap
    const maxWidth = Math.max(procRowWidth, resRowWidth, deadlockCard.processWidth)
    const procStartX = deadlockCard.margin + (maxWidth - procRowWidth) / 2
    const resStartX = deadlockCard.margin + (maxWidth - resRowWidth) / 2
    const procY = deadlockCard.margin
    const resY = procY + deadlockCard.processHeight + deadlockCard.rowGap

    for (let i = 0; i < sortedProcs.length; i++) {
      const { p, index } = sortedProcs[i]
      const node: DeadlockLayoutNode = {
        id: p.id,
        kind: 'process',
        index,
        x: procStartX + i * (deadlockCard.processWidth + deadlockCard.siblingGap),
        y: procY,
        width: deadlockCard.processWidth,
        height: deadlockCard.processHeight
      }
      nodes.push(node)
      byId.set(node.id, node)
    }

    for (let i = 0; i < graph.resources.length; i++) {
      const res = graph.resources[i]
      const node: DeadlockLayoutNode = {
        id: res.id,
        kind: 'resource',
        index: i,
        x: resStartX + i * (deadlockCard.resourceWidth + deadlockCard.siblingGap),
        y: resY,
        width: deadlockCard.resourceWidth,
        height: deadlockCard.resourceHeight
      }
      nodes.push(node)
      byId.set(node.id, node)
    }
  }

  // Group parallel edges between the same (processId, resourceId) pair so they curve cleanly apart.
  const pairGroups = new Map<string, DeadlockEdge[]>()
  for (const edge of graph.edges) {
    const key = `${edge.processId}\0${edge.resourceId}`
    const list = pairGroups.get(key)
    if (list) list.push(edge)
    else pairGroups.set(key, [edge])
  }

  const edges: DeadlockLayoutEdge[] = []
  for (const edge of graph.edges) {
    const proc = byId.get(edge.processId)
    const res = byId.get(edge.resourceId)
    if (!proc || !res) continue
    // SSMS convention: Owner flows Resource -> Process; Waiter flows Process -> Resource.
    // This makes every arrow in the deadlock cycle flow consistently around the ring.
    const from = edge.kind === 'owner' ? res : proc
    const to = edge.kind === 'owner' ? proc : res

    const siblings = pairGroups.get(`${edge.processId}\0${edge.resourceId}`) ?? [edge]
    const slot = siblings.indexOf(edge)
    const spread = siblings.length > 1 ? (slot - (siblings.length - 1) / 2) * 28 : 0
    const lateral = edge.kind === 'owner' ? -14 + spread : 14 + spread

    const start = anchorPoint(from, to, lateral)
    const end = anchorPoint(to, from, lateral)
    const mx = (start.x + end.x) / 2
    const my = (start.y + end.y) / 2
    const dx = end.x - start.x
    const dy = end.y - start.y
    const dist = Math.hypot(dx, dy) || 1
    // Gentle perpendicular bow so bidirectional edges and cycle arcs stay distinct and legible.
    const nx = -dy / dist
    const ny = dx / dist
    const curve = siblings.length > 1
      ? (slot - (siblings.length - 1) / 2) * 46
      : (classicRing ? (edge.kind === 'owner' ? -22 : 22) : (edge.kind === 'owner' ? -18 : 18))
    const control: DeadlockPoint = { x: mx + nx * curve, y: my + ny * curve }
    const labelPoint = quadPoint(start, control, end, 0.5)

    edges.push({
      id: edge.id,
      edge,
      start,
      control,
      end,
      labelPoint,
      bounds: edgeBounds(start, control, end)
    })
  }

  const rects: Rect[] = [...nodes, ...edges.map(e => e.bounds)]
  const rawBounds = union(rects)
  const bounds: Rect = {
    x: rawBounds.x - 24,
    y: rawBounds.y - 24,
    width: rawBounds.width + 48,
    height: rawBounds.height + 48
  }
  return { processes: labelProcesses(graph.processes), nodes, edges, bounds }
}
