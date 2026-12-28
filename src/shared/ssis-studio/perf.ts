// Shared DTOs, strict zod schemas, critical-path / parallelism / heat-map analyzers for PR 7F
// (Execution Performance Heat Map & Parallel Container Gantt Timeline — Local + SSISDB).
// Erasable TypeScript so Node type stripping can import it directly in tests.
import { z } from 'zod'
import { ssisRunStatusLabels, type SsisExecutionSpan, type SsisNodePerfStat, type SsisPathRowCountUpdate } from './execution.ts'

export const ssisPerfLimits = {
  /** Containers and called packages inside each other; a package may call itself 16 deep. */
  maxNesting: 64,
  maxSpans: 2_000,
  maxNodeMetrics: 2_000,
  maxDataFlowPaths: 2_000,
  maxFolderNameChars: 128,
  maxProjectNameChars: 128,
  maxPackageNameChars: 260,
  maxExecutionId: 9_007_199_254_740_991,
  maxIdChars: 256,
  precedenceToleranceMs: 5
} as const

export const ssisPerfHeatTiers = ['cool', 'warm', 'hot', 'critical'] as const
export type SsisPerfHeatTier = typeof ssisPerfHeatTiers[number]

export const ssisPerfRegressionSeverities = ['none', 'faster', 'normal', 'slower', 'regression'] as const
export type SsisPerfRegressionSeverity = typeof ssisPerfRegressionSeverities[number]

export const ssisPerfSources = ['local', 'ssisdb'] as const
export type SsisPerfSource = typeof ssisPerfSources[number]

export interface SsisNodeHeatMetric {
  readonly nodeId: string
  readonly durationMs: number
  readonly durationShare: number
  readonly intensity: number
  readonly heatTier: SsisPerfHeatTier
  readonly isCriticalPath: boolean
  readonly executionCount: number
  readonly status: string
  readonly baselineDurationMs?: number | null
  readonly deltaMs?: number | null
  readonly deltaPercent?: number | null
  readonly regressionSeverity?: SsisPerfRegressionSeverity
  readonly rowsProcessed?: number | null
  readonly rowsPerSec?: number | null
}

export interface SsisPerfListRunsInput {
  readonly connectionId: string
  readonly folderName: string
  readonly projectName: string
  readonly packageName: string
  readonly requestId?: string
}

export interface SsisPerfRunSummaryView {
  readonly executionId: number
  readonly status: number
  readonly statusLabel: string
  readonly created?: string | null
  readonly started?: string | null
  readonly ended?: string | null
  readonly durationMs?: number | null
  readonly caller?: string | null
  readonly errors: number
  readonly warnings: number
}

export interface SsisPerfListRunsView {
  readonly catalogAvailable: boolean
  readonly error?: string | null
  readonly errorCode?: string | null
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly runs: readonly SsisPerfRunSummaryView[]
  readonly truncated: boolean
  readonly asOf: string
}

export interface SsisPerfLoadRunInput {
  readonly connectionId: string
  readonly executionId: number
  readonly packageId: string
  readonly requestId?: string
}

export interface SsisPerfSpanView {
  readonly spanId: string
  readonly nodeId: string
  readonly parentNodeId?: string | null
  readonly matchedNodeId?: string | null
  readonly surface: 'controlFlow' | 'dataFlow'
  readonly dataFlowTaskId?: string | null
  readonly executableName: string
  readonly executablePath?: string | null
  readonly kind: string
  readonly status: string
  readonly startedAtMs: number
  readonly endedAtMs: number
  readonly durationMs: number
  readonly executionCount: number
  readonly isCriticalPath: boolean
  readonly baselineDurationMs?: number | null
  readonly deltaMs?: number | null
  readonly deltaPercent?: number | null
  readonly regressionSeverity: SsisPerfRegressionSeverity
  readonly rowsProcessed?: number | null
  readonly rowsPerSec?: number | null
  readonly hostOrigin?: string | null
}

export interface SsisPerfNodeMetricView {
  readonly nodeId: string
  readonly matchedNodeId?: string | null
  readonly parentNodeId?: string | null
  readonly surface: 'controlFlow' | 'dataFlow'
  readonly dataFlowTaskId?: string | null
  readonly executableName: string
  readonly executablePath?: string | null
  readonly kind: string
  readonly status: string
  readonly minStartMs: number
  readonly maxEndMs: number
  readonly totalDurationMs: number
  readonly executionCount: number
  readonly heatIntensity: number
  readonly heatTier: SsisPerfHeatTier
  readonly durationShare: number
  readonly isCriticalPath: boolean
  readonly baselineDurationMs?: number | null
  readonly deltaMs?: number | null
  readonly deltaPercent?: number | null
  readonly regressionSeverity: SsisPerfRegressionSeverity
  readonly rowsProcessed?: number | null
  readonly rowsPerSec?: number | null
  readonly hostOrigin?: string | null
}

export interface SsisPerfDataFlowPathView {
  readonly taskName: string
  readonly matchedTaskId?: string | null
  readonly pathName: string
  readonly sourceComponent: string
  readonly destinationComponent: string
  readonly rowsSent: number
  readonly buffers: number
}

export interface SsisPerfLoadRunView {
  readonly catalogAvailable: boolean
  readonly error?: string | null
  readonly errorCode?: string | null
  readonly executionId: number
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly status: number
  readonly statusLabel: string
  readonly started?: string | null
  readonly ended?: string | null
  readonly totalDurationMs: number
  readonly criticalPathMs: number
  readonly peakParallelism: number
  readonly totalRowsProcessed: number
  readonly spansTruncated: boolean
  readonly matchedNodeCount: number
  readonly unmatchedNodeCount: number
  readonly warnings: readonly string[]
  readonly spans: readonly SsisPerfSpanView[]
  readonly nodeMetrics: readonly SsisPerfNodeMetricView[]
  readonly dataFlowPaths: readonly SsisPerfDataFlowPathView[]
}

export interface SsisPerfSnapshot {
  readonly source: SsisPerfSource
  readonly isLive?: boolean
  readonly packageId: string
  readonly runId?: string
  readonly executionId?: number
  readonly connectionId?: string
  readonly serverLabel?: string
  readonly folder?: string
  readonly project?: string
  readonly packageName: string
  readonly status: string
  readonly statusLabel: string
  readonly capturedAt: string
  readonly totalDurationMs: number
  readonly criticalPathMs: number
  readonly peakParallelism: number
  readonly totalRowsProcessed: number
  readonly spansTruncated: boolean
  readonly totalSpanCount: number
  readonly matchedNodeCount: number
  readonly unmatchedNodeCount: number
  readonly warnings: readonly string[]
  readonly spans: readonly SsisPerfSpanView[]
  readonly nodeMetrics: readonly SsisPerfNodeMetricView[]
  readonly dataFlowPaths: readonly SsisPerfDataFlowPathView[]
  readonly heatMapByNodeId: Readonly<Record<string, SsisNodeHeatMetric>>
}

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const ssisPerfListRunsSchema = z.object({
  connectionId: z.string().regex(uuidRegex, 'Invalid SQL Server connectionId.'),
  folderName: z.string().trim().min(1).max(ssisPerfLimits.maxFolderNameChars),
  projectName: z.string().trim().min(1).max(ssisPerfLimits.maxProjectNameChars),
  packageName: z.string().trim().min(1).max(ssisPerfLimits.maxPackageNameChars),
  requestId: z.string().regex(uuidRegex, 'Invalid requestId.').optional()
}).strict()

export const ssisPerfLoadRunSchema = z.object({
  connectionId: z.string().regex(uuidRegex, 'Invalid SQL Server connectionId.'),
  executionId: z.number().int().min(1).max(ssisPerfLimits.maxExecutionId),
  packageId: z.string().min(1).max(ssisPerfLimits.maxIdChars),
  requestId: z.string().regex(uuidRegex, 'Invalid requestId.').optional()
}).strict()

export function formatPerfDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms))
  if (safe < 1000) return `${safe}ms`
  // Each unit begins where the one before would round up to it: 9,996 ms is 10.0s, and 59,960 ms is 1m 0s.
  if (safe < 59_950) return `${(safe / 1000).toFixed(safe >= 9_995 ? 1 : 2)}s`
  const totalSec = Math.max(60, Math.floor(safe / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) return `${mins}m ${secs}s`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${mins % 60}m`
}

/** A label of a time axis `axisMs` long: a very short one has fractions of a millisecond, so no two labels are the same. */
export function formatPerfTick(ms: number, axisMs: number): string {
  return axisMs <= 10 ? `${Number(ms.toFixed(2))}ms` : formatPerfDuration(ms)
}

export function formatRowsPerSec(rps: number | null | undefined): string {
  if (rps === null || rps === undefined || !Number.isFinite(rps) || rps <= 0) return ''
  if (rps >= 1_000_000) return `${(rps / 1_000_000).toFixed(1)}M/s`
  if (rps >= 1_000) return `${(rps / 1_000).toFixed(1)}k/s`
  return `${Math.round(rps)}/s`
}

export function formatDeltaPercent(deltaPercent: number | null | undefined, compact = false): string {
  if (deltaPercent === null || deltaPercent === undefined || !Number.isFinite(deltaPercent)) return ''
  const rounded = Math.round(deltaPercent)
  const sign = rounded > 0 ? '+' : ''
  return compact ? `${sign}${rounded}%` : `${sign}${rounded}% vs avg`
}

export function computeBaselineDelta(
  durationMs: number,
  baselineDurationMs: number | null | undefined
): {
  readonly baselineDurationMs: number | null
  readonly deltaMs: number | null
  readonly deltaPercent: number | null
  readonly regressionSeverity: SsisPerfRegressionSeverity
} {
  if (baselineDurationMs === null || baselineDurationMs === undefined || baselineDurationMs <= 0) {
    return { baselineDurationMs: baselineDurationMs ?? null, deltaMs: null, deltaPercent: null, regressionSeverity: 'none' }
  }
  const deltaMs = durationMs - baselineDurationMs
  const deltaPercent = Math.round((deltaMs / baselineDurationMs) * 1000) / 10
  const regressionSeverity: SsisPerfRegressionSeverity = deltaPercent >= 25
    ? 'regression'
    : deltaPercent >= 10
      ? 'slower'
      : deltaPercent <= -15
        ? 'faster'
        : 'normal'
  return { baselineDurationMs, deltaMs, deltaPercent, regressionSeverity }
}

export function computeHeatScore(
  durationMs: number,
  maxDurationMs: number,
  status: string,
  isCriticalPath: boolean
): { readonly intensity: number; readonly heatTier: SsisPerfHeatTier } {
  const raw = maxDurationMs > 0 ? durationMs / maxDurationMs : 0
  const intensity = Math.max(0, Math.min(1, Math.round(raw * 10_000) / 10_000))
  const heatTier: SsisPerfHeatTier = status === 'failed' || intensity >= 0.75 || (isCriticalPath && intensity >= 0.6)
    ? 'critical'
    : intensity >= 0.45
      ? 'hot'
      : intensity >= 0.2
        ? 'warm'
        : 'cool'
  return { intensity, heatTier }
}

export interface RawPerfInterval {
  readonly spanId: string
  readonly nodeId: string
  readonly parentNodeId?: string | null
  readonly startedAtMs: number
  readonly endedAtMs: number
  readonly durationMs: number
  readonly isContainer?: boolean
  readonly isPackageRoot?: boolean
  /** An Execute Package Task: while its package runs, it only waits. */
  readonly callsPackage?: boolean
}

/**
 * Cuts every loop of parents, which a package that calls itself can leave where its runs share a node: the node of the loop
 * that started first becomes a root. Without that, none of them would have a row.
 */
export function breakParentLoops<T extends {
  readonly nodeId: string
  readonly parentNodeId?: string | null
  readonly kind: string
  readonly minStartMs: number
  readonly maxEndMs: number
}>(nodes: readonly T[]): readonly T[] {
  const byId = new Map(nodes.map(n => [n.nodeId.toLowerCase(), n]))
  const parentOf = (n: T): T | undefined => n.parentNodeId ? byId.get(n.parentNodeId.trim().toLowerCase()) : undefined
  const checked = new Set<T>()
  const roots = new Set<T>()
  for (const node of byId.values()) {
    const chain = new Set<T>()
    let at: T | undefined = node
    while (at && !checked.has(at) && !chain.has(at)) {
      chain.add(at)
      at = parentOf(at)
    }
    if (at && chain.has(at)) {
      const order = [...chain]
      const loop = order.slice(order.indexOf(at))
      // The outermost starts first and ends last; whole milliseconds can leave both the same, and then it is the package.
      roots.add(loop.reduce((first, n) =>
        (n.minStartMs - first.minStartMs || first.maxEndMs - n.maxEndMs || Number(first.kind === 'Package') - Number(n.kind === 'Package')) < 0 ? n : first))
    }
    for (const n of chain) checked.add(n)
  }
  return roots.size === 0 ? nodes : nodes.map(n => roots.has(n) ? { ...n, parentNodeId: null } : n)
}

export function computeCriticalPath(spans: readonly RawPerfInterval[]): {
  readonly criticalPathMs: number
  readonly criticalSpanIds: ReadonlySet<string>
  readonly criticalNodeIds: ReadonlySet<string>
} {
  const criticalSpanIds = new Set<string>()
  const criticalNodeIds = new Set<string>()
  if (spans.length === 0) return { criticalPathMs: 0, criticalSpanIds, criticalNodeIds }

  const knownNodes = new Set(spans.map(s => s.nodeId.toLowerCase()))
  const childrenByParent = new Map<string, RawPerfInterval[]>()
  const rootSpans: RawPerfInterval[] = []

  for (const span of spans) {
    const parentKey = span.parentNodeId?.trim().toLowerCase()
    const selfKey = span.nodeId.toLowerCase()
    if (parentKey && parentKey !== selfKey && knownNodes.has(parentKey)) {
      let bucket = childrenByParent.get(parentKey)
      if (!bucket) {
        bucket = []
        childrenByParent.set(parentKey, bucket)
      }
      bucket.push(span)
    } else {
      rootSpans.push(span)
    }
  }

  // Every node's children are walked once. Tasks that call the same package share them, so each further level would double the
  // work, and a package that calls itself would come back to them without end.
  const childPathMs = new Map<string, number>()
  const walkChildren = (nodeKey: string, kids: readonly RawPerfInterval[], depth: number): number => {
    const known = childPathMs.get(nodeKey)
    if (known !== undefined) return known
    childPathMs.set(nodeKey, 0)
    const pathMs = walk(kids, depth)
    childPathMs.set(nodeKey, pathMs)
    return pathMs
  }

  const walk = (siblings: readonly RawPerfInterval[], depth: number): number => {
    if (siblings.length === 0 || depth > ssisPerfLimits.maxNesting) return 0
    const ordered = [...siblings].sort((a, b) =>
      a.startedAtMs - b.startedAtMs || a.endedAtMs - b.endedAtMs || a.spanId.localeCompare(b.spanId)
    )
    const n = ordered.length
    const weights = new Array<number>(n)
    const dp = new Array<number>(n)
    const prev = new Array<number>(n).fill(-1)

    for (let i = 0; i < n; i++) {
      const s = ordered[i]!
      const wall = Math.max(0, s.endedAtMs - s.startedAtMs)
      weights[i] = Math.max(s.durationMs, wall)
      dp[i] = weights[i]!
    }

    // O(N log N) sweep-line DP using coordinate-compressed Fenwick tree over endedAtMs.
    // Preserves exact tie-breaking with the previous O(N^2) loop (highest dp[i] > 0, smallest i on tie).
    const sortedEnds = ordered.map(s => s.endedAtMs).filter(Number.isFinite).sort((a, b) => a - b)
    const uniqueEnds: number[] = []
    for (let i = 0; i < sortedEnds.length; i++) {
      const v = sortedEnds[i]!
      if (uniqueEnds.length === 0 || uniqueEnds[uniqueEnds.length - 1] !== v) {
        uniqueEnds.push(v)
      }
    }
    const m = uniqueEnds.length
    const bitVal = new Float64Array(m + 1)
    const bitIdx = new Int32Array(m + 1).fill(-1)

    const upperBound = (target: number): number => {
      if (!Number.isFinite(target)) return 0
      let lo = 0
      let hi = m
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (uniqueEnds[mid]! <= target) lo = mid + 1
        else hi = mid
      }
      return lo
    }

    const tol = ssisPerfLimits.precedenceToleranceMs
    for (let j = 0; j < n; j++) {
      const limit = ordered[j]!.startedAtMs + tol
      let q = upperBound(limit)
      let bestVal = 0
      let bestPrev = -1
      while (q > 0) {
        const v = bitVal[q]!
        const idx = bitIdx[q]!
        if (v > bestVal || (v === bestVal && v > 0 && idx >= 0 && (bestPrev < 0 || idx < bestPrev))) {
          bestVal = v
          bestPrev = idx
        }
        q -= q & -q
      }
      if (bestPrev >= 0) {
        dp[j] = bestVal + weights[j]!
        prev[j] = bestPrev
      }
      let pos = upperBound(ordered[j]!.endedAtMs)
      const val = dp[j]!
      while (pos > 0 && pos <= m) {
        if (val > bitVal[pos]!) {
          bitVal[pos] = val
          bitIdx[pos] = j
        }
        pos += pos & -pos
      }
    }

    let bestEnd = 0
    for (let i = 1; i < n; i++) {
      if (dp[i]! > dp[bestEnd]!) bestEnd = i
    }

    const chain: RawPerfInterval[] = []
    for (let cur = bestEnd; cur >= 0; cur = prev[cur]!) {
      chain.push(ordered[cur]!)
    }

    const visited = new Set<string>()
    let allPackageRootsWithChildren = depth === 0 && chain.length > 0
    let delegatedSum = 0
    for (const item of chain) {
      criticalSpanIds.add(item.spanId)
      criticalNodeIds.add(item.nodeId)
      const key = item.nodeId.toLowerCase()
      const isPkgWrapper = item.isPackageRoot === true || (depth === 0 && key === 'package')
      if (!visited.has(key)) {
        visited.add(key)
        const kids = childrenByParent.get(key)
        if (kids && kids.length > 0) {
          const childMs = walkChildren(key, kids, depth + 1)
          if (isPkgWrapper) {
            delegatedSum += childMs
          } else {
            allPackageRootsWithChildren = false
          }
        } else {
          allPackageRootsWithChildren = false
        }
      } else {
        allPackageRootsWithChildren = false
      }
    }

    return allPackageRootsWithChildren ? delegatedSum : dp[bestEnd]!
  }

  const criticalPathMs = walk(rootSpans, 0)
  return { criticalPathMs, criticalSpanIds, criticalNodeIds }
}

/** `nodes` are the run's nodes from their first start to their last end, for a run of which only some spans are kept. */
export function computePeakParallelism(spans: readonly RawPerfInterval[], nodes: readonly RawPerfInterval[] = []): number {
  if (spans.length === 0) return 0
  const parentIds = new Set<string>()
  const packages = new Set<string>()
  const childPackages = new Map<string, { start: number; end: number }>()
  for (const s of [...spans, ...nodes]) {
    if (s.parentNodeId) parentIds.add(s.parentNodeId.toLowerCase())
  }
  for (const list of [spans, nodes]) {
    packages.clear()
    for (const s of list) {
      if (!s.isPackageRoot) continue
      const key = s.nodeId.toLowerCase()
      // A second run of the open package is a call of itself.
      if (s.parentNodeId || packages.has(key)) {
        const known = childPackages.get(key)
        childPackages.set(key, { start: Math.min(known?.start ?? s.startedAtMs, s.startedAtMs), end: Math.max(known?.end ?? s.endedAtMs, s.endedAtMs) })
      }
      packages.add(key)
    }
  }
  const calledPackages = [...childPackages.values()]
  // A package that parallel tasks call can be listed under one of them only (a Windows host does not say which task called
  // it), so any calling task counts as waiting while a child package runs.
  const holdsOthers = (s: RawPerfInterval) => parentIds.has(s.nodeId.toLowerCase())
    || s.callsPackage === true && calledPackages.some(p => p.start <= s.endedAtMs && p.end >= s.startedAtMs)
  const innermost = spans.filter(s => !holdsOthers(s))
  let leaves = innermost.filter(s => !s.isContainer)
  // Nothing but containers: the innermost ones count, not everything that holds them.
  if (leaves.length === 0) leaves = innermost
  if (leaves.length === 0) leaves = [...spans]

  const events: { readonly time: number; readonly delta: number }[] = []
  for (const s of leaves) {
    if (s.endedAtMs <= s.startedAtMs) continue
    events.push({ time: s.startedAtMs, delta: 1 })
    events.push({ time: s.endedAtMs, delta: -1 })
  }
  if (events.length === 0) return leaves.length > 0 ? 1 : 0

  events.sort((a, b) => a.time - b.time || a.delta - b.delta)
  let current = 0
  let peak = 0
  for (const ev of events) {
    current += ev.delta
    if (current > peak) peak = current
  }
  return Math.max(1, peak)
}

const GUID_PATTERN = /^\{?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\}?$/

function putHeatKey(
  target: Record<string, SsisNodeHeatMetric>,
  metric: SsisNodeHeatMetric,
  key: string,
  overwrite: boolean
): void {
  if (overwrite || !Object.hasOwn(target, key)) target[key] = metric
}

/**
 * Indexes a single raw identifier directly into the heat-map record without allocating intermediate
 * Sets or arrays (hot path shared with live local execution event batches).
 */
function indexHeatKey(
  target: Record<string, SsisNodeHeatMetric>,
  metric: SsisNodeHeatMetric,
  raw: string | null | undefined,
  overwrite: boolean
): void {
  if (!raw) return
  const trimmed = raw.trim()
  const len = trimmed.length
  if (len === 0) return

  const lower = trimmed.toLowerCase()
  putHeatKey(target, metric, trimmed, overwrite)
  if (lower !== trimmed) putHeatKey(target, metric, lower, overwrite)

  // Strip leading/trailing backslashes once without regex allocation.
  const first = lower.charCodeAt(0)
  const last = lower.charCodeAt(len - 1)
  if (first === 92 || last === 92) {
    let start = 0
    let end = len
    while (start < end && lower.charCodeAt(start) === 92) start++
    while (end > start && lower.charCodeAt(end - 1) === 92) end--
    if (start < end && (start > 0 || end < len)) {
      const strippedLower = lower.slice(start, end)
      putHeatKey(target, metric, strippedLower, overwrite)
      if (lower !== trimmed) {
        const strippedOrig = trimmed.slice(start, end)
        if (strippedOrig !== strippedLower) putHeatKey(target, metric, strippedOrig, overwrite)
      }
    }
    return
  }

  // Only run GUID regex when length is 36/38 or braced; add only the complementary bare/braced lowercase alias.
  if (len === 36 || (len === 38 && first === 123)) {
    const match = GUID_PATTERN.exec(lower)
    if (match) {
      const bare = match[1]!
      putHeatKey(target, metric, len === 38 ? bare : `{${bare}}`, overwrite)
    }
  }
}

/** The nodes that ran in a child package. Their names, and in a copied package their ids, can equal the open package's. */
export function childPackageNodes(metrics: readonly SsisPerfNodeMetricView[]): ReadonlySet<string> {
  const inside = new Set<string>()
  if (!metrics.some(m => m.kind === 'Package' && m.parentNodeId)) return inside
  const byId = new Map(metrics.map(m => [m.nodeId.toLowerCase(), m]))
  for (const m of metrics) {
    let at: SsisPerfNodeMetricView | undefined = m
    for (let depth = 0; at && depth <= ssisPerfLimits.maxNesting; depth++) {
      if (at.kind === 'Package' && at.parentNodeId) { inside.add(m.nodeId.toLowerCase()); break }
      at = at.parentNodeId ? byId.get(at.parentNodeId.toLowerCase()) : undefined
    }
  }
  return inside
}

/** Puts the open package's own nodes first, so that a lookup by a shared name or id finds them and not a child package's. */
function ownNodesFirst(metrics: readonly SsisPerfNodeMetricView[]): readonly SsisPerfNodeMetricView[] {
  const inside = childPackageNodes(metrics)
  if (inside.size === 0) return metrics
  const isInside = (m: SsisPerfNodeMetricView) => inside.has(m.nodeId.toLowerCase())
  return [...metrics.filter(m => !isInside(m)), ...metrics.filter(isInside)]
}

export function buildHeatMapRecord(metrics: readonly SsisPerfNodeMetricView[]): Readonly<Record<string, SsisNodeHeatMetric>> {
  const map: Record<string, SsisNodeHeatMetric> = {}
  const inside = childPackageNodes(metrics)
  const isInside = (m: SsisPerfNodeMetricView) => inside.size > 0 && inside.has(m.nodeId.toLowerCase())
  const len = metrics.length
  const heats = new Array<SsisNodeHeatMetric>(len)
  for (let i = 0; i < len; i++) {
    const m = metrics[i]!
    heats[i] = {
      nodeId: m.matchedNodeId ?? m.nodeId,
      durationMs: m.totalDurationMs,
      durationShare: m.durationShare,
      intensity: m.heatIntensity,
      heatTier: m.heatTier,
      isCriticalPath: m.isCriticalPath,
      executionCount: m.executionCount,
      status: m.status,
      baselineDurationMs: m.baselineDurationMs ?? null,
      deltaMs: m.deltaMs ?? null,
      deltaPercent: m.deltaPercent ?? null,
      regressionSeverity: m.regressionSeverity,
      rowsProcessed: m.rowsProcessed ?? null,
      rowsPerSec: m.rowsPerSec ?? null
    }
  }

  // Pass 1: High-specificity Control Flow IDs, GUIDs (bare + braced), and normalized refId paths.
  for (let i = 0; i < len; i++) {
    const m = metrics[i]!
    if (m.surface === 'dataFlow' || isInside(m)) continue
    const heat = heats[i]!
    indexHeatKey(map, heat, m.matchedNodeId, true)
    if (m.nodeId !== m.matchedNodeId) indexHeatKey(map, heat, m.nodeId, true)
    indexHeatKey(map, heat, m.executablePath, true)
  }

  // The canvas shows the open package, so a child package's nodes only take the ids that are left, never a path or a name.
  for (let i = 0; i < len; i++) {
    const m = metrics[i]!
    if (m.surface === 'dataFlow' || !isInside(m)) continue
    indexHeatKey(map, heats[i]!, m.nodeId, false)
    indexHeatKey(map, heats[i]!, m.matchedNodeId, false)
  }

  // Pass 2: Data Flow scoped nodeIds (`taskId::componentName`) without overwriting Control Flow keys.
  for (let i = 0; i < len; i++) {
    const m = metrics[i]!
    if (m.surface !== 'dataFlow') continue
    const heat = heats[i]!
    indexHeatKey(map, heat, m.nodeId, false)
    indexHeatKey(map, heat, m.executablePath, false)
  }

  // Pass 3: Lower-specificity bare names (`executableName`, Data Flow `matchedNodeId`) only if not already claimed.
  for (let i = 0; i < len; i++) {
    const m = metrics[i]!
    if (isInside(m)) continue
    const heat = heats[i]!
    if (m.surface === 'dataFlow') {
      if (m.matchedNodeId !== m.nodeId) indexHeatKey(map, heat, m.matchedNodeId, false)
      indexHeatKey(map, heat, m.executableName, false)
    } else {
      indexHeatKey(map, heat, m.executableName, false)
    }
  }

  return map
}

export function buildSsisDbPerfSnapshot(
  packageId: string,
  loaded: SsisPerfLoadRunView,
  meta?: { readonly connectionId?: string; readonly serverLabel?: string }
): SsisPerfSnapshot {
  return {
    source: 'ssisdb',
    isLive: false,
    packageId,
    executionId: loaded.executionId,
    ...(meta?.connectionId ? { connectionId: meta.connectionId } : {}),
    ...(meta?.serverLabel ? { serverLabel: meta.serverLabel } : {}),
    folder: loaded.folder,
    project: loaded.project,
    packageName: loaded.package,
    status: loaded.statusLabel.toLowerCase(),
    statusLabel: loaded.statusLabel,
    capturedAt: loaded.ended ?? loaded.started ?? new Date().toISOString(),
    totalDurationMs: loaded.totalDurationMs,
    criticalPathMs: loaded.criticalPathMs,
    peakParallelism: loaded.peakParallelism,
    totalRowsProcessed: loaded.totalRowsProcessed,
    spansTruncated: loaded.spansTruncated,
    totalSpanCount: loaded.spans.length,
    matchedNodeCount: loaded.matchedNodeCount,
    unmatchedNodeCount: loaded.unmatchedNodeCount,
    warnings: loaded.warnings,
    spans: loaded.spans,
    nodeMetrics: loaded.nodeMetrics,
    dataFlowPaths: loaded.dataFlowPaths,
    heatMapByNodeId: buildHeatMapRecord(loaded.nodeMetrics)
  }
}

export function buildLocalPerfSnapshot(input: {
  readonly packageId: string
  readonly packageName: string
  readonly runId: string
  readonly status: 'succeeded' | 'failed' | 'cancelled'
  readonly elapsedMs: number
  readonly spans: readonly SsisExecutionSpan[]
  readonly nodeStats: readonly SsisNodePerfStat[]
  readonly spansTruncated: boolean
  readonly totalSpanCount: number
  readonly pathRowCounts?: Readonly<Record<string, SsisPathRowCountUpdate>>
  /** The run ended without its host's totals, so `nodeStats` adds up only the spans seen live. */
  readonly partialTotals?: boolean
}): SsisPerfSnapshot {
  const isContainerKind = (kind: string) =>
    kind === 'Package' || kind === 'Sequence' || kind === 'ForLoop' || kind === 'ForEachLoop'

  // Defensively resolve parentNodeId references that hold executablePath (refId) or executableId
  // to their parent's canonical nodeId so local Gantt nesting & critical-path recursion stay intact.
  const aliasToNodeId = new Map<string, string>()
  const registerAlias = (raw: string | null | undefined, canonical: string) => {
    if (!raw) return
    const trimmed = raw.trim().toLowerCase()
    if (trimmed && !aliasToNodeId.has(trimmed)) aliasToNodeId.set(trimmed, canonical)
    const stripped = trimmed.replace(/^\\+|\\+$/g, '')
    if (stripped && !aliasToNodeId.has(stripped)) aliasToNodeId.set(stripped, canonical)
  }
  // Ids go first: a copied package repeats the executable ids of the package that calls it, but never its node ids.
  for (const n of [...input.nodeStats, ...input.spans]) registerAlias(n.nodeId, n.nodeId)
  for (const n of input.nodeStats) {
    registerAlias(n.executableId, n.nodeId)
    registerAlias(n.executablePath, n.nodeId)
  }
  for (const s of input.spans) {
    registerAlias(s.executableId, s.nodeId)
    registerAlias(s.executablePath, s.nodeId)
  }
  const resolveParentId = (parent: string | null | undefined, selfId: string): string | null => {
    if (!parent) return null
    const trimmed = parent.trim()
    if (!trimmed) return null
    const key = trimmed.toLowerCase()
    const stripped = key.replace(/^\\+|\\+$/g, '')
    const resolved = aliasToNodeId.get(key) ?? aliasToNodeId.get(stripped) ?? trimmed
    return resolved.toLowerCase() === selfId.toLowerCase() ? null : resolved
  }

  const nodeStats = breakParentLoops(input.nodeStats.map(n => ({ ...n, parentNodeId: resolveParentId(n.parentNodeId, n.nodeId) })))

  const rawIntervals: RawPerfInterval[] = input.spans.map(s => ({
    spanId: s.spanId,
    nodeId: s.nodeId,
    parentNodeId: resolveParentId(s.parentNodeId, s.nodeId),
    startedAtMs: s.startedAtMs,
    endedAtMs: s.endedAtMs,
    durationMs: s.durationMs,
    isContainer: isContainerKind(s.kind),
    isPackageRoot: s.kind === 'Package',
    callsPackage: s.kind === 'ExecutePackage'
  }))

  // The spans kept of a long run are the first that ended, so its containers, which end last, are not among them. Each node
  // without a span stands in with its exact start and end, or the path would be the longest chain of the first few tasks.
  const keptNodes = new Set(rawIntervals.map(s => s.nodeId.toLowerCase()))
  const unkept = input.spansTruncated ? nodeStats.filter(n => !keptNodes.has(n.nodeId.toLowerCase())) : []
  const standIns = (nodes: typeof nodeStats): RawPerfInterval[] => nodes.map(n => ({
    spanId: `${n.nodeId}#all`,
    nodeId: n.nodeId,
    parentNodeId: n.parentNodeId,
    startedAtMs: n.minStartMs,
    endedAtMs: n.maxEndMs,
    durationMs: n.maxEndMs - n.minStartMs,
    isContainer: isContainerKind(n.kind),
    isPackageRoot: n.kind === 'Package',
    callsPackage: n.kind === 'ExecutePackage'
  }))
  const critical = computeCriticalPath([...rawIntervals, ...standIns(unkept)])
  // Between the first start and the last end of a node that ran many times it did not run all along.
  const peakParallelism = computePeakParallelism([...rawIntervals, ...standIns(unkept.filter(n => n.executionCount === 1))], standIns(nodeStats))

  const maxSpanEnd = rawIntervals.reduce((acc, s) => Math.max(acc, s.endedAtMs), 0)
  const totalDurationMs = Math.max(input.elapsedMs, maxSpanEnd)

  const leafDurations = input.nodeStats
    .filter(n => n.kind !== 'Package')
    .map(n => n.totalDurationMs)
  const maxNodeDuration = leafDurations.length > 0
    ? Math.max(1, ...leafDurations)
    : Math.max(1, totalDurationMs)

  const spansOut: SsisPerfSpanView[] = input.spans.map(s => ({
    spanId: s.spanId,
    nodeId: s.nodeId,
    parentNodeId: resolveParentId(s.parentNodeId, s.nodeId),
    matchedNodeId: s.executableId ?? s.nodeId,
    surface: 'controlFlow',
    dataFlowTaskId: null,
    executableName: s.executableName,
    executablePath: s.executablePath ?? null,
    kind: s.kind,
    status: s.status,
    startedAtMs: s.startedAtMs,
    endedAtMs: s.endedAtMs,
    durationMs: s.durationMs,
    executionCount: 1,
    isCriticalPath: critical.criticalSpanIds.has(s.spanId),
    baselineDurationMs: null,
    deltaMs: null,
    deltaPercent: null,
    regressionSeverity: 'none',
    rowsProcessed: s.rowsProcessed ?? null,
    rowsPerSec: s.rowsPerSec ?? null,
    ...(s.hostOrigin ? { hostOrigin: s.hostOrigin } : {})
  }))

  let totalRowsProcessed = 0
  const nodeMetrics: SsisPerfNodeMetricView[] = nodeStats.map(n => {
    const isCrit = critical.criticalNodeIds.has(n.nodeId)
    const { intensity, heatTier } = computeHeatScore(n.totalDurationMs, maxNodeDuration, n.status, isCrit)
    const durationShare = totalDurationMs > 0
      ? Math.max(0, Math.min(1, Math.round((n.totalDurationMs / totalDurationMs) * 10_000) / 10_000))
      : 0
    if (n.rowsProcessed && n.rowsProcessed > 0) {
      totalRowsProcessed += n.rowsProcessed
    }
    return {
      nodeId: n.nodeId,
      matchedNodeId: n.executableId ?? n.nodeId,
      parentNodeId: n.parentNodeId,
      surface: 'controlFlow',
      dataFlowTaskId: null,
      executableName: n.executableName,
      executablePath: n.executablePath ?? null,
      kind: n.kind,
      status: n.status,
      minStartMs: n.minStartMs,
      maxEndMs: n.maxEndMs,
      totalDurationMs: n.totalDurationMs,
      executionCount: n.executionCount,
      heatIntensity: intensity,
      heatTier,
      durationShare,
      isCriticalPath: isCrit,
      baselineDurationMs: null,
      deltaMs: null,
      deltaPercent: null,
      regressionSeverity: 'none',
      rowsProcessed: n.rowsProcessed ?? null,
      rowsPerSec: n.rowsPerSec ?? null,
      ...(n.hostOrigin ? { hostOrigin: n.hostOrigin } : {})
    }
  })

  // Derive Data Flow path stats & component metrics from live pathRowCounts when present.
  const dataFlowPaths: SsisPerfDataFlowPathView[] = []
  if (input.pathRowCounts) {
    const dataFlowTasks = input.nodeStats.filter(n => n.kind.toLowerCase() === 'dataflow')
    const defaultDataFlowTask = dataFlowTasks.length === 1 ? dataFlowTasks[0] : null
    const findDataFlowTaskForPath = (rc: SsisPathRowCountUpdate): SsisNodePerfStat | null => {
      if (dataFlowTasks.length === 0) return null
      const candidates = [rc.pathId, rc.pathName, rc.sourceName, rc.destName]
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .map(v => v.toLowerCase())
      for (const task of dataFlowTasks) {
        const pathPrefix = task.executablePath?.toLowerCase()
        const taskName = task.executableName.toLowerCase()
        if (pathPrefix && candidates.some(c => c.startsWith(`${pathPrefix}\\`))) return task
        if (taskName && candidates.some(c => c.includes(`\\${taskName}\\`))) return task
      }
      return defaultDataFlowTask ?? dataFlowTasks[0] ?? null
    }

    const seenPathKeys = new Set<string>()
    const compInfo = new Map<string, { compName: string; rows: number; task: SsisNodePerfStat | null }>()
    const taskMaxRows = new Map<string, number>()
    let unmatchedMaxRows = 0
    for (const rc of Object.values(input.pathRowCounts)) {
      const pKey = `${rc.pathId ?? rc.pathName ?? ''}|${rc.sourceName ?? ''}|${rc.destName ?? ''}`
      if (seenPathKeys.has(pKey)) continue
      seenPathKeys.add(pKey)
      const matchedTask = findDataFlowTaskForPath(rc)
      if (rc.rows > 0) {
        if (matchedTask) {
          const tKey = matchedTask.nodeId.toLowerCase()
          taskMaxRows.set(tKey, Math.max(taskMaxRows.get(tKey) ?? 0, rc.rows))
        } else {
          unmatchedMaxRows = Math.max(unmatchedMaxRows, rc.rows)
        }
      }
      if (rc.sourceName && rc.destName) {
        dataFlowPaths.push({
          taskName: matchedTask?.executableName ?? input.packageName,
          matchedTaskId: matchedTask?.nodeId ?? null,
          pathName: rc.pathName ?? rc.pathId ?? `${rc.sourceName} -> ${rc.destName}`,
          sourceComponent: rc.sourceName,
          destinationComponent: rc.destName,
          rowsSent: rc.rows,
          buffers: 0
        })
      }
      const taskKey = matchedTask?.nodeId.toLowerCase() ?? ''
      if (rc.sourceName) {
        const cKey = `${taskKey}\0${rc.sourceName.toLowerCase()}`
        const prev = compInfo.get(cKey)
        compInfo.set(cKey, { compName: rc.sourceName, rows: Math.max(prev?.rows ?? 0, rc.rows), task: prev?.task ?? matchedTask })
      }
      if (rc.destName) {
        const cKey = `${taskKey}\0${rc.destName.toLowerCase()}`
        const prev = compInfo.get(cKey)
        compInfo.set(cKey, { compName: rc.destName, rows: Math.max(prev?.rows ?? 0, rc.rows), task: prev?.task ?? matchedTask })
      }
    }
    if (compInfo.size > 0) {
      const maxCompRows = Math.max(1, ...[...compInfo.values()].map(v => v.rows))
      let sumTaskRows = unmatchedMaxRows
      for (const rows of taskMaxRows.values()) sumTaskRows += rows
      if (totalRowsProcessed === 0) totalRowsProcessed = sumTaskRows > 0 ? sumTaskRows : maxCompRows
      for (const { compName, rows, task } of compInfo.values()) {
        const compDurationMs = task && task.totalDurationMs > 0 ? task.totalDurationMs : totalDurationMs
        const compMinStart = task ? task.minStartMs : 0
        const compMaxEnd = task ? task.maxEndMs : totalDurationMs
        const rps = compDurationMs > 0 ? Math.round((rows * 1000 / compDurationMs) * 100) / 100 : null
        const { intensity, heatTier } = computeHeatScore(rows, maxCompRows, task?.status ?? input.status, false)
        const scopedNodeId = task ? `${task.nodeId}::${compName}` : compName
        nodeMetrics.push({
          nodeId: scopedNodeId,
          matchedNodeId: compName,
          parentNodeId: task?.nodeId ?? null,
          surface: 'dataFlow',
          dataFlowTaskId: task?.nodeId ?? null,
          executableName: compName,
          executablePath: null,
          kind: 'DataFlowComponent',
          status: task?.status ?? input.status,
          minStartMs: compMinStart,
          maxEndMs: compMaxEnd,
          totalDurationMs: compDurationMs,
          executionCount: task?.executionCount ?? 1,
          heatIntensity: intensity,
          heatTier,
          durationShare: maxCompRows > 0 ? Math.round((rows / maxCompRows) * 10_000) / 10_000 : 0,
          isCriticalPath: false,
          baselineDurationMs: null,
          deltaMs: null,
          deltaPercent: null,
          regressionSeverity: 'none',
          rowsProcessed: rows,
          rowsPerSec: rps
        })
      }
    }
  }

  const warnings: string[] = []
  if (input.partialTotals) {
    if (input.spansTruncated || input.nodeStats.some(n => n.executionCount > 1)) {
      warnings.push(`This run ended before its totals arrived. Counts and durations are partial, for only ${input.nodeStats.reduce((runs, n) => runs + n.executionCount, 0).toLocaleString()} task runs.`)
    }
  } else if (input.spansTruncated) {
    warnings.push(`First ${ssisPerfLimits.maxSpans.toLocaleString()} of ${input.totalSpanCount.toLocaleString()} spans shown. Counts and durations are exact; Peak Parallelism covers only the spans shown.`)
  }

  return {
    source: 'local',
    isLive: false,
    packageId: input.packageId,
    runId: input.runId,
    packageName: input.packageName,
    status: input.status,
    statusLabel: ssisRunStatusLabels[input.status],
    capturedAt: new Date().toISOString(),
    totalDurationMs,
    criticalPathMs: critical.criticalPathMs,
    peakParallelism,
    totalRowsProcessed,
    spansTruncated: input.spansTruncated,
    totalSpanCount: input.totalSpanCount,
    matchedNodeCount: input.nodeStats.length,
    unmatchedNodeCount: 0,
    warnings,
    spans: spansOut,
    nodeMetrics: ownNodesFirst(nodeMetrics),
    dataFlowPaths,
    heatMapByNodeId: buildHeatMapRecord(nodeMetrics)
  }
}

export interface SsisLivePerfSpanInput {
  readonly spanId: string
  readonly nodeId: string
  readonly parentNodeId?: string | null
  readonly executableId?: string | null
  readonly executableName: string
  readonly executablePath?: string | null
  readonly kind: string
  readonly status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'
  readonly startedAtMs: number
  readonly endedAtMs?: number | null
  readonly durationMs?: number | null
  readonly iterationIndex: number
  readonly rowsProcessed?: number | null
  readonly hostOrigin?: string | null
}

/** The runs of a node that a full live view no longer shows. */
export interface SsisLivePerfHiddenRuns {
  readonly count: number
  readonly durationMs: number
  readonly firstStartMs: number
  readonly lastEndMs: number
  readonly failed: boolean
}

export interface SsisLiveNodeStatusInput {
  readonly nodeId: string
  readonly parentNodeId?: string | null
  readonly executableId?: string | null
  readonly executableName: string
  readonly executablePath?: string | null
  readonly kind?: string
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled'
  readonly startedAtMs?: number
  readonly endedAtMs?: number
  readonly durationMs?: number
  readonly rowsProcessed?: number
  readonly hostOrigin?: string | null
}

export interface BuildLiveLocalPerfSnapshotInput {
  readonly packageId: string
  readonly packageName: string
  readonly runId: string
  readonly status: 'starting' | 'paused' | 'running'
  readonly startedAtMs: number
  readonly nowMs?: number
  readonly spans?: readonly SsisLivePerfSpanInput[]
  /** By lowercase node id; they count in the figures of a node that has a span. */
  readonly hiddenRuns?: ReadonlyMap<string, SsisLivePerfHiddenRuns>
  readonly nodeStatuses?: readonly SsisLiveNodeStatusInput[]
  readonly spansTruncated?: boolean
  readonly totalSpanCount?: number
  readonly pathRowCounts?: Readonly<Record<string, SsisPathRowCountUpdate>>
}

function isPerfContainerKind(kind: string): boolean {
  return kind === 'Package' || kind === 'Sequence' || kind === 'ForLoop' || kind === 'ForEachLoop'
}

function computePerfRowsPerSec(rows: number | null | undefined, durationMs: number): number | null {
  if (rows === null || rows === undefined || !Number.isFinite(rows) || rows <= 0 || durationMs <= 0) return null
  return Math.round(((rows * 1000) / durationMs) * 100) / 100
}

function deriveParentPathFromRefId(refId: string | null | undefined): string | null {
  if (!refId) return null
  const trimmed = refId.trim().replace(/^\\+|\\+$/g, '')
  const idx = trimmed.lastIndexOf('\\')
  if (idx <= 0) return null
  return trimmed.slice(0, idx)
}

export function buildLiveLocalPerfSnapshot(input: BuildLiveLocalPerfSnapshotInput): SsisPerfSnapshot {
  const nowMs = input.nowMs ?? Date.now()
  const nowElapsedMs = Math.max(0, Math.round(nowMs - input.startedAtMs))

  const combinedSpans: SsisLivePerfSpanInput[] = input.spans ? [...input.spans] : []
  if (input.nodeStatuses && input.nodeStatuses.length > 0) {
    const coveredNodes = new Set(combinedSpans.map(s => s.nodeId.toLowerCase()))
    for (const ns of input.nodeStatuses) {
      if (ns.status === 'pending' || ns.status === 'skipped') continue
      const key = ns.nodeId.toLowerCase()
      if (coveredNodes.has(key)) continue
      coveredNodes.add(key)
      const start = ns.startedAtMs !== undefined ? Math.max(0, Math.round(ns.startedAtMs)) : 0
      const end = ns.status === 'running'
        ? null
        : (ns.endedAtMs !== undefined
          ? Math.max(start, Math.round(ns.endedAtMs))
          : ns.durationMs !== undefined
            ? start + Math.max(0, Math.round(ns.durationMs))
            : Math.max(start, nowElapsedMs))
      combinedSpans.push({
        spanId: `${ns.nodeId}#1`,
        nodeId: ns.nodeId,
        parentNodeId: ns.parentNodeId ?? null,
        executableId: ns.executableId ?? null,
        executableName: ns.executableName,
        executablePath: ns.executablePath ?? null,
        kind: ns.kind ?? 'Task',
        status: ns.status,
        startedAtMs: start,
        endedAtMs: end,
        durationMs: ns.durationMs ?? null,
        iterationIndex: 1,
        rowsProcessed: ns.rowsProcessed ?? null,
        ...(ns.hostOrigin ? { hostOrigin: ns.hostOrigin } : {})
      })
    }
  }

  const totalSpanCount = Math.max(input.totalSpanCount ?? combinedSpans.length, combinedSpans.length)
  const spansTruncated = input.spansTruncated === true || combinedSpans.length > ssisPerfLimits.maxSpans
  const boundedSpans = combinedSpans.length > ssisPerfLimits.maxSpans
    ? combinedSpans.slice(0, ssisPerfLimits.maxSpans)
    : combinedSpans

  // Build alias map so parentNodeId or derived refId parent segments resolve to canonical nodeId.
  const aliasToNodeId = new Map<string, string>()
  const registerAlias = (raw: string | null | undefined, canonical: string) => {
    if (!raw) return
    const trimmed = raw.trim().toLowerCase()
    if (trimmed && !aliasToNodeId.has(trimmed)) aliasToNodeId.set(trimmed, canonical)
    const stripped = trimmed.replace(/^\\+|\\+$/g, '')
    if (stripped && !aliasToNodeId.has(stripped)) aliasToNodeId.set(stripped, canonical)
  }
  // Ids go first: a copied package repeats the executable ids of the package that calls it, but never its node ids.
  for (const s of boundedSpans) registerAlias(s.nodeId, s.nodeId)
  for (const s of boundedSpans) {
    registerAlias(s.executableId, s.nodeId)
    registerAlias(s.executablePath, s.nodeId)
  }

  const resolveParentId = (
    explicitParent: string | null | undefined,
    executablePath: string | null | undefined,
    selfId: string
  ): string | null => {
    const selfKey = selfId.toLowerCase()
    if (explicitParent) {
      const trimmed = explicitParent.trim()
      if (trimmed) {
        const key = trimmed.toLowerCase()
        const stripped = key.replace(/^\\+|\\+$/g, '')
        const resolved = aliasToNodeId.get(key) ?? aliasToNodeId.get(stripped) ?? trimmed
        if (resolved.toLowerCase() !== selfKey) return resolved
      }
    }
    const derived = deriveParentPathFromRefId(executablePath)
    if (derived) {
      const key = derived.toLowerCase()
      const resolved = aliasToNodeId.get(key)
      if (resolved && resolved.toLowerCase() !== selfKey) return resolved
    }
    return null
  }

  // First pass: resolve parent links and find maximum observed end/start timestamp.
  let maxObservedMs = 0
  const resolvedParents = new Map<string, string | null>()
  const parentNodeKeys = new Set<string>()
  for (const s of boundedSpans) {
    const parentId = resolveParentId(s.parentNodeId, s.executablePath, s.nodeId)
    resolvedParents.set(s.spanId, parentId)
    if (parentId) parentNodeKeys.add(parentId.toLowerCase())
    const start = Math.max(0, Math.round(s.startedAtMs))
    if (start > maxObservedMs) maxObservedMs = start
    if (s.status !== 'running') {
      const end = s.endedAtMs !== undefined && s.endedAtMs !== null
        ? Math.max(start, Math.round(s.endedAtMs))
        : start + Math.max(0, Math.round(s.durationMs ?? 0))
      if (end > maxObservedMs) maxObservedMs = end
    }
  }

  const totalDurationMs = Math.max(nowElapsedMs, maxObservedMs)

  // Materialize live intervals with growing ends for every actively running span.
  interface NormalizedLiveSpan {
    readonly spanId: string
    readonly nodeId: string
    readonly parentNodeId: string | null
    readonly executableId: string | null
    readonly executableName: string
    readonly executablePath: string | null
    readonly kind: string
    readonly status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'
    readonly startedAtMs: number
    readonly endedAtMs: number
    readonly durationMs: number
    readonly rowsProcessed: number | null
    readonly hostOrigin: string | null
  }

  const normalizedSpans: NormalizedLiveSpan[] = boundedSpans.map(s => {
    const start = Math.max(0, Math.round(s.startedAtMs))
    const isRunning = s.status === 'running'
    const end = isRunning
      ? Math.max(start, totalDurationMs)
      : (s.endedAtMs !== undefined && s.endedAtMs !== null
        ? Math.max(start, Math.round(s.endedAtMs))
        : start + Math.max(0, Math.round(s.durationMs ?? 0)))
    const dur = isRunning
      ? Math.max(0, end - start)
      : (s.durationMs !== undefined && s.durationMs !== null
        ? Math.max(0, Math.round(s.durationMs))
        : Math.max(0, end - start))
    const normalizedPath = s.executablePath?.trim().replace(/^\\+|\\+$/g, '').toLowerCase()
    const inferredKind = normalizedPath === 'package'
      ? 'Package'
      : ((!s.kind || s.kind === 'Task' || s.kind === 'Unknown') && parentNodeKeys.has(s.nodeId.toLowerCase()))
        ? 'Sequence'
        : (s.kind || 'Task')
    return {
      spanId: s.spanId,
      nodeId: s.nodeId,
      parentNodeId: resolvedParents.get(s.spanId) ?? null,
      executableId: s.executableId ?? null,
      executableName: s.executableName,
      executablePath: s.executablePath ?? null,
      kind: inferredKind,
      status: s.status,
      startedAtMs: start,
      endedAtMs: end,
      durationMs: dur,
      rowsProcessed: s.rowsProcessed !== undefined && s.rowsProcessed !== null && s.rowsProcessed > 0 ? s.rowsProcessed : null,
      hostOrigin: s.hostOrigin ?? null
    }
  })

  const rawIntervals: RawPerfInterval[] = normalizedSpans.map(s => ({
    spanId: s.spanId,
    nodeId: s.nodeId,
    parentNodeId: s.parentNodeId,
    startedAtMs: s.startedAtMs,
    endedAtMs: s.endedAtMs,
    durationMs: s.durationMs,
    isContainer: isPerfContainerKind(s.kind),
    isPackageRoot: s.kind === 'Package'
  }))

  const critical = computeCriticalPath(rawIntervals)
  const parallelismIntervals: RawPerfInterval[] = normalizedSpans.map(s => ({
    spanId: s.spanId,
    nodeId: s.nodeId,
    parentNodeId: s.parentNodeId,
    startedAtMs: s.startedAtMs,
    endedAtMs: s.status === 'running' ? Math.max(s.endedAtMs, totalDurationMs) + 1 : s.endedAtMs,
    durationMs: s.status === 'running' ? Math.max(1, s.durationMs) : s.durationMs,
    isContainer: isPerfContainerKind(s.kind),
    isPackageRoot: s.kind === 'Package',
    callsPackage: s.kind === 'ExecutePackage'
  }))
  const peakParallelism = computePeakParallelism(parallelismIntervals)

  // Aggregate per-node stats across live and completed spans.
  interface LiveNodeAgg {
    readonly nodeId: string
    readonly matchedNodeId: string
    parentNodeId: string | null
    readonly executableName: string
    readonly executablePath: string | null
    kind: string
    status: string
    minStartMs: number
    maxEndMs: number
    totalDurationMs: number
    executionCount: number
    rowsProcessed: number
    hasRunningSpan: boolean
    hasFailedSpan: boolean
    hostOrigin: string | null
  }

  const nodeAggMap = new Map<string, LiveNodeAgg>()
  for (const s of normalizedSpans) {
    const key = s.nodeId.toLowerCase()
    const existing = nodeAggMap.get(key)
    if (!existing) {
      nodeAggMap.set(key, {
        nodeId: s.nodeId,
        matchedNodeId: s.executableId ?? s.nodeId,
        parentNodeId: s.parentNodeId,
        executableName: s.executableName,
        executablePath: s.executablePath,
        kind: s.kind,
        status: s.status,
        minStartMs: s.startedAtMs,
        maxEndMs: s.endedAtMs,
        totalDurationMs: s.durationMs,
        executionCount: 1,
        rowsProcessed: s.rowsProcessed ?? 0,
        hasRunningSpan: s.status === 'running',
        hasFailedSpan: s.status === 'failed',
        hostOrigin: s.hostOrigin
      })
    } else {
      if (s.startedAtMs < existing.minStartMs) existing.minStartMs = s.startedAtMs
      if (s.endedAtMs > existing.maxEndMs) existing.maxEndMs = s.endedAtMs
      existing.totalDurationMs += s.durationMs
      existing.executionCount += 1
      if (s.rowsProcessed) existing.rowsProcessed += s.rowsProcessed
      if (s.status === 'running') existing.hasRunningSpan = true
      if (s.status === 'failed') existing.hasFailedSpan = true
      if (s.hostOrigin && (!existing.hostOrigin || s.hostOrigin.startsWith('Remote:'))) existing.hostOrigin = s.hostOrigin
      if (!existing.parentNodeId && s.parentNodeId) existing.parentNodeId = s.parentNodeId
      if (existing.kind === 'Task' && s.kind !== 'Task') existing.kind = s.kind
      existing.status = existing.hasRunningSpan
        ? 'running'
        : existing.hasFailedSpan
          ? 'failed'
          : s.status
    }
  }

  for (const [key, hidden] of input.hiddenRuns ?? []) {
    const agg = nodeAggMap.get(key)
    if (!agg) continue
    agg.executionCount += hidden.count
    agg.totalDurationMs += hidden.durationMs
    agg.minStartMs = Math.min(agg.minStartMs, hidden.firstStartMs)
    agg.maxEndMs = Math.max(agg.maxEndMs, hidden.lastEndMs)
    if (hidden.failed && !agg.hasRunningSpan) agg.status = 'failed'
  }

  // Derive Data Flow paths and associate live pathRowCounts with Data Flow tasks & components.
  const dataFlowPaths: SsisPerfDataFlowPathView[] = []
  const dataFlowComponentMetrics: SsisPerfNodeMetricView[] = []
  let totalRowsFromDataFlow = 0

  if (input.pathRowCounts && Object.keys(input.pathRowCounts).length > 0) {
    const allAggs = [...nodeAggMap.values()]
    const dataFlowTasks = allAggs.filter(n => n.kind.toLowerCase() === 'dataflow')
    const defaultDataFlowTask = dataFlowTasks.length === 1 ? dataFlowTasks[0]! : null

    const findDataFlowTaskForPath = (rc: SsisPathRowCountUpdate): LiveNodeAgg | null => {
      if (dataFlowTasks.length === 0) return null
      const candidates = [rc.pathId, rc.pathName, rc.sourceName, rc.destName]
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .map(v => v.toLowerCase())
      for (const task of dataFlowTasks) {
        const pathPrefix = task.executablePath?.toLowerCase()
        const taskName = task.executableName.toLowerCase()
        if (pathPrefix && candidates.some(c => c.startsWith(`${pathPrefix}\\`))) return task
        if (taskName && candidates.some(c => c.includes(`\\${taskName}\\`))) return task
      }
      return defaultDataFlowTask ?? dataFlowTasks[0] ?? null
    }

    const seenPathKeys = new Set<string>()
    const compInfo = new Map<string, { compName: string; rows: number; task: LiveNodeAgg | null }>()
    const taskMaxRows = new Map<string, number>()
    let unmatchedMaxRows = 0

    for (const rc of Object.values(input.pathRowCounts)) {
      const pKey = `${rc.pathId ?? rc.pathName ?? ''}|${rc.sourceName ?? ''}|${rc.destName ?? ''}`
      if (seenPathKeys.has(pKey)) continue
      seenPathKeys.add(pKey)
      const matchedTask = findDataFlowTaskForPath(rc)
      if (rc.rows > 0) {
        if (matchedTask) {
          const tKey = matchedTask.nodeId.toLowerCase()
          taskMaxRows.set(tKey, Math.max(taskMaxRows.get(tKey) ?? 0, rc.rows))
        } else {
          unmatchedMaxRows = Math.max(unmatchedMaxRows, rc.rows)
        }
      }
      if (rc.sourceName && rc.destName) {
        dataFlowPaths.push({
          taskName: matchedTask?.executableName ?? input.packageName,
          matchedTaskId: matchedTask?.nodeId ?? null,
          pathName: rc.pathName ?? rc.pathId ?? `${rc.sourceName} -> ${rc.destName}`,
          sourceComponent: rc.sourceName,
          destinationComponent: rc.destName,
          rowsSent: rc.rows,
          buffers: 0
        })
      }
      const taskKey = matchedTask?.nodeId.toLowerCase() ?? ''
      if (rc.sourceName) {
        const cKey = `${taskKey}\0${rc.sourceName.toLowerCase()}`
        const prev = compInfo.get(cKey)
        compInfo.set(cKey, { compName: rc.sourceName, rows: Math.max(prev?.rows ?? 0, rc.rows), task: prev?.task ?? matchedTask })
      }
      if (rc.destName) {
        const cKey = `${taskKey}\0${rc.destName.toLowerCase()}`
        const prev = compInfo.get(cKey)
        compInfo.set(cKey, { compName: rc.destName, rows: Math.max(prev?.rows ?? 0, rc.rows), task: prev?.task ?? matchedTask })
      }
    }

    for (const [tKey, rows] of taskMaxRows) {
      const agg = nodeAggMap.get(tKey)
      if (agg && rows > agg.rowsProcessed) {
        agg.rowsProcessed = rows
      }
    }

    if (compInfo.size > 0) {
      const maxCompRows = Math.max(1, ...[...compInfo.values()].map(v => v.rows))
      let sumTaskRows = unmatchedMaxRows
      for (const rows of taskMaxRows.values()) sumTaskRows += rows
      totalRowsFromDataFlow = sumTaskRows > 0 ? sumTaskRows : maxCompRows
      for (const { compName, rows, task } of compInfo.values()) {
        const compDurationMs = task && task.totalDurationMs > 0 ? task.totalDurationMs : totalDurationMs
        const compMinStart = task ? task.minStartMs : 0
        const compMaxEnd = task ? task.maxEndMs : totalDurationMs
        const rps = computePerfRowsPerSec(rows, compDurationMs)
        const { intensity, heatTier } = computeHeatScore(rows, maxCompRows, task?.status ?? input.status, false)
        const scopedNodeId = task ? `${task.nodeId}::${compName}` : compName
        dataFlowComponentMetrics.push({
          nodeId: scopedNodeId,
          matchedNodeId: compName,
          parentNodeId: task?.nodeId ?? null,
          surface: 'dataFlow',
          dataFlowTaskId: task?.nodeId ?? null,
          executableName: compName,
          executablePath: null,
          kind: 'DataFlowComponent',
          status: task?.status ?? input.status,
          minStartMs: compMinStart,
          maxEndMs: compMaxEnd,
          totalDurationMs: compDurationMs,
          executionCount: task?.executionCount ?? 1,
          heatIntensity: intensity,
          heatTier,
          durationShare: maxCompRows > 0 ? Math.round((rows / maxCompRows) * 10_000) / 10_000 : 0,
          isCriticalPath: false,
          baselineDurationMs: null,
          deltaMs: null,
          deltaPercent: null,
          regressionSeverity: 'none',
          rowsProcessed: rows,
          rowsPerSec: rps
        })
      }
    }
  }

  const allNodeAggs = breakParentLoops([...nodeAggMap.values()])
  const leafDurations = allNodeAggs
    .filter(n => n.kind !== 'Package')
    .map(n => n.totalDurationMs)
  const maxNodeDuration = leafDurations.length > 0
    ? Math.max(1, ...leafDurations)
    : Math.max(1, totalDurationMs)

  const spansOut: SsisPerfSpanView[] = normalizedSpans.map(s => {
    const agg = nodeAggMap.get(s.nodeId.toLowerCase())
    const spanRows = s.rowsProcessed ?? (agg && agg.executionCount === 1 && agg.rowsProcessed > 0 ? agg.rowsProcessed : null)
    return {
      spanId: s.spanId,
      nodeId: s.nodeId,
      parentNodeId: s.parentNodeId,
      matchedNodeId: s.executableId ?? s.nodeId,
      surface: 'controlFlow',
      dataFlowTaskId: null,
      executableName: s.executableName,
      executablePath: s.executablePath,
      kind: s.kind,
      status: s.status,
      startedAtMs: s.startedAtMs,
      endedAtMs: s.endedAtMs,
      durationMs: s.durationMs,
      executionCount: 1,
      isCriticalPath: critical.criticalSpanIds.has(s.spanId),
      baselineDurationMs: null,
      deltaMs: null,
      deltaPercent: null,
      regressionSeverity: 'none',
      rowsProcessed: spanRows,
      rowsPerSec: computePerfRowsPerSec(spanRows, s.durationMs),
      ...(s.hostOrigin ? { hostOrigin: s.hostOrigin } : {})
    }
  })

  let totalRowsProcessed = 0
  const nodeMetrics: SsisPerfNodeMetricView[] = allNodeAggs.map(n => {
    const isCrit = critical.criticalNodeIds.has(n.nodeId)
    const { intensity, heatTier } = computeHeatScore(n.totalDurationMs, maxNodeDuration, n.status, isCrit)
    const durationShare = totalDurationMs > 0
      ? Math.max(0, Math.min(1, Math.round((n.totalDurationMs / totalDurationMs) * 10_000) / 10_000))
      : 0
    const rows = n.rowsProcessed > 0 ? n.rowsProcessed : null
    if (rows) totalRowsProcessed += rows
    return {
      nodeId: n.nodeId,
      matchedNodeId: n.matchedNodeId,
      parentNodeId: n.parentNodeId,
      surface: 'controlFlow',
      dataFlowTaskId: null,
      executableName: n.executableName,
      executablePath: n.executablePath,
      kind: n.kind,
      status: n.status,
      minStartMs: n.minStartMs,
      maxEndMs: n.maxEndMs,
      totalDurationMs: n.totalDurationMs,
      executionCount: n.executionCount,
      heatIntensity: intensity,
      heatTier,
      durationShare,
      isCriticalPath: isCrit,
      baselineDurationMs: null,
      deltaMs: null,
      deltaPercent: null,
      regressionSeverity: 'none',
      rowsProcessed: rows,
      rowsPerSec: computePerfRowsPerSec(rows, n.totalDurationMs),
      ...(n.hostOrigin ? { hostOrigin: n.hostOrigin } : {})
    }
  })

  if (totalRowsProcessed === 0 && totalRowsFromDataFlow > 0) {
    totalRowsProcessed = totalRowsFromDataFlow
  }
  if (dataFlowComponentMetrics.length > 0) {
    nodeMetrics.push(...dataFlowComponentMetrics)
  }

  const warnings: string[] = []
  if (spansTruncated) {
    warnings.push(`${ssisPerfLimits.maxSpans.toLocaleString()} of ${totalSpanCount.toLocaleString()} spans shown. Counts and durations cover the task runs reported so far.`)
  }

  return {
    source: 'local',
    isLive: true,
    packageId: input.packageId,
    runId: input.runId,
    packageName: input.packageName,
    status: input.status,
    statusLabel: ssisRunStatusLabels[input.status],
    capturedAt: new Date(nowMs).toISOString(),
    totalDurationMs,
    criticalPathMs: critical.criticalPathMs,
    peakParallelism,
    totalRowsProcessed,
    spansTruncated,
    totalSpanCount,
    matchedNodeCount: allNodeAggs.length,
    unmatchedNodeCount: 0,
    warnings,
    spans: spansOut,
    nodeMetrics: ownNodesFirst(nodeMetrics),
    dataFlowPaths,
    heatMapByNodeId: buildHeatMapRecord(nodeMetrics)
  }
}

// ============================================================================
// Main-Only Varia.Backend RPC Contracts (merged into SsisStudioMainMethods)
// ============================================================================

export interface SsisStudioPerfMainMethods {
  'ssisStudio.perf.listRuns': {
    params: {
      readonly connectionId: string
      readonly folderName: string
      readonly projectName: string
      readonly packageName: string
      readonly requestId?: string
    }
    result: SsisPerfListRunsView
  }
  'ssisStudio.perf.loadRun': {
    params: {
      readonly connectionId: string
      readonly executionId: number
      readonly rootPath: string
      readonly packagePath: string
      readonly solutionSessionId?: string
      readonly projectKey?: string
      readonly requestId?: string
    }
    result: SsisPerfLoadRunView
  }
}
