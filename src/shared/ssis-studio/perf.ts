// Shared DTOs, strict zod schemas, critical-path / parallelism / heat-map analyzers for PR 7F
// (Execution Performance Heat Map & Parallel Container Gantt Timeline — Local + SSISDB).
// Erasable TypeScript so Node type stripping can import it directly in tests.
import { z } from 'zod'
import type { SsisExecutionSpan, SsisNodePerfStat, SsisPathRowCountUpdate } from './execution.ts'

export const ssisPerfLimits = {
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
  if (safe < 60_000) return `${(safe / 1000).toFixed(safe >= 10_000 ? 1 : 2)}s`
  const totalSec = Math.floor(safe / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) return `${mins}m ${secs}s`
  const hrs = Math.floor(mins / 60)
  return `${hrs}h ${mins % 60}m`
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

  const walk = (siblings: readonly RawPerfInterval[], depth: number): number => {
    if (siblings.length === 0 || depth > 20) return 0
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

    for (let j = 0; j < n; j++) {
      let bestPrev = -1
      let bestVal = 0
      for (let i = 0; i < j; i++) {
        if (ordered[i]!.endedAtMs <= ordered[j]!.startedAtMs + ssisPerfLimits.precedenceToleranceMs) {
          if (dp[i]! > bestVal) {
            bestVal = dp[i]!
            bestPrev = i
          }
        }
      }
      if (bestPrev >= 0) {
        dp[j] = bestVal + weights[j]!
        prev[j] = bestPrev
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
          const childMs = walk(kids, depth + 1)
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

export function computePeakParallelism(spans: readonly RawPerfInterval[]): number {
  if (spans.length === 0) return 0
  const parentIds = new Set<string>()
  for (const s of spans) {
    if (s.parentNodeId) parentIds.add(s.parentNodeId.toLowerCase())
  }
  let leaves = spans.filter(s => !s.isContainer && !parentIds.has(s.nodeId.toLowerCase()))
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

function indexHeatMetric(target: Record<string, SsisNodeHeatMetric>, metric: SsisNodeHeatMetric, keys: readonly (string | null | undefined)[]): void {
  for (const raw of keys) {
    if (!raw) continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    target[trimmed] = metric
    target[trimmed.toLowerCase()] = metric
  }
}

export function buildHeatMapRecord(metrics: readonly SsisPerfNodeMetricView[]): Readonly<Record<string, SsisNodeHeatMetric>> {
  const map: Record<string, SsisNodeHeatMetric> = {}
  for (const m of metrics) {
    const heat: SsisNodeHeatMetric = {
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
    indexHeatMetric(map, heat, [m.matchedNodeId, m.nodeId, m.executablePath, m.executableName])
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
  for (const n of input.nodeStats) {
    registerAlias(n.nodeId, n.nodeId)
    registerAlias(n.executableId, n.nodeId)
    registerAlias(n.executablePath, n.nodeId)
  }
  for (const s of input.spans) {
    registerAlias(s.nodeId, s.nodeId)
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

  const rawIntervals: RawPerfInterval[] = input.spans.map(s => ({
    spanId: s.spanId,
    nodeId: s.nodeId,
    parentNodeId: resolveParentId(s.parentNodeId, s.nodeId),
    startedAtMs: s.startedAtMs,
    endedAtMs: s.endedAtMs,
    durationMs: s.durationMs,
    isContainer: isContainerKind(s.kind),
    isPackageRoot: s.kind === 'Package'
  }))

  const critical = computeCriticalPath(rawIntervals)
  const peakParallelism = computePeakParallelism(rawIntervals)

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
    rowsPerSec: s.rowsPerSec ?? null
  }))

  let totalRowsProcessed = 0
  const nodeMetrics: SsisPerfNodeMetricView[] = input.nodeStats.map(n => {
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
      parentNodeId: resolveParentId(n.parentNodeId, n.nodeId),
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
      rowsPerSec: n.rowsPerSec ?? null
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
    const compInfo = new Map<string, { rows: number; task: SsisNodePerfStat | null }>()
    for (const rc of Object.values(input.pathRowCounts)) {
      const pKey = `${rc.pathId ?? rc.pathName ?? ''}|${rc.sourceName ?? ''}|${rc.destName ?? ''}`
      if (seenPathKeys.has(pKey)) continue
      seenPathKeys.add(pKey)
      const matchedTask = findDataFlowTaskForPath(rc)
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
      if (rc.sourceName) {
        const prev = compInfo.get(rc.sourceName)
        compInfo.set(rc.sourceName, { rows: Math.max(prev?.rows ?? 0, rc.rows), task: prev?.task ?? matchedTask })
      }
      if (rc.destName) {
        const prev = compInfo.get(rc.destName)
        compInfo.set(rc.destName, { rows: Math.max(prev?.rows ?? 0, rc.rows), task: prev?.task ?? matchedTask })
      }
    }
    if (compInfo.size > 0) {
      const maxCompRows = Math.max(1, ...[...compInfo.values()].map(v => v.rows))
      if (totalRowsProcessed === 0) totalRowsProcessed = maxCompRows
      for (const [compName, { rows, task }] of compInfo) {
        const compDurationMs = task && task.totalDurationMs > 0 ? task.totalDurationMs : totalDurationMs
        const compMinStart = task ? task.minStartMs : 0
        const compMaxEnd = task ? task.maxEndMs : totalDurationMs
        const rps = compDurationMs > 0 ? Math.round((rows * 1000 / compDurationMs) * 100) / 100 : null
        const { intensity, heatTier } = computeHeatScore(rows, maxCompRows, task?.status ?? input.status, false)
        nodeMetrics.push({
          nodeId: compName,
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
  if (input.spansTruncated) {
    warnings.push(`Local execution exceeded ${ssisPerfLimits.maxSpans.toLocaleString()} spans (${input.totalSpanCount.toLocaleString()} observed); oldest ${ssisPerfLimits.maxSpans.toLocaleString()} spans shown while per-node aggregates remain exact.`)
  }

  const statusLabel = input.status === 'succeeded' ? 'Succeeded' : input.status === 'cancelled' ? 'Cancelled' : 'Failed'
  return {
    source: 'local',
    packageId: input.packageId,
    runId: input.runId,
    packageName: input.packageName,
    status: input.status,
    statusLabel,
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
    nodeMetrics,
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
