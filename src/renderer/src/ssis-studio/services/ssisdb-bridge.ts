// Bridge between SSISDB live/historical runs (SQL Workbench) and SSIS Studio:
// - Finds matching open SSIS Studio packages across all open solutions/projects/standalone files.
// - Converts an existing `SsisExecutionModel` (`ssis.execution`) directly into a full `SsisPerfSnapshot`
//   (critical path, peak parallelism, baseline deltas, Data Flow row counts, and Heat Map lookup record)
//   with zero new backend RPCs.
// - Navigates SSIS Studio to the exact Control Flow / Data Flow task by DTSID, package path, or task name.
// - When the package is not open in SSIS Studio, surfaces a non-blocking prompt offering Open / Import in
//   SSIS Studio and automatically applies the navigation + telemetry overlay once the package opens.
import type { VariaApi } from '../../../../shared/contracts'
import { statusLabel } from '../../../../shared/ssis/execution.ts'
import type { SsisExecutionModel, SsisExecutionTask } from '../../../../shared/ssis/schema.ts'
import type { SsisWorkspaceSnapshot } from '../../../../shared/ssis-studio/contracts'
import {
  buildHeatMapRecord,
  computeBaselineDelta,
  computeCriticalPath,
  computeHeatScore,
  computePeakParallelism,
  ssisPerfLimits,
  type RawPerfInterval,
  type SsisPerfDataFlowPathView,
  type SsisPerfNodeMetricView,
  type SsisPerfSnapshot,
  type SsisPerfSpanView
} from '../../../../shared/ssis-studio/perf.ts'
import type { SsisSearchJumpTarget } from '../../../../shared/ssis-studio/search.ts'
import { SnapshotStore } from '../../core/store'
import type { Disposable } from '../../core/types'
import type { WorkspaceService } from '../../services/workspace'
import { deriveLiveParentPath, inferLiveKind } from './perf-tracker'
import type { SsisStudioSnapshot } from './types'
import { activeWorkspacesFromSnapshot } from './workspace-collection'

export interface SsisStudioDeepLinkTarget {
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly executionId: number
  readonly connectionId?: string
  readonly serverLabel?: string
  readonly execution?: SsisExecutionModel
  /** Optional specific task/executable to focus (DTSID, package_path, or task name). */
  readonly taskDtsId?: string
  readonly taskPath?: string
  readonly taskName?: string
  /** Optional Data Flow task & component to focus on the Data Flow canvas. */
  readonly dataFlowTaskName?: string
  readonly dataFlowComponent?: string
  readonly surface?: 'controlFlow' | 'dataFlow'
  /** Open the Parallel Container Gantt Timeline dock alongside the Heat Map overlay. */
  readonly openTimeline?: boolean
}

export interface MatchedStudioPackage {
  readonly solutionId?: string
  readonly projectId?: string
  readonly packageId: string
  readonly packageName: string
  readonly projectName?: string
  readonly score: number
}

export type SsisStudioLinkResult =
  | { readonly status: 'opened'; readonly match: MatchedStudioPackage; readonly appliedTelemetry: boolean }
  | { readonly status: 'prompt'; readonly reason: 'not-open' | 'studio-disabled' }

export interface SsisDbMissingPackagePrompt {
  readonly target: SsisStudioDeepLinkTarget
  readonly reason: 'not-open' | 'studio-disabled'
}

export interface SsisDbBridgeSnapshot {
  readonly prompt: SsisDbMissingPackagePrompt | null
  readonly deferredTarget: SsisStudioDeepLinkTarget | null
  readonly busy: boolean
}

export interface SsisDbBridgeStudioHost {
  getSnapshot(): SsisStudioSnapshot
  subscribe(listener: () => void): () => void
  setActiveSolution(solutionId: string): void
  setPerfSnapshot(packageId: string, snapshot: SsisPerfSnapshot | null, enableHeatMap?: boolean): void
  navigateToSearchTarget(target: SsisSearchJumpTarget, match?: undefined, options?: { readonly openTimeline?: boolean }): void
  openSolution(mode?: 'replace' | 'add'): Promise<SsisWorkspaceSnapshot | undefined>
  openStandalone(mode?: 'replace' | 'add'): Promise<SsisWorkspaceSnapshot | undefined>
  openImportModal(): void
  showNotice?(notice: string): void
}

export interface SsisDbStudioBridgeOptions {
  readonly ssisStudio: SsisDbBridgeStudioHost
  readonly workspace: Pick<WorkspaceService, 'switchTo'> & { readonly ssisEnabled?: boolean }
  readonly api?: Pick<VariaApi, 'executionSsis'>
  readonly newId?: () => string
}

const stripDtsx = (name: string): string => name.trim().replace(/\.dtsx$/i, '').toLowerCase()
const stripDtproj = (name: string): string => name.trim().replace(/\.dtproj$/i, '').toLowerCase()
const basenameOf = (path: string): string => {
  const parts = path.trim().split(/[\\/]/)
  return parts[parts.length - 1] ?? path
}
const normalizeGuid = (raw: string | undefined): string => raw ? raw.trim().replace(/^\{|\}$/g, '').toLowerCase() : ''

/**
 * Searches all open SSIS Studio workspaces (multi-project solutions and standalone packages) for the best
 * match to an SSISDB package (`folder`, `project`, `package`).
 */
export function findMatchingStudioPackage(
  workspaces: readonly SsisWorkspaceSnapshot[],
  target: Pick<SsisStudioDeepLinkTarget, 'project' | 'package'>
): MatchedStudioPackage | undefined {
  const wantedPkg = stripDtsx(target.package)
  const wantedProj = stripDtproj(target.project)
  if (!wantedPkg) return undefined

  let best: MatchedStudioPackage | undefined
  const consider = (candidate: MatchedStudioPackage) => {
    if (!best || candidate.score > best.score) best = candidate
  }

  for (const ws of workspaces) {
    if (ws.kind === 'none') continue
    if (ws.standalonePackage) {
      const standName = stripDtsx(ws.standalonePackage.name)
      const standBase = stripDtsx(basenameOf(ws.standalonePackage.relativePath))
      if (standName === wantedPkg || standBase === wantedPkg) {
        const projMatches = Boolean(wantedProj && stripDtproj(ws.name) === wantedProj)
        consider({
          ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
          packageId: ws.standalonePackage.id,
          packageName: ws.standalonePackage.name,
          projectName: ws.name,
          score: projMatches ? 90 : 60
        })
      }
    }
    for (const proj of ws.projects) {
      if (proj.state !== 'loaded') continue
      const projName = stripDtproj(proj.name)
      const projMatches = Boolean(wantedProj && projName === wantedProj)
      for (const pkg of proj.packages) {
        const pkgName = stripDtsx(pkg.name)
        const pkgBase = stripDtsx(basenameOf(pkg.relativePath))
        if (pkgName === wantedPkg) {
          consider({
            ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
            projectId: proj.id,
            packageId: pkg.id,
            packageName: pkg.name,
            projectName: proj.name,
            score: projMatches ? 100 : 75
          })
        } else if (pkgBase === wantedPkg) {
          consider({
            ...(ws.solutionId ? { solutionId: ws.solutionId } : {}),
            projectId: proj.id,
            packageId: pkg.id,
            packageName: pkg.name,
            projectName: proj.name,
            score: projMatches ? 95 : 70
          })
        }
      }
    }
  }

  return best
}

/** Resolves the canvas jump target for a deep link (prioritizing explicit DTSID -> path -> name -> first failed task). */
export function resolveStudioJumpTarget(
  match: MatchedStudioPackage,
  target: SsisStudioDeepLinkTarget
): SsisSearchJumpTarget {
  const surface: 'controlFlow' | 'dataFlow' = target.surface
    ?? (target.dataFlowComponent ? 'dataFlow' : 'controlFlow')

  let nodeId: string | undefined
  let parentTaskId: string | undefined

  if (surface === 'dataFlow') {
    nodeId = target.dataFlowComponent ?? target.taskDtsId ?? target.taskPath ?? target.taskName
    parentTaskId = target.dataFlowTaskName ?? target.taskPath ?? target.taskName
  } else {
    nodeId = target.taskDtsId ?? target.taskPath ?? target.taskName
    if (!nodeId && target.execution) {
      const firstFailedTask = target.execution.tasks.find(task => task.failed && task.path.split('\\').filter(Boolean).length > 1)
        ?? target.execution.tasks.find(task => task.failed)
      if (firstFailedTask) {
        const withId = firstFailedTask as SsisExecutionTask & { readonly dtsId?: string; readonly executableId?: string }
        nodeId = withId.dtsId ?? withId.executableId ?? firstFailedTask.path ?? firstFailedTask.name
      } else if (target.execution.firstError?.source) {
        nodeId = target.execution.firstError.source
      }
    }
  }

  return {
    ...(match.solutionId ? { solutionId: match.solutionId } : {}),
    ...(match.projectId ? { projectId: match.projectId } : {}),
    packageId: match.packageId,
    surface,
    ...(nodeId ? { nodeId } : {}),
    ...(parentTaskId ? { parentTaskId } : {})
  }
}

function parseIsoMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

function taskStatusString(task: SsisExecutionTask): string {
  if (task.failed) return 'failed'
  if (task.running) return 'running'
  if (task.started === undefined && task.durationMs === undefined && task.runs === 0) return 'skipped'
  return 'succeeded'
}

/**
 * Converts an existing `SsisExecutionModel` (from `ssis.execution`) directly into a full SSIS Studio
 * `SsisPerfSnapshot` suitable for the Control Flow / Data Flow Performance Heat Map and Parallel Container
 * Gantt Timeline, without requiring any new backend RPC.
 */
export function buildPerfSnapshotFromSsisExecution(
  packageId: string,
  model: SsisExecutionModel,
  meta?: { readonly connectionId?: string; readonly serverLabel?: string }
): SsisPerfSnapshot {
  const { overview, tasks, dataFlows = [] } = model
  const taskStarts = tasks.map(t => parseIsoMs(t.started)).filter((v): v is number => v !== undefined)
  const originMs = parseIsoMs(overview.started) ?? (taskStarts.length > 0 ? Math.min(...taskStarts) : 0)
  const serverNowMs = parseIsoMs(overview.now) ?? originMs
  const overviewEndMs = parseIsoMs(overview.ended)

  // Build path-to-nodeId index so container nesting (`\Package\Seq\Task`) links parentNodeId cleanly.
  const pathToNodeId = new Map<string, string>()
  const canonicalIdOf = (task: SsisExecutionTask): string => {
    const withId = task as SsisExecutionTask & { readonly dtsId?: string; readonly executableId?: string }
    const guid = normalizeGuid(withId.dtsId ?? withId.executableId)
    return guid || task.path.trim() || task.name
  }
  for (const task of tasks) {
    const id = canonicalIdOf(task)
    const normPath = task.path.trim().replace(/^\\+|\\+$/g, '').toLowerCase()
    if (normPath && !pathToNodeId.has(normPath)) pathToNodeId.set(normPath, id)
  }

  const isContainerKind = (kind: string) =>
    kind === 'Package' || kind === 'Sequence' || kind === 'ForLoop' || kind === 'ForEachLoop'

  const rawSpans: {
    readonly spanId: string
    readonly nodeId: string
    readonly parentNodeId: string | null
    readonly executableName: string
    readonly executablePath: string
    readonly kind: string
    readonly status: string
    readonly startedAtMs: number
    readonly endedAtMs: number
    readonly durationMs: number
    readonly executionCount: number
    readonly baselineDurationMs: number | null
  }[] = []

  const cappedTasks = tasks.slice(0, ssisPerfLimits.maxSpans)
  cappedTasks.forEach((task, index) => {
    const nodeId = canonicalIdOf(task)
    const parentPath = deriveLiveParentPath(task.path)
    const parentNodeId = parentPath ? (pathToNodeId.get(parentPath.toLowerCase()) ?? parentPath) : null
    const startAbs = parseIsoMs(task.started)
    const endAbs = parseIsoMs(task.ended)
    const startedAtMs = startAbs !== undefined ? Math.max(0, startAbs - originMs) : 0
    const computedDuration = task.durationMs !== undefined
      ? Math.max(0, Math.round(task.durationMs))
      : (startAbs !== undefined && endAbs !== undefined && endAbs >= startAbs)
        ? Math.round(endAbs - startAbs)
        : (task.running && startAbs !== undefined && serverNowMs >= startAbs)
          ? Math.round(serverNowMs - startAbs)
          : 0
    const endedAtMs = endAbs !== undefined && endAbs >= originMs
      ? Math.max(startedAtMs, Math.round(endAbs - originMs))
      : startedAtMs + computedDuration
    const kind = inferLiveKind(task.path, task.name)

    rawSpans.push({
      spanId: `ssisdb-${overview.id}-span-${index}`,
      nodeId,
      parentNodeId: parentNodeId && parentNodeId.toLowerCase() !== nodeId.toLowerCase() ? parentNodeId : null,
      executableName: task.name,
      executablePath: task.path,
      kind,
      status: taskStatusString(task),
      startedAtMs,
      endedAtMs,
      durationMs: computedDuration,
      executionCount: Math.max(1, task.runs || 1),
      baselineDurationMs: task.usualMs ?? null
    })
  })

  const rawIntervals: RawPerfInterval[] = rawSpans.map(s => ({
    spanId: s.spanId,
    nodeId: s.nodeId,
    parentNodeId: s.parentNodeId,
    startedAtMs: s.startedAtMs,
    endedAtMs: s.endedAtMs,
    durationMs: s.durationMs,
    isContainer: isContainerKind(s.kind),
    isPackageRoot: s.kind === 'Package'
  }))

  const critical = computeCriticalPath(rawIntervals)
  const peakParallelism = computePeakParallelism(rawIntervals)
  const maxSpanEnd = rawIntervals.reduce((acc, s) => Math.max(acc, s.endedAtMs), 0)
  const overviewDurMs = overviewEndMs !== undefined && overviewEndMs >= originMs
    ? Math.round(overviewEndMs - originMs)
    : maxSpanEnd
  const totalDurationMs = Math.max(overviewDurMs, maxSpanEnd)

  const leafDurations = rawSpans.filter(s => s.kind !== 'Package').map(s => s.durationMs)
  const maxNodeDuration = leafDurations.length > 0 ? Math.max(1, ...leafDurations) : Math.max(1, totalDurationMs)

  const spans: SsisPerfSpanView[] = rawSpans.map(s => {
    const delta = computeBaselineDelta(s.durationMs, s.baselineDurationMs)
    return {
      spanId: s.spanId,
      nodeId: s.nodeId,
      parentNodeId: s.parentNodeId,
      matchedNodeId: s.nodeId,
      surface: 'controlFlow',
      dataFlowTaskId: null,
      executableName: s.executableName,
      executablePath: s.executablePath,
      kind: s.kind,
      status: s.status,
      startedAtMs: s.startedAtMs,
      endedAtMs: s.endedAtMs,
      durationMs: s.durationMs,
      executionCount: s.executionCount,
      isCriticalPath: critical.criticalSpanIds.has(s.spanId),
      baselineDurationMs: delta.baselineDurationMs,
      deltaMs: delta.deltaMs,
      deltaPercent: delta.deltaPercent,
      regressionSeverity: delta.regressionSeverity,
      rowsProcessed: null,
      rowsPerSec: null
    }
  })

  // Aggregate Data Flow rows per task so Control Flow Data Flow tasks also display throughput.
  const rowsByTaskName = new Map<string, number>()
  const dataFlowPaths: SsisPerfDataFlowPathView[] = []
  let totalRowsProcessed = 0
  const taskByLowerName = new Map(rawSpans.map(s => [s.executableName.trim().toLowerCase(), s]))

  for (const flow of dataFlows.slice(0, ssisPerfLimits.maxDataFlowPaths)) {
    const matchedTask = taskByLowerName.get(flow.task.trim().toLowerCase())
    totalRowsProcessed += flow.rowsSent
    const tKey = flow.task.trim().toLowerCase()
    rowsByTaskName.set(tKey, Math.max(rowsByTaskName.get(tKey) ?? 0, flow.rowsSent))
    dataFlowPaths.push({
      taskName: flow.task,
      matchedTaskId: matchedTask?.nodeId ?? null,
      pathName: flow.path,
      sourceComponent: flow.sourceComponent,
      destinationComponent: flow.destinationComponent,
      rowsSent: flow.rowsSent,
      buffers: flow.buffers
    })
  }

  const nodeMetrics: SsisPerfNodeMetricView[] = rawSpans.map(s => {
    const isCrit = critical.criticalNodeIds.has(s.nodeId)
    const { intensity, heatTier } = computeHeatScore(s.durationMs, maxNodeDuration, s.status, isCrit)
    const delta = computeBaselineDelta(s.durationMs, s.baselineDurationMs)
    const durationShare = totalDurationMs > 0
      ? Math.max(0, Math.min(1, Math.round((s.durationMs / totalDurationMs) * 10_000) / 10_000))
      : 0
    const taskRows = rowsByTaskName.get(s.executableName.trim().toLowerCase()) ?? null
    const rowsPerSec = taskRows !== null && s.durationMs > 0
      ? Math.round((taskRows * 1000 / s.durationMs) * 100) / 100
      : null
    return {
      nodeId: s.nodeId,
      matchedNodeId: s.nodeId,
      parentNodeId: s.parentNodeId,
      surface: 'controlFlow',
      dataFlowTaskId: null,
      executableName: s.executableName,
      executablePath: s.executablePath,
      kind: s.kind,
      status: s.status,
      minStartMs: s.startedAtMs,
      maxEndMs: s.endedAtMs,
      totalDurationMs: s.durationMs,
      executionCount: s.executionCount,
      heatIntensity: intensity,
      heatTier,
      durationShare,
      isCriticalPath: isCrit,
      baselineDurationMs: delta.baselineDurationMs,
      deltaMs: delta.deltaMs,
      deltaPercent: delta.deltaPercent,
      regressionSeverity: delta.regressionSeverity,
      rowsProcessed: taskRows,
      rowsPerSec
    }
  })

  // Also synthesize Data Flow component metrics from `dataFlows` so Data Flow canvas heat map lights up.
  if (dataFlowPaths.length > 0) {
    const compRows = new Map<string, { readonly name: string; readonly task?: typeof rawSpans[number]; rows: number }>()
    for (const p of dataFlowPaths) {
      const task = taskByLowerName.get(p.taskName.trim().toLowerCase())
      const taskKey = task?.nodeId.toLowerCase() ?? p.taskName.trim().toLowerCase()
      for (const compName of [p.sourceComponent, p.destinationComponent]) {
        if (!compName) continue
        const key = `${taskKey}\0${compName.trim().toLowerCase()}`
        const existing = compRows.get(key)
        if (existing) existing.rows = Math.max(existing.rows, p.rowsSent)
        else compRows.set(key, { name: compName, ...(task ? { task } : {}), rows: p.rowsSent })
      }
    }
    const maxCompRows = Math.max(1, ...[...compRows.values()].map(v => v.rows))
    for (const entry of compRows.values()) {
      const compDurationMs = entry.task && entry.task.durationMs > 0 ? entry.task.durationMs : totalDurationMs
      const { intensity, heatTier } = computeHeatScore(entry.rows, maxCompRows, entry.task?.status ?? 'succeeded', false)
      const rps = compDurationMs > 0 ? Math.round((entry.rows * 1000 / compDurationMs) * 100) / 100 : null
      nodeMetrics.push({
        nodeId: entry.task ? `${entry.task.nodeId}::${entry.name}` : entry.name,
        matchedNodeId: entry.name,
        parentNodeId: entry.task?.nodeId ?? null,
        surface: 'dataFlow',
        dataFlowTaskId: entry.task?.nodeId ?? null,
        executableName: entry.name,
        executablePath: null,
        kind: 'DataFlowComponent',
        status: entry.task?.status ?? 'succeeded',
        minStartMs: entry.task?.startedAtMs ?? 0,
        maxEndMs: entry.task?.endedAtMs ?? totalDurationMs,
        totalDurationMs: compDurationMs,
        executionCount: entry.task?.executionCount ?? 1,
        heatIntensity: intensity,
        heatTier,
        durationShare: Math.round((entry.rows / maxCompRows) * 10_000) / 10_000,
        isCriticalPath: false,
        baselineDurationMs: null,
        deltaMs: null,
        deltaPercent: null,
        regressionSeverity: 'none',
        rowsProcessed: entry.rows,
        rowsPerSec: rps
      })
    }
  }

  const label = statusLabel(overview.status)
  const warnings: string[] = []
  if (model.tasksTruncated || tasks.length > ssisPerfLimits.maxSpans) {
    warnings.push(`SSISDB execution #${overview.id} truncated tasks at ${cappedTasks.length.toLocaleString('en-US')} spans.`)
  }

  return {
    source: 'ssisdb',
    isLive: false,
    packageId,
    executionId: overview.id,
    ...(meta?.connectionId ? { connectionId: meta.connectionId } : {}),
    ...(meta?.serverLabel ?? overview.server ? { serverLabel: meta?.serverLabel ?? overview.server } : {}),
    folder: overview.folder,
    project: overview.project,
    packageName: overview.package,
    status: label.toLowerCase(),
    statusLabel: label,
    capturedAt: overview.ended ?? overview.started ?? overview.now,
    totalDurationMs,
    criticalPathMs: critical.criticalPathMs,
    peakParallelism,
    totalRowsProcessed,
    spansTruncated: model.tasksTruncated || tasks.length > ssisPerfLimits.maxSpans,
    totalSpanCount: tasks.length,
    matchedNodeCount: rawSpans.length,
    unmatchedNodeCount: 0,
    warnings,
    spans,
    nodeMetrics,
    dataFlowPaths,
    heatMapByNodeId: buildHeatMapRecord(nodeMetrics)
  }
}

/**
 * Coordinates deep linking from SSISDB Run Pages & Execution Comparisons into SSIS Studio,
 * automatically applying Heat Map + Gantt Timeline telemetry and handling the missing-package prompt flow.
 */
export class SsisDbStudioBridge extends SnapshotStore<SsisDbBridgeSnapshot> implements Disposable {
  private readonly newId: () => string
  private readonly stopStudioWatch: () => void
  private disposed = false

  constructor(private readonly options: SsisDbStudioBridgeOptions) {
    super({ prompt: null, deferredTarget: null, busy: false })
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.stopStudioWatch = options.ssisStudio.subscribe(() => {
      if (this.disposed) return
      const deferred = this.getSnapshot().deferredTarget
      if (!deferred) return
      const workspaces = activeWorkspacesFromSnapshot(this.options.ssisStudio.getSnapshot())
      const match = findMatchingStudioPackage(workspaces, deferred)
      if (!match) return
      this.publish({ prompt: null, deferredTarget: null, busy: false })
      void this.applyMatchedLink(match, deferred)
    })
  }

  /** Opens the matching package in SSIS Studio with Heat Map telemetry, or prompts to open/import it if not open. */
  async openInStudio(target: SsisStudioDeepLinkTarget): Promise<SsisStudioLinkResult> {
    if (this.disposed) return { status: 'prompt', reason: 'studio-disabled' }
    if (this.options.workspace.ssisEnabled === false) {
      this.publish({ prompt: { target, reason: 'studio-disabled' }, deferredTarget: null, busy: false })
      return { status: 'prompt', reason: 'studio-disabled' }
    }
    const workspaces = activeWorkspacesFromSnapshot(this.options.ssisStudio.getSnapshot())
    const match = findMatchingStudioPackage(workspaces, target)
    if (!match) {
      this.publish({ prompt: { target, reason: 'not-open' }, deferredTarget: null, busy: false })
      return { status: 'prompt', reason: 'not-open' }
    }
    const appliedTelemetry = await this.applyMatchedLink(match, target)
    return { status: 'opened', match, appliedTelemetry }
  }

  /** User chose "Open Solution / Project…" from the missing-package prompt. */
  async locateSolutionForPrompt(): Promise<void> {
    const prompt = this.getSnapshot().prompt
    if (!prompt || this.disposed) return
    const target = prompt.target
    this.publish({ prompt: null, deferredTarget: target, busy: true })
    this.options.workspace.switchTo('ssis')
    try {
      const opened = await this.options.ssisStudio.openSolution('add')
      if (!this.disposed && !opened) {
        // User cancelled file picker; clear deferred target so unrelated future opens aren't hijacked.
        if (this.getSnapshot().deferredTarget === target) {
          this.publish({ prompt: null, deferredTarget: null, busy: false })
        }
      } else if (!this.disposed) {
        this.patchBusy(false)
      }
    } catch {
      if (!this.disposed) this.publish({ prompt: null, deferredTarget: null, busy: false })
    }
  }

  /** User chose "Open Standalone .dtsx…" from the missing-package prompt. */
  async locateStandaloneForPrompt(): Promise<void> {
    const prompt = this.getSnapshot().prompt
    if (!prompt || this.disposed) return
    const target = prompt.target
    this.publish({ prompt: null, deferredTarget: target, busy: true })
    this.options.workspace.switchTo('ssis')
    try {
      const opened = await this.options.ssisStudio.openStandalone('add')
      if (!this.disposed && !opened) {
        if (this.getSnapshot().deferredTarget === target) {
          this.publish({ prompt: null, deferredTarget: null, busy: false })
        }
      } else if (!this.disposed) {
        this.patchBusy(false)
      }
    } catch {
      if (!this.disposed) this.publish({ prompt: null, deferredTarget: null, busy: false })
    }
  }

  /** User chose "Import from SSISDB or .ispac…" from the missing-package prompt. */
  openImportForPrompt(): void {
    const prompt = this.getSnapshot().prompt
    if (!prompt || this.disposed) return
    this.publish({ prompt: null, deferredTarget: prompt.target, busy: false })
    this.options.workspace.switchTo('ssis')
    this.options.ssisStudio.openImportModal()
  }

  dismissPrompt(): void {
    if (this.disposed) return
    this.publish({ ...this.getSnapshot(), prompt: null })
  }

  clearDeferredTarget(): void {
    if (this.disposed) return
    this.publish({ ...this.getSnapshot(), deferredTarget: null, busy: false })
  }

  private patchBusy(busy: boolean): void {
    const cur = this.getSnapshot()
    if (cur.busy !== busy) this.publish({ ...cur, busy })
  }

  private async applyMatchedLink(match: MatchedStudioPackage, target: SsisStudioDeepLinkTarget): Promise<boolean> {
    let execution = target.execution
    if (!execution && target.connectionId && this.options.api?.executionSsis) {
      this.patchBusy(true)
      try {
        const res = await this.options.api.executionSsis({
          connectionId: target.connectionId,
          requestId: this.newId(),
          executionId: target.executionId
        })
        if (res.ok && res.value.model) execution = res.value.model
      } catch {
        // Best-effort telemetry fetch; still navigate to the package & task.
      } finally {
        if (!this.disposed) this.patchBusy(false)
      }
    }
    if (this.disposed) return false

    this.options.workspace.switchTo('ssis')
    if (match.solutionId) this.options.ssisStudio.setActiveSolution(match.solutionId)

    let appliedTelemetry = false
    if (execution) {
      const perfSnapshot = buildPerfSnapshotFromSsisExecution(match.packageId, execution, {
        ...(target.connectionId ? { connectionId: target.connectionId } : {}),
        ...(target.serverLabel ? { serverLabel: target.serverLabel } : {})
      })
      this.options.ssisStudio.setPerfSnapshot(match.packageId, perfSnapshot, true)
      appliedTelemetry = true
    }

    const jumpTarget = resolveStudioJumpTarget(match, { ...target, ...(execution ? { execution } : {}) })
    this.options.ssisStudio.navigateToSearchTarget(jumpTarget, undefined, { openTimeline: target.openTimeline !== false })
    return appliedTelemetry
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopStudioWatch()
    this.clearListeners()
  }
}
