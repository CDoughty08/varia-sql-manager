// Bounded LRU cache with an approximate soft byte budget for completed BigQuery query plans (docs/bigquery.md).
// Kept separate from BigQueryPlanViewer.tsx so workbench.ts can evict entries on disconnect without importing Pixi/React.
import type { BigQueryJobPlan } from '../../../shared/bigquery/plan'

const MAX_PLAN_CACHE = 24
const MAX_PLAN_CACHE_BYTES = 8 * 1024 * 1024
const MAX_SINGLE_PLAN_CACHE_BYTES = 1 * 1024 * 1024

export const bigQueryPlanCacheLimits = {
  maxEntries: MAX_PLAN_CACHE,
  maxBytes: MAX_PLAN_CACHE_BYTES,
  maxEntryBytes: MAX_SINGLE_PLAN_CACHE_BYTES
} as const

interface PlanCacheEntry {
  readonly plan: BigQueryJobPlan
  readonly bytes: number
  readonly connectionId: string
}

const completedPlanCache = new Map<string, PlanCacheEntry>()
let completedPlanCacheBytes = 0

/** Estimates approximate in-memory byte footprint of a BigQueryJobPlan so the LRU cache stays under its soft byte budget. */
export function estimateBigQueryPlanBytes(plan: BigQueryJobPlan): number {
  let bytes = 256 + 2 * (plan.jobId.length + (plan.location?.length ?? 0) + (plan.statementType?.length ?? 0) + (plan.state?.length ?? 0))
  for (const stage of plan.stages) {
    bytes += 600 + 2 * (stage.id.length + stage.name.length + (stage.status?.length ?? 0)) + stage.inputStages.length * 16
    for (const step of stage.steps) {
      bytes += 64 + 2 * step.kind.length
      for (const sub of step.substeps) {
        bytes += 24 + 2 * sub.length
      }
    }
  }
  bytes += plan.timeline.length * 64
  if (plan.childJobs) {
    for (const child of plan.childJobs) {
      bytes += 128 + 2 * (child.jobId.length + (child.location?.length ?? 0) + (child.statement?.length ?? 0) + (child.sql?.length ?? 0))
    }
  }
  return bytes
}

export function bigQueryPlanCacheKey(connectionId: string, jobId: string, location?: string, allUsers?: boolean): string {
  return `${connectionId}|${jobId}|${location ?? ''}|${allUsers ? '1' : '0'}`
}

export function readBigQueryPlanCache(key: string): BigQueryJobPlan | undefined {
  const hit = completedPlanCache.get(key)
  if (!hit) return undefined
  completedPlanCache.delete(key)
  completedPlanCache.set(key, hit)
  return hit.plan
}

export function writeBigQueryPlanCache(key: string, connectionId: string, plan: BigQueryJobPlan): void {
  if (plan.state && plan.state.toLowerCase() !== 'done') return
  const existing = completedPlanCache.get(key)
  if (existing) {
    completedPlanCache.delete(key)
    completedPlanCacheBytes = Math.max(0, completedPlanCacheBytes - existing.bytes)
  }
  const bytes = estimateBigQueryPlanBytes(plan)
  if (bytes > MAX_SINGLE_PLAN_CACHE_BYTES) return
  completedPlanCache.set(key, { plan, bytes, connectionId })
  completedPlanCacheBytes += bytes
  while (completedPlanCache.size > MAX_PLAN_CACHE || completedPlanCacheBytes > MAX_PLAN_CACHE_BYTES) {
    const oldest = completedPlanCache.entries().next().value as [string, PlanCacheEntry] | undefined
    if (!oldest) break
    completedPlanCache.delete(oldest[0])
    completedPlanCacheBytes = Math.max(0, completedPlanCacheBytes - oldest[1].bytes)
  }
}

/** Drops cached query plans belonging to a disconnected BigQuery connection. */
export function clearBigQueryPlanCacheForConnection(connectionId: string): void {
  for (const [key, entry] of [...completedPlanCache.entries()]) {
    if (entry.connectionId === connectionId) {
      completedPlanCache.delete(key)
      completedPlanCacheBytes = Math.max(0, completedPlanCacheBytes - entry.bytes)
    }
  }
}

/** Returns current estimated cached bytes across all cached BigQuery query plans (used by tests). */
export function getBigQueryPlanCacheBytes(): number {
  return completedPlanCacheBytes
}

/** Returns the current number of cached BigQuery query plans (used by tests). */
export function getBigQueryPlanCacheCount(): number {
  return completedPlanCache.size
}

/** Clears cached completed BigQuery query plans (used by tests). */
export function clearBigQueryPlanCache(): void {
  completedPlanCache.clear()
  completedPlanCacheBytes = 0
}
