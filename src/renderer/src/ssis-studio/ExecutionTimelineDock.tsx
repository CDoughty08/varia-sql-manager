// Calm Pro Parallel Container Gantt Timeline Dock (PR 7F + PR 8B live streaming).
// Pure HTML/CSS flex tracks using React text nodes and Icon.tsx exclusively (no inline SVG, no color literals).
import { useEffect, useMemo, useRef, useState } from 'react'
import type { IconId } from '../../../shared/icons'
import {
  breakParentLoops,
  childPackageNodes,
  formatDeltaPercent,
  formatPerfDuration,
  formatPerfTick,
  formatRowsPerSec,
  ssisPerfLimits,
  type SsisPerfNodeMetricView,
  type SsisPerfSnapshot,
  type SsisPerfSpanView
} from '../../../shared/ssis-studio/perf'
import { ssisRunStatusLabels, type SsisExecutionStatus } from '../../../shared/ssis-studio/execution'
import Icon from '../Icon'
import EmptyState from '../kit/EmptyState'
import ReservedLabel from '../kit/ReservedLabel'
import { allRunStatusLabels, runStatusChip, type RunStatusChip } from './run-status-labels'
import ToolbarOverflow, { overflowFigure, overflowItem } from './ToolbarOverflow'

export interface ExecutionTimelineDockProps {
  readonly snapshot: SsisPerfSnapshot | null
  /** The package is starting, so no task can have run yet. */
  readonly starting?: boolean
  readonly selectedNodeId?: string | null
  readonly heatMapEnabled?: boolean
  readonly onToggleHeatMap?: () => void
  readonly onOpenImportSsisDb?: () => void
  readonly onClear?: () => void
  readonly onSelectNode?: (nodeId: string, surface: 'controlFlow' | 'dataFlow', dataFlowTaskId?: string) => void
}

interface TimelineRowModel {
  readonly key: string
  readonly nodeId: string
  /** What a click shows on the canvas. */
  readonly target: { readonly nodeId: string; readonly surface: 'controlFlow' | 'dataFlow'; readonly dataFlowTaskId?: string }
  /** It ran in a child package, which is not on this canvas: `target` is the task that calls that package. */
  readonly inChildPackage: boolean
  readonly parentKey: string | null
  readonly name: string
  readonly kind: string
  readonly status: string
  readonly isContainer: boolean
  readonly depth: number
  readonly hasChildren: boolean
  readonly minStartMs: number
  readonly maxEndMs: number
  readonly totalDurationMs: number
  readonly executionCount: number
  readonly heatTier: string
  readonly isCriticalPath: boolean
  readonly deltaPercent: number | null
  readonly regressionSeverity: string
  readonly rowsProcessed: number | null
  readonly rowsPerSec: number | null
  readonly hostOrigin: string | null
  readonly spans: readonly SsisPerfSpanView[]
}

const MAX_BARS_PER_ROW = 160

function isContainerKind(kind: string): boolean {
  return kind === 'Package' || kind === 'Sequence' || kind === 'ForLoop' || kind === 'ForEachLoop'
}

function iconForKind(kind: string): IconId {
  switch (kind) {
    case 'Package': return 'ssis-package'
    case 'Sequence':
    case 'ForLoop':
    case 'ForEachLoop': return 'ssis-container'
    case 'DataFlow':
    case 'DataFlowComponent': return 'ssis-dataflow'
    case 'ExecuteSql': return 'database'
    case 'ScriptTask': return 'ssis-script'
    default: return 'ssis-controlflow'
  }
}

export function buildTimelineRows(
  snapshot: SsisPerfSnapshot,
  criticalOnly: boolean,
  collapsedKeys: ReadonlySet<string>
): readonly TimelineRowModel[] {
  const spansByNode = new Map<string, SsisPerfSpanView[]>()
  for (const span of snapshot.spans) {
    const k = span.nodeId.toLowerCase()
    let list = spansByNode.get(k)
    if (!list) {
      list = []
      spansByNode.set(k, list)
    }
    list.push(span)
  }

  // Prefer Control Flow metrics + Data Flow metrics for tree construction.
  const metricByKey = new Map<string, SsisPerfNodeMetricView>()
  for (const m of snapshot.nodeMetrics) {
    const k = m.nodeId.toLowerCase()
    if (!metricByKey.has(k)) metricByKey.set(k, m)
  }

  // Ensure every span nodeId has a metric entry even if nodeMetrics omitted it.
  for (const [k, spanList] of spansByNode) {
    if (metricByKey.has(k) || spanList.length === 0) continue
    const first = spanList[0]!
    let minStart = first.startedAtMs
    let maxEnd = first.endedAtMs
    let totalDur = 0
    let isCrit = false
    for (const s of spanList) {
      if (s.startedAtMs < minStart) minStart = s.startedAtMs
      if (s.endedAtMs > maxEnd) maxEnd = s.endedAtMs
      totalDur += s.durationMs
      if (s.isCriticalPath) isCrit = true
    }
    metricByKey.set(k, {
      nodeId: first.nodeId,
      matchedNodeId: first.matchedNodeId ?? null,
      parentNodeId: first.parentNodeId ?? null,
      surface: first.surface,
      dataFlowTaskId: first.dataFlowTaskId ?? null,
      executableName: first.executableName,
      executablePath: first.executablePath ?? null,
      kind: first.kind,
      status: first.status,
      minStartMs: minStart,
      maxEndMs: maxEnd,
      totalDurationMs: totalDur,
      executionCount: spanList.length,
      heatIntensity: 0,
      heatTier: isCrit ? 'critical' : 'cool',
      durationShare: 0,
      isCriticalPath: isCrit,
      baselineDurationMs: first.baselineDurationMs ?? null,
      deltaMs: first.deltaMs ?? null,
      deltaPercent: first.deltaPercent ?? null,
      regressionSeverity: first.regressionSeverity,
      rowsProcessed: first.rowsProcessed ?? null,
      rowsPerSec: first.rowsPerSec ?? null,
      ...(first.hostOrigin ? { hostOrigin: first.hostOrigin } : {})
    })
  }

  const allMetrics = breakParentLoops([...metricByKey.values()])
  const inChildPackage = childPackageNodes(allMetrics)
  const metricOf = new Map(allMetrics.map(m => [m.nodeId.toLowerCase(), m]))
  const canvasTarget = (m: SsisPerfNodeMetricView): TimelineRowModel['target'] => {
    let own = m
    while (inChildPackage.has(own.nodeId.toLowerCase())) {
      const parent = own.parentNodeId ? metricOf.get(own.parentNodeId.trim().toLowerCase()) : undefined
      if (!parent) break
      own = parent
    }
    return { nodeId: own.matchedNodeId ?? own.nodeId, surface: own.surface, ...(own.dataFlowTaskId ? { dataFlowTaskId: own.dataFlowTaskId } : {}) }
  }
  const childrenByParent = new Map<string, SsisPerfNodeMetricView[]>()
  const roots: SsisPerfNodeMetricView[] = []

  for (const m of allMetrics) {
    const parentKey = m.parentNodeId?.trim().toLowerCase()
    const selfKey = m.nodeId.toLowerCase()
    if (parentKey && parentKey !== selfKey && metricByKey.has(parentKey)) {
      let bucket = childrenByParent.get(parentKey)
      if (!bucket) {
        bucket = []
        childrenByParent.set(parentKey, bucket)
      }
      bucket.push(m)
    } else {
      roots.push(m)
    }
  }

  // Run order. Times are whole milliseconds, so tasks that started in the same one go by the end of their first run (the
  // last run of a loop's tasks says nothing about their order), then by which was recorded first; what has no span of its
  // own keeps its place in the metrics.
  const recorded = new Map([...spansByNode.keys()].map((key, index) => [key, index]))
  const recordedAt = (m: SsisPerfNodeMetricView) => recorded.get(m.nodeId.toLowerCase()) ?? recorded.size
  const firstEnd = (m: SsisPerfNodeMetricView) => {
    const spans = spansByNode.get(m.nodeId.toLowerCase())
    return spans ? spans.reduce((first, span) => span.startedAtMs < first.startedAtMs ? span : first).endedAtMs : m.maxEndMs
  }
  const sortSiblings = (list: SsisPerfNodeMetricView[]) =>
    list.sort((a, b) => a.minStartMs - b.minStartMs || firstEnds.get(a)! - firstEnds.get(b)! || recordedAt(a) - recordedAt(b))

  const firstEnds = new Map(allMetrics.map(metric => [metric, firstEnd(metric)]))
  sortSiblings(roots)
  for (const bucket of childrenByParent.values()) sortSiblings(bucket)

  // If filtering to Critical Path Only, keep nodes that are critical or have a critical descendant.
  const hasCriticalSubtree = new Map<string, boolean>()
  const checkCritical = (m: SsisPerfNodeMetricView, depth: number): boolean => {
    const key = m.nodeId.toLowerCase()
    const cached = hasCriticalSubtree.get(key)
    if (cached !== undefined) return cached
    if (depth > ssisPerfLimits.maxNesting) return m.isCriticalPath
    let keep = m.isCriticalPath
    const kids = childrenByParent.get(key)
    if (kids) {
      for (const kid of kids) {
        if (checkCritical(kid, depth + 1)) keep = true
      }
    }
    hasCriticalSubtree.set(key, keep)
    return keep
  }

  const rows: TimelineRowModel[] = []
  const visited = new Set<string>()

  const flatten = (list: readonly SsisPerfNodeMetricView[], parentKey: string | null, depth: number) => {
    if (depth > ssisPerfLimits.maxNesting) return
    for (const m of list) {
      const key = m.nodeId.toLowerCase()
      if (visited.has(key)) continue
      if (criticalOnly && !checkCritical(m, depth)) continue
      visited.add(key)

      const kids = childrenByParent.get(key) ?? []
      const visibleKids = criticalOnly ? kids.filter(k => checkCritical(k, depth + 1)) : kids
      const rowSpans = spansByNode.get(key) ?? []
      const isCont = isContainerKind(m.kind) || visibleKids.length > 0
      const resolvedOrigin = m.hostOrigin
        ?? rowSpans.find(s => typeof s.hostOrigin === 'string' && s.hostOrigin.toLowerCase().startsWith('remote:'))?.hostOrigin
        ?? rowSpans.find(s => Boolean(s.hostOrigin))?.hostOrigin
        ?? null

      rows.push({
        key,
        nodeId: m.nodeId,
        target: canvasTarget(m),
        inChildPackage: inChildPackage.has(key),
        parentKey,
        name: m.executableName,
        kind: m.kind,
        status: m.status,
        isContainer: isCont,
        depth,
        hasChildren: visibleKids.length > 0,
        minStartMs: m.minStartMs,
        maxEndMs: m.maxEndMs,
        totalDurationMs: m.totalDurationMs,
        executionCount: m.executionCount,
        heatTier: m.heatTier,
        isCriticalPath: m.isCriticalPath,
        deltaPercent: m.deltaPercent ?? null,
        regressionSeverity: m.regressionSeverity,
        rowsProcessed: m.rowsProcessed ?? null,
        rowsPerSec: m.rowsPerSec ?? null,
        hostOrigin: resolvedOrigin,
        spans: rowSpans
      })

      if (visibleKids.length > 0 && !collapsedKeys.has(key)) {
        flatten(visibleKids, key, depth + 1)
      }
    }
  }

  flatten(roots, null, 0)
  return rows
}

function statusPillTone(status: string): string {
  const s = status.toLowerCase()
  if (s === 'succeeded' || s === 'completed') return 'ok'
  if (s === 'failed' || s === 'ended unexpectedly') return 'err'
  if (s === 'running' || s === 'pending' || s === 'created') return 'accent'
  return 'neutral'
}

/** Looks like the Run Bar's chip for a run of this app; an imported run has SSISDB's own states. */
function statusChip({ source, status }: SsisPerfSnapshot): Omit<RunStatusChip, 'label'> {
  if (source === 'local' && status in ssisRunStatusLabels) return runStatusChip(status as SsisExecutionStatus)
  const tone = statusPillTone(status)
  return { tone, icon: tone === 'ok' ? 'pass' : tone === 'err' ? 'error' : tone === 'accent' ? 'pulse' : 'circle-slash' }
}

export default function ExecutionTimelineDock({
  snapshot,
  selectedNodeId,
  starting = false,
  heatMapEnabled = false,
  onToggleHeatMap,
  onOpenImportSsisDb,
  onClear,
  onSelectNode
}: ExecutionTimelineDockProps) {
  const [criticalOnly, setCriticalOnly] = useState(false)
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set())
  const isLive = snapshot?.isLive === true
  // From when the snapshot was taken, not from when it was shown: a paused run or a long task sends no other for long.
  const sinceTaken = (snap: SsisPerfSnapshot | null) => snap?.isLive ? Math.max(0, Date.now() - (Date.parse(snap.capturedAt) || Date.now())) : 0
  // Tie elapsed tick delta to the snapshot reference so new live snapshots render at +0ms on their very first frame.
  const [liveClock, setLiveClock] = useState<{ readonly snap: SsisPerfSnapshot | null; readonly extraMs: number }>(() => ({
    snap: snapshot,
    extraMs: sinceTaken(snapshot)
  }))
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot

  const runKey = snapshot ? `${snapshot.source}:${snapshot.runId ?? snapshot.executionId ?? ''}` : ''
  useEffect(() => {
    setCollapsedKeys(new Set())
  }, [runKey])

  useEffect(() => {
    setLiveClock({ snap: snapshot, extraMs: sinceTaken(snapshot) })
  }, [snapshot])

  useEffect(() => {
    if (!isLive) {
      setLiveClock({ snap: snapshotRef.current, extraMs: 0 })
      return
    }
    const handle = setInterval(() => {
      setLiveClock({ snap: snapshotRef.current, extraMs: sinceTaken(snapshotRef.current) })
    }, 100)
    return () => clearInterval(handle)
  }, [isLive])

  const rows = useMemo(
    () => (snapshot ? buildTimelineRows(snapshot, criticalOnly, collapsedKeys) : []),
    [snapshot, criticalOnly, collapsedKeys]
  )

  if (!snapshot) {
    return <div className="ssis-gantt-dock" role="region" aria-label="Execution Timeline">
      {starting ? <EmptyState icon="graph" title="Starting the package…" detail="Tasks appear here as they start." /> : <EmptyState
        icon="graph"
        title="No timeline yet"
        detail="Run this package, or import a past run from SSISDB, to see when each task ran and for how long."
        actions={onOpenImportSsisDb ? [{ label: 'Import SSISDB run', run: onOpenImportSsisDb }] : []}
      />}
    </div>
  }

  const tickDeltaMs = isLive && liveClock.snap === snapshot ? liveClock.extraMs : 0
  const effectiveTotalDurationMs = snapshot.totalDurationMs + tickDeltaMs
  const hasRunningCriticalSpan = isLive && snapshot.spans.some(s => s.status === 'running' && s.isCriticalPath)
  const effectiveCriticalPathMs = hasRunningCriticalSpan
    ? Math.min(effectiveTotalDurationMs, snapshot.criticalPathMs + tickDeltaMs)
    : snapshot.criticalPathMs

  const rowComputed = rows.map(row => {
    const runningSpanCount = isLive ? row.spans.reduce((acc, s) => acc + (s.status === 'running' ? 1 : 0), 0) : 0
    const rowIsRunning = isLive && (row.status === 'running' || runningSpanCount > 0)
    const maxEndMs = rowIsRunning
      ? (row.spans.length > 0
        ? Math.max(row.maxEndMs, ...row.spans.map(s => (s.status === 'running' ? s.endedAtMs + tickDeltaMs : s.endedAtMs)))
        : row.maxEndMs + tickDeltaMs)
      : row.maxEndMs
    const totalDurationMs = rowIsRunning
      ? row.totalDurationMs + tickDeltaMs * Math.max(1, runningSpanCount)
      : row.totalDurationMs
    return { row, rowIsRunning, maxEndMs, totalDurationMs }
  })

  const axisMaxMs = Math.max(
    1,
    effectiveTotalDurationMs,
    ...rowComputed.map(r => r.maxEndMs)
  )
  const ticks = [0, 0.25, 0.5, 0.75, 1].map(frac => ({ frac, label: formatPerfTick(axisMaxMs * frac, axisMaxMs) }))
  const critPercent = effectiveTotalDurationMs > 0
    ? Math.min(100, Math.round((effectiveCriticalPathMs / effectiveTotalDurationMs) * 100))
    : 0

  const toggleCollapse = (key: string) => {
    setCollapsedKeys(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const hasHybridSpans = snapshot.spans.some(s => typeof s.hostOrigin === 'string' && s.hostOrigin.trim().length > 0)
    || snapshot.nodeMetrics.some(m => typeof m.hostOrigin === 'string' && m.hostOrigin.trim().length > 0)

  const sourceLabel = snapshot.source === 'ssisdb' && snapshot.executionId !== undefined
    ? `SSISDB #${snapshot.executionId}`
    : hasHybridSpans
      ? 'Hybrid Split'
      : 'Local Run'

  const chip = statusChip(snapshot)
  // A narrow bar drops its last figures, so what always stays names them all.
  const figures = [
    `Total: ${formatPerfDuration(effectiveTotalDurationMs)}`,
    `Critical Path: ${formatPerfDuration(effectiveCriticalPathMs)} (${critPercent}%)`,
    `Peak Parallelism: ${snapshot.peakParallelism}x`,
    ...(snapshot.totalRowsProcessed > 0 ? [`Rows: ${snapshot.totalRowsProcessed.toLocaleString()}`] : [])
  ].join('\n')

  return <div className={`ssis-gantt-dock${hasHybridSpans ? ' is-hybrid' : ''}`} role="region" aria-label="Execution Timeline">
    <div className="ssis-gantt-summary" role="toolbar" aria-label="Timeline controls">
      <span
        className={`ssis-pill ${snapshot.source === 'ssisdb' ? 'info' : 'accent'} ssis-gantt-source-badge`}
        title={snapshot.source === 'ssisdb'
          ? `${snapshot.serverLabel ? `${snapshot.serverLabel} / ` : ''}${snapshot.folder ?? ''}/${snapshot.project ?? ''}/${snapshot.packageName}`
          : hasHybridSpans
            ? `Task-Level Hybrid Split execution run ${snapshot.runId ?? ''}`
            : `Local execution run ${snapshot.runId ?? ''}`}
      >
        <Icon name={snapshot.source === 'ssisdb' ? 'database' : hasHybridSpans ? 'arrow-swap' : 'play'} />
        <span className="ssis-gantt-source-label">{sourceLabel}</span>
      </span>

      <span className={`ssis-pill ${chip.tone}`} data-testid="ssis-gantt-status" title={isLive ? `The timeline follows the run while it lasts\n${figures}` : figures}>
        <Icon name={chip.icon} spin={chip.spin} />
        {snapshot.source === 'local' ? <ReservedLabel text={snapshot.statusLabel} options={allRunStatusLabels} /> : <span>{snapshot.statusLabel}</span>}
      </span>

      <span {...overflowFigure} className="ssis-gantt-kpi" title={`Total execution wall time\n${figures}`}>
        <Icon name="watch" />
        <span><span className="ssis-gantt-figure-label">Total: </span><strong className="is-duration">{formatPerfDuration(effectiveTotalDurationMs)}</strong></span>
      </span>

      <span {...overflowFigure} className="ssis-gantt-kpi" title="Critical path: longest blocking chain across sequential and parallel containers">
        <Icon name="pulse" />
        <span><span className="ssis-gantt-figure-label">Critical Path: </span><span className="ssis-gantt-share"><strong>{formatPerfDuration(effectiveCriticalPathMs)}</strong> ({critPercent}%)</span></span>
      </span>

      <span {...overflowFigure} className="ssis-gantt-kpi" title="Peak parallelism: maximum concurrent tasks executing simultaneously">
        <Icon name="layers" />
        <span><span className="ssis-gantt-figure-label">Peak Parallelism: </span><strong>{snapshot.peakParallelism}x</strong></span>
      </span>

      {snapshot.totalRowsProcessed > 0 && <span {...overflowFigure} className="ssis-gantt-kpi" title="Total Data Flow rows processed">
        <Icon name="ssis-dataflow" />
        <span><strong>{snapshot.totalRowsProcessed.toLocaleString()}</strong> rows</span>
      </span>}

      {/* The note under the rows says it too, so it may give way like a figure. */}
      {snapshot.spansTruncated && <span
        {...overflowFigure}
        className="ssis-pill warn ssis-gantt-kpi"
        title={`Captured ${snapshot.totalSpanCount.toLocaleString()} spans. The timeline draws only ${snapshot.spans.length.toLocaleString()} of them${snapshot.warnings.length > 0 ? '; the note below says what the counts cover' : ''}.`}
      >
        <Icon name="warning" />
        <span>Spans truncated</span>
      </span>}

      <div className="ssis-bar-spacer" />

      <button
        type="button"
        {...overflowItem}
        className={`ssis-exec-filter-btn${criticalOnly ? ' is-active' : ''}`}
        aria-pressed={criticalOnly}
        aria-label="Critical Path"
        title="Show only tasks and containers on the critical path"
        onClick={() => setCriticalOnly(v => !v)}
      >
        <Icon name="pulse" />
        <span className="ssis-gantt-filter-label">Critical Path</span>
      </button>

      {onToggleHeatMap && <button
        type="button"
        {...overflowItem}
        className={`ssis-exec-filter-btn${heatMapEnabled ? ' is-active' : ''}`}
        aria-pressed={heatMapEnabled}
        aria-label="Heat Map"
        title="Toggle canvas performance heat map overlay"
        onClick={onToggleHeatMap}
      >
        <Icon name="graph-line" />
        <span className="ssis-gantt-wide-label">Heat Map</span>
      </button>}

      {onOpenImportSsisDb && <button
        type="button"
        {...overflowItem}
        className="ssis-exec-filter-btn"
        aria-label="Import SSISDB Run"
        title="Import another historical SSISDB execution run"
        onClick={onOpenImportSsisDb}
      >
        <Icon name="history" />
        <span className="ssis-gantt-wide-label">Import</span>
      </button>}

      {onClear && <button
        type="button"
        {...overflowItem}
        className="ui-button icon-button"
        title="Clear Performance Telemetry"
        aria-label="Clear Performance Telemetry"
        onClick={onClear}
      >
        <Icon name="clear-all" />
      </button>}
      <ToolbarOverflow />
    </div>

    <div className="ssis-gantt-ruler-row">
      <div className="ssis-gantt-label-col ssis-gantt-ruler-title">Executable / Container</div>
      <div className={`ssis-gantt-track-col ssis-gantt-ruler-track${ticks.some(({ label }) => label.length > 6) ? ' has-long-ticks' : ''}`} aria-hidden="true">
        {ticks.map(({ frac, label }, idx) => <span
          key={idx}
          className={`ssis-gantt-tick${idx === ticks.length - 1 ? ' is-end' : ''}`}
          style={{ left: `${frac * 100}%` }}
        >
          {label}
        </span>)}
      </div>
      <div className="ssis-gantt-meta-col ssis-gantt-ruler-title">Duration / Delta</div>
    </div>

    {rowComputed.length === 0 ? <EmptyState
      icon="graph"
      title={criticalOnly ? 'Nothing on the critical path' : isLive ? starting ? 'Starting the package…' : 'Waiting for the first task…' : 'No tasks in this run'}
      detail={criticalOnly ? 'Turn off Critical Path to see every task.' : isLive ? 'Tasks appear here as they start.' : 'The run recorded no task times.'}
    /> : <div className="ssis-gantt-rows" role="tree" aria-label="Execution timeline hierarchy">
      {rowComputed.map(({ row, rowIsRunning, maxEndMs, totalDurationMs }) => {
        const collapsed = collapsedKeys.has(row.key)
        const isSelected = !!selectedNodeId && (
          (!row.inChildPackage && selectedNodeId.toLowerCase() === row.target.nodeId.toLowerCase())
          || selectedNodeId.toLowerCase() === row.nodeId.toLowerCase()
        )
        const deltaText = formatDeltaPercent(row.deltaPercent, false)
        const rpsText = formatRowsPerSec(row.rowsPerSec)
        // In a full live view some runs of the row have no span, and only one bar covers all of them.
        const showIndividualSpans = row.spans.length > 0 && row.spans.length <= MAX_BARS_PER_ROW && !(isLive && row.executionCount > row.spans.length)

        const computeBarStyle = (startMs: number, endMs: number) => {
          const leftPct = Math.max(0, Math.min(100, (startMs / axisMaxMs) * 100))
          const spanMs = Math.max(0, endMs - startMs)
          const rawWidthPct = (spanMs / axisMaxMs) * 100
          const widthPct = Math.max(0.4, Math.min(100 - leftPct, rawWidthPct))
          return { left: `${leftPct}%`, width: `${widthPct}%` }
        }

        const handlePan = () => {
          onSelectNode?.(row.target.nodeId, row.target.surface, row.target.dataFlowTaskId)
        }

        return <div
          key={row.key}
          role="treeitem"
          aria-selected={isSelected}
          aria-expanded={row.hasChildren ? !collapsed : undefined}
          className={`ssis-gantt-row${isSelected ? ' is-selected' : ''}${row.isCriticalPath ? ' is-critical' : ''}${row.isContainer ? ' is-container' : ''}${rowIsRunning ? ' is-running' : ''}`}
        >
          <div
            className="ssis-gantt-label-col"
            style={{ paddingLeft: `${8 + row.depth * 14}px` }}
          >
            {row.hasChildren ? <button
              type="button"
              className="ssis-gantt-twist"
              aria-label={collapsed ? `Expand ${row.name}` : `Collapse ${row.name}`}
              onClick={event => {
                event.stopPropagation()
                toggleCollapse(row.key)
              }}
            >
              <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} />
            </button> : <span className="ssis-gantt-twist-spacer" aria-hidden="true" />}

            <button
              type="button"
              className="ssis-gantt-node-btn"
              title={`${row.name} (${row.kind}) — click to pan ${row.inChildPackage ? 'to the task that calls its package' : 'on canvas'}`}
              onClick={handlePan}
            >
              <Icon name={iconForKind(row.kind)} />
              <span className="ssis-gantt-node-name">{row.name}</span>
              {row.hostOrigin && <span
                className={`ssis-gantt-origin-pill ${row.hostOrigin.toLowerCase().startsWith('remote:') ? 'is-remote' : 'is-local'}`}
                data-testid="ssis-gantt-host-origin-pill"
                title={row.hostOrigin.toLowerCase().startsWith('remote:')
                  ? `Proxied remotely to ${row.hostOrigin}`
                  : 'Executed locally on cross-platform .NET engine'}
              >
                {row.hostOrigin}
              </span>}
              {row.executionCount > 1 && <span className="ssis-gantt-iter-badge" title={`${row.executionCount} loop iterations`}>
                {row.executionCount}x
              </span>}
            </button>
          </div>

          <div
            className="ssis-gantt-track-col"
            onClick={handlePan}
          >
            <div className="ssis-gantt-gridlines" aria-hidden="true">
              <span className="ssis-gantt-gridline" style={{ left: '25%' }} />
              <span className="ssis-gantt-gridline" style={{ left: '50%' }} />
              <span className="ssis-gantt-gridline" style={{ left: '75%' }} />
            </div>

            {showIndividualSpans ? row.spans.map(span => {
              const spanIsRunning = isLive && span.status === 'running'
              const spanEndMs = spanIsRunning ? span.endedAtMs + tickDeltaMs : span.endedAtMs
              const spanDurMs = spanIsRunning ? Math.max(0, spanEndMs - span.startedAtMs) : span.durationMs
              const barStyle = computeBarStyle(span.startedAtMs, spanEndMs)
              const originSuffix = span.hostOrigin ? ` [${span.hostOrigin}]` : ''
              const barTitle = `${row.name}: ${formatPerfDuration(spanDurMs)} (${formatPerfDuration(span.startedAtMs)} to ${formatPerfDuration(spanEndMs)})${originSuffix}${spanIsRunning ? ' [Running]' : ''}${span.isCriticalPath ? ' [Critical Path]' : ''}`
              return <button
                key={span.spanId}
                type="button"
                data-span-status={span.status}
                className={`ssis-gantt-bar tier-${row.heatTier}${span.isCriticalPath ? ' is-critical' : ''}${span.status === 'failed' ? ' is-failed' : ''}${spanIsRunning ? ' is-running' : ''}${row.isContainer ? ' is-container-bar' : ''}`}
                style={barStyle}
                title={barTitle}
                aria-label={barTitle}
                onClick={event => {
                  event.stopPropagation()
                  handlePan()
                }}
              />
            }) : <button
              type="button"
              data-span-status={row.status}
              className={`ssis-gantt-bar tier-${row.heatTier}${row.isCriticalPath ? ' is-critical' : ''}${row.status === 'failed' ? ' is-failed' : ''}${rowIsRunning ? ' is-running' : ''}${row.isContainer ? ' is-container-bar' : ''}`}
              style={computeBarStyle(row.minStartMs, maxEndMs)}
              title={`${row.name}: ${formatPerfDuration(totalDurationMs)} (${row.executionCount} ${row.executionCount === 1 ? 'run' : 'runs'})${rowIsRunning ? ' [Running]' : ''}`}
              aria-label={`${row.name}: ${formatPerfDuration(totalDurationMs)}`}
              onClick={event => {
                event.stopPropagation()
                handlePan()
              }}
            />}
          </div>

          <div className="ssis-gantt-meta-col">
            <span className="ssis-gantt-dur">{formatPerfDuration(totalDurationMs)}</span>
            {deltaText && <span
              className={`ssis-gantt-delta is-${row.regressionSeverity}`}
              title={`Baseline median comparison: ${deltaText}`}
            >
              {deltaText}
            </span>}
            {!deltaText && rpsText && <span className="ssis-gantt-rps" title="Throughput">
              {rpsText}
            </span>}
            {rowIsRunning && <span className="ssis-gantt-running-tag" title="Currently executing">
              Running
            </span>}
            {!rowIsRunning && row.isCriticalPath && <span className="ssis-gantt-crit-tag" title="On Critical Path">
              Crit
            </span>}
          </div>
        </div>
      })}
    </div>}

    {/* Under the rows: it comes and goes with a run, which must not move them. */}
    {snapshot.warnings.length > 0 && <div className="ssis-gantt-warning-strip" role="status">
      <Icon name="info" />
      <div className="ssis-gantt-warning-list">
        {snapshot.warnings.map((warning, idx) => <span key={idx}>{warning}</span>)}
      </div>
    </div>}
  </div>
}
