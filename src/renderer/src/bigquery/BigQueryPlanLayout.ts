// Pure topological DAG layout for BigQuery Query Plan stages and Slot Timeline MetricRing builder.
// Reuses Rect and union from plans/geometry.ts and MetricRing from live/ring.ts.
import type { BigQueryPlanStage, BigQueryTimelineSample } from '../../../shared/bigquery/plan'
import { union, type Rect } from '../plans/geometry'
import { MetricRing } from '../live/ring'

export interface BigQueryPlanLayoutNode extends Rect {
  readonly id: string
  readonly stage: BigQueryPlanStage
  readonly layer: number
}

export interface BigQueryPlanLayoutEdge extends Rect {
  readonly id: string
  readonly fromId: string
  readonly toId: string
  readonly points: readonly { readonly x: number; readonly y: number }[]
}

export interface BigQueryPlanLayout {
  readonly nodes: readonly BigQueryPlanLayoutNode[]
  readonly edges: readonly BigQueryPlanLayoutEdge[]
  readonly bounds: Rect
}

export const bqStageCard = {
  width: 256,
  height: 118,
  layerGap: 88,
  nodeGap: 20,
  padding: 28
} as const

/** Lays out BigQuery plan stages left-to-right from input scan leaves to final output root stage. */
export function layoutBigQueryPlan(stages: readonly BigQueryPlanStage[]): BigQueryPlanLayout {
  if (!stages.length) return { nodes: [], edges: [], bounds: { x: 0, y: 0, width: 1, height: 1 } }

  const uniqueStages: BigQueryPlanStage[] = []
  const byId = new Map<string, BigQueryPlanStage>()
  for (const stage of stages) {
    if (byId.has(stage.id)) continue
    byId.set(stage.id, stage)
    uniqueStages.push(stage)
  }

  const uniqueInputs = new Map<string, readonly string[]>()
  for (const stage of uniqueStages) {
    const seen = new Set<string>()
    const deduped: string[] = []
    for (const inputId of stage.inputStages) {
      if (inputId === stage.id || !byId.has(inputId) || seen.has(inputId)) continue
      seen.add(inputId)
      deduped.push(inputId)
    }
    uniqueInputs.set(stage.id, deduped)
  }

  const depthCache = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (id: string): number => {
    const cached = depthCache.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    let depth = 0
    for (const inputId of uniqueInputs.get(id) ?? []) {
      depth = Math.max(depth, depthOf(inputId) + 1)
    }
    visiting.delete(id)
    depthCache.set(id, depth)
    return depth
  }

  const layers = new Map<number, BigQueryPlanStage[]>()
  let maxLayer = 0
  for (const stage of uniqueStages) {
    const layer = depthOf(stage.id)
    maxLayer = Math.max(maxLayer, layer)
    const list = layers.get(layer) ?? []
    list.push(stage)
    layers.set(layer, list)
  }

  const maxCount = Math.max(...[...layers.values()].map(list => list.length), 1)
  const totalHeight = maxCount * bqStageCard.height + Math.max(0, maxCount - 1) * bqStageCard.nodeGap

  const nodes: BigQueryPlanLayoutNode[] = []
  const placed = new Map<string, BigQueryPlanLayoutNode>()
  for (let layer = 0; layer <= maxLayer; layer++) {
    const list = layers.get(layer) ?? []
    const colHeight = list.length * bqStageCard.height + Math.max(0, list.length - 1) * bqStageCard.nodeGap
    const startY = bqStageCard.padding + (totalHeight - colHeight) / 2
    const x = bqStageCard.padding + layer * (bqStageCard.width + bqStageCard.layerGap)
    list.forEach((stage, row) => {
      const y = startY + row * (bqStageCard.height + bqStageCard.nodeGap)
      const node: BigQueryPlanLayoutNode = { id: stage.id, stage, layer, x, y, width: bqStageCard.width, height: bqStageCard.height }
      nodes.push(node)
      placed.set(stage.id, node)
    })
  }

  const edges: BigQueryPlanLayoutEdge[] = []
  for (const stage of uniqueStages) {
    const target = placed.get(stage.id)
    if (!target) continue
    for (const inputId of uniqueInputs.get(stage.id) ?? []) {
      const source = placed.get(inputId)
      if (!source || source.id === target.id) continue
      const sx = source.x + source.width
      const sy = source.y + source.height / 2
      const tx = target.x
      const ty = target.y + target.height / 2
      const midX = (sx + tx) / 2
      const points = [
        { x: sx, y: sy },
        { x: midX, y: sy },
        { x: midX, y: ty },
        { x: tx, y: ty }
      ] as const
      const minX = Math.min(sx, tx, midX)
      const maxX = Math.max(sx, tx, midX)
      const minY = Math.min(sy, ty)
      const maxY = Math.max(sy, ty)
      edges.push({
        id: `${source.id}->${target.id}`,
        fromId: source.id,
        toId: target.id,
        points,
        x: minX,
        y: minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY)
      })
    }
  }

  const rawBounds = union(nodes)
  const bounds: Rect = {
    x: rawBounds.x - bqStageCard.padding,
    y: rawBounds.y - bqStageCard.padding,
    width: rawBounds.width + bqStageCard.padding * 2,
    height: rawBounds.height + bqStageCard.padding * 2
  }
  return { nodes, edges, bounds }
}

/** Builds a ChartView-compatible MetricRing from BigQuery's timeline[] samples.
 *  Series: [0] Active units, [1] Pending units, [2] Completed units. */
export function buildTimelineRing(timeline: readonly BigQueryTimelineSample[]): {
  readonly ring: MetricRing
  readonly lastSampleMs: number | undefined
  readonly spanMs: number
  readonly endMs: number
  readonly peakActive: number
  readonly peakPending: number
  readonly maxCompleted: number
  readonly maxSlotMs: number
} {
  const sorted = [...timeline].sort((a, b) => a.elapsedMs - b.elapsedMs)
  const capacity = Math.max(2, sorted.length + 1)
  const ring = new MetricRing(capacity, 3)
  let peakActive = 0
  let peakPending = 0
  let maxCompleted = 0
  let maxSlotMs = 0

  // Anchor at t=0 (elapsed ms from job start) so ChartView's elapsed axis labels read 0s … Ns.
  const baseTime = 0
  if (sorted.length > 0 && sorted[0].elapsedMs > 0) {
    ring.push(baseTime, [0, 0, 0])
  }
  for (const sample of sorted) {
    const active = sample.activeUnits ?? 0
    const pending = sample.pendingUnits ?? 0
    const completed = sample.completedUnits ?? 0
    if (active > peakActive) peakActive = active
    if (pending > peakPending) peakPending = pending
    if (completed > maxCompleted) maxCompleted = completed
    if ((sample.totalSlotMs ?? 0) > maxSlotMs) maxSlotMs = sample.totalSlotMs ?? 0
    ring.push(baseTime + sample.elapsedMs, [active, pending, completed])
  }
  const lastSampleMs = sorted.at(-1)?.elapsedMs
  const spanMs = Math.max(1000, lastSampleMs ?? 0)
  return {
    ring,
    lastSampleMs,
    spanMs,
    endMs: baseTime + spanMs,
    peakActive,
    peakPending,
    maxCompleted,
    maxSlotMs
  }
}
