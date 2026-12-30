import type { SsisExecutableDto } from '../../../../shared/ssis-studio/graph'
import type {
  SsisExecutionSpan,
  SsisNodePerfStat,
  SsisPathRowCountUpdate
} from '../../../../shared/ssis-studio/execution'
import {
  buildLiveLocalPerfSnapshot,
  buildLocalPerfSnapshot,
  type SsisLivePerfHiddenRuns,
  type SsisLivePerfSpanInput,
  type SsisPerfSnapshot
} from '../../../../shared/ssis-studio/perf'

export interface LiveNodeMeta {
  readonly nodeId: string
  readonly parentNodeId: string | null
  readonly executableId: string | null
  readonly executableName: string
  readonly executablePath: string | null
  readonly kind: string
}

export interface MutableLiveSpan {
  readonly spanId: string
  readonly nodeId: string
  readonly parentNodeId: string | null
  readonly executableId: string | null
  readonly executableName: string
  readonly executablePath: string | null
  readonly kind: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'skipped'
  startedAtMs: number
  endedAtMs: number | null
  durationMs: number | null
  readonly iterationIndex: number
  rowsProcessed: number | null
  hostOrigin: string | null
  /** The start the host reported, before any clamping; it identifies the run among this node's runs. */
  hostStartMs?: number
  syntheticEnd?: boolean
}

/** The runs of a node that made room for others in `spans`. */
export interface HiddenRuns {
  /** The last ones, apart from `total`, as a late completion can still change them. */
  readonly recent: MutableLiveSpan[]
  total: SsisLivePerfHiddenRuns | undefined
}

export interface LivePerfRunTracker {
  readonly runId: string
  readonly packageId: string
  packageName: string
  /** Zero on the engine's clock, which the times of the spans count from. */
  startedAtMs: number
  status: 'starting' | 'paused' | 'running'
  readonly spans: MutableLiveSpan[]
  readonly activeByNodeKey: Map<string, MutableLiveSpan[]>
  readonly lastClosedSpanByNodeKey: Map<string, MutableLiveSpan>
  readonly lastSyntheticSpanByNodeKey: Map<string, MutableLiveSpan>
  readonly lastHostClosedEndByNodeKey: Map<string, number>
  readonly maxRendererClosedEndByNodeKey: Map<string, number>
  readonly iterCountByNodeKey: Map<string, number>
  /** How many of `spans` each node has. */
  readonly keptSpansByNodeKey: Map<string, number>
  readonly hiddenRunsByNodeKey: Map<string, HiddenRuns>
  totalSpanCount: number
  spansTruncated: boolean
}

export function addHiddenRun(total: SsisLivePerfHiddenRuns | undefined, span: MutableLiveSpan): SsisLivePerfHiddenRuns {
  const endMs = span.endedAtMs ?? span.startedAtMs
  return {
    count: (total?.count ?? 0) + 1,
    durationMs: (total?.durationMs ?? 0) + (span.durationMs ?? 0),
    firstStartMs: Math.min(total?.firstStartMs ?? span.startedAtMs, span.startedAtMs),
    lastEndMs: Math.max(total?.lastEndMs ?? endMs, endMs),
    failed: total?.failed === true || span.status === 'failed'
  }
}

function sumHiddenRuns(tracker: LivePerfRunTracker): ReadonlyMap<string, SsisLivePerfHiddenRuns> {
  const sums = new Map<string, SsisLivePerfHiddenRuns>()
  for (const [key, { recent, total }] of tracker.hiddenRunsByNodeKey) {
    const sum = recent.reduce(addHiddenRun, total)
    if (sum) sums.set(key, sum)
  }
  return sums
}

export function deriveLiveParentPath(refId: string | null | undefined): string | null {
  if (!refId) return null
  const trimmed = refId.trim().replace(/^\\+|\\+$/g, '')
  const idx = trimmed.lastIndexOf('\\')
  return idx > 0 ? trimmed.slice(0, idx) : null
}

export function inferLiveKind(refId: string | null | undefined, name: string): string {
  const normRef = refId?.trim().replace(/^\\+|\\+$/g, '').toLowerCase() ?? ''
  if (normRef === 'package') return 'Package'
  const lowerName = name.toLowerCase()
  if (lowerName.startsWith('dft_') || lowerName.includes('data flow')) return 'DataFlow'
  if (lowerName.startsWith('seq_') || lowerName.includes('sequence')) return 'Sequence'
  if (lowerName.startsWith('fel_') || lowerName.includes('foreach')) return 'ForEachLoop'
  if (lowerName.startsWith('flc_') || lowerName.includes('for loop')) return 'ForLoop'
  if (lowerName.startsWith('sql_') || lowerName.includes('execute sql')) return 'ExecuteSql'
  if (lowerName.startsWith('scr_') || lowerName.includes('script')) return 'ScriptTask'
  return 'Task'
}

export function indexPackageExecutablesMeta(
  executables: readonly SsisExecutableDto[],
  pkgMeta?: { readonly dtsId?: string; readonly refId?: string; readonly packageName?: string }
): ReadonlyMap<string, LiveNodeMeta> {
  const map = new Map<string, LiveNodeMeta>()
  const addAliases = (meta: LiveNodeMeta, keys: readonly (string | null | undefined)[]) => {
    for (const raw of keys) {
      if (!raw) continue
      const trimmed = raw.trim().toLowerCase()
      if (!trimmed) continue
      if (!map.has(trimmed)) map.set(trimmed, meta)
      const stripped = trimmed.replace(/^\\+|\\+$/g, '')
      if (stripped && !map.has(stripped)) map.set(stripped, meta)
    }
  }
  let rootNodeId: string | null = null
  if (pkgMeta?.dtsId || pkgMeta?.refId) {
    rootNodeId = pkgMeta.dtsId || pkgMeta.refId || 'Package'
    const rootMeta: LiveNodeMeta = {
      nodeId: rootNodeId,
      parentNodeId: null,
      executableId: pkgMeta.dtsId ?? null,
      executableName: pkgMeta.packageName || 'Package',
      executablePath: pkgMeta.refId || 'Package',
      kind: 'Package'
    }
    addAliases(rootMeta, [pkgMeta.dtsId, pkgMeta.refId, 'Package'])
  }
  const walk = (list: readonly SsisExecutableDto[], parentId: string | null) => {
    for (const exec of list) {
      const canonical = exec.dtsId || exec.id
      const meta: LiveNodeMeta = {
        nodeId: canonical,
        parentNodeId: parentId,
        executableId: exec.dtsId || exec.id,
        executableName: exec.objectName,
        executablePath: exec.refId || null,
        kind: exec.kind
      }
      addAliases(meta, [exec.dtsId, exec.id, exec.refId, exec.objectName])
      if (exec.executables.length > 0) walk(exec.executables, canonical)
    }
  }
  walk(executables, rootNodeId)
  return map
}

export function buildLiveSnapshotFromTracker(
  tracker: LivePerfRunTracker,
  pathRowCounts?: Readonly<Record<string, SsisPathRowCountUpdate>>,
  nowMs = Date.now()
): SsisPerfSnapshot {
  const spanInputs: SsisLivePerfSpanInput[] = tracker.spans.map(s => ({
    spanId: s.spanId,
    nodeId: s.nodeId,
    parentNodeId: s.parentNodeId,
    executableId: s.executableId,
    executableName: s.executableName,
    executablePath: s.executablePath,
    kind: s.kind,
    status: s.status,
    startedAtMs: s.startedAtMs,
    endedAtMs: s.endedAtMs,
    durationMs: s.durationMs,
    iterationIndex: s.iterationIndex,
    rowsProcessed: s.rowsProcessed,
    ...(s.hostOrigin ? { hostOrigin: s.hostOrigin } : {})
  }))
  return buildLiveLocalPerfSnapshot({
    packageId: tracker.packageId,
    packageName: tracker.packageName,
    runId: tracker.runId,
    status: tracker.status,
    startedAtMs: tracker.startedAtMs,
    nowMs,
    spans: spanInputs,
    hiddenRuns: sumHiddenRuns(tracker),
    spansTruncated: tracker.spansTruncated,
    totalSpanCount: tracker.totalSpanCount,
    pathRowCounts
  })
}

export function buildFinalFallbackPerfSnapshot(
  tracker: LivePerfRunTracker,
  status: 'succeeded' | 'failed' | 'cancelled',
  elapsedMs: number,
  pathRowCounts?: Readonly<Record<string, SsisPathRowCountUpdate>>
): SsisPerfSnapshot {
  const finalSpans: SsisExecutionSpan[] = []
  const aggByNode = new Map<string, {
    nodeId: string
    parentNodeId?: string
    executableId?: string
    executableName: string
    executablePath?: string
    kind: string
    status: 'succeeded' | 'failed' | 'cancelled'
    minStartMs: number
    maxEndMs: number
    totalDurationMs: number
    executionCount: number
    hostOrigin?: string
  }>()

  for (const s of tracker.spans) {
    if (s.status === 'skipped') continue
    const finalStatus: 'succeeded' | 'failed' | 'cancelled' = s.status === 'running' ? status : s.status
    const start = Math.max(0, Math.round(s.startedAtMs))
    const end = s.status === 'running'
      ? Math.max(start, Math.round(elapsedMs))
      : Math.max(start, Math.round(s.endedAtMs ?? (start + (s.durationMs ?? 0))))
    const dur = s.status === 'running'
      ? Math.max(0, end - start)
      : Math.max(0, Math.round(s.durationMs ?? (end - start)))
    finalSpans.push({
      spanId: s.spanId,
      nodeId: s.nodeId,
      ...(s.parentNodeId ? { parentNodeId: s.parentNodeId } : {}),
      ...(s.executableId ? { executableId: s.executableId } : {}),
      executableName: s.executableName,
      ...(s.executablePath ? { executablePath: s.executablePath } : {}),
      kind: s.kind,
      status: finalStatus,
      startedAtMs: start,
      endedAtMs: end,
      durationMs: dur,
      iterationIndex: s.iterationIndex,
      ...(s.hostOrigin ? { hostOrigin: s.hostOrigin } : {})
    })
    const key = s.nodeId.toLowerCase()
    const existing = aggByNode.get(key)
    if (!existing) {
      aggByNode.set(key, {
        nodeId: s.nodeId,
        ...(s.parentNodeId ? { parentNodeId: s.parentNodeId } : {}),
        ...(s.executableId ? { executableId: s.executableId } : {}),
        executableName: s.executableName,
        ...(s.executablePath ? { executablePath: s.executablePath } : {}),
        kind: s.kind,
        status: finalStatus,
        minStartMs: start,
        maxEndMs: end,
        totalDurationMs: dur,
        executionCount: 1,
        ...(s.hostOrigin ? { hostOrigin: s.hostOrigin } : {})
      })
    } else {
      if (start < existing.minStartMs) existing.minStartMs = start
      if (end > existing.maxEndMs) existing.maxEndMs = end
      existing.totalDurationMs += dur
      existing.executionCount += 1
      if (s.hostOrigin && (!existing.hostOrigin || s.hostOrigin.startsWith('Remote:'))) existing.hostOrigin = s.hostOrigin
      if (finalStatus === 'failed') existing.status = 'failed'
      else if (existing.status !== 'failed') existing.status = finalStatus
    }
  }

  for (const [key, hidden] of sumHiddenRuns(tracker)) {
    const stat = aggByNode.get(key)
    if (!stat) continue
    stat.executionCount += hidden.count
    stat.totalDurationMs += hidden.durationMs
    stat.minStartMs = Math.min(stat.minStartMs, hidden.firstStartMs)
    stat.maxEndMs = Math.max(stat.maxEndMs, hidden.lastEndMs)
    if (hidden.failed) stat.status = 'failed'
  }

  const nodeStats: SsisNodePerfStat[] = [...aggByNode.values()]
  return buildLocalPerfSnapshot({
    packageId: tracker.packageId,
    packageName: tracker.packageName,
    runId: tracker.runId,
    status,
    elapsedMs,
    spans: finalSpans,
    nodeStats,
    spansTruncated: tracker.spansTruncated,
    totalSpanCount: tracker.totalSpanCount,
    pathRowCounts,
    partialTotals: true
  })
}
