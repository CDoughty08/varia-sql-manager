import {
  ssisDataViewerLimits,
  ssisExecutionLimits,
  type SsisActiveExecutionSnapshot,
  type SsisExecutionEvent,
  type SsisExecutionLogEntry,
  type SsisNodeExecutionStatus,
  type SsisPathRowCountUpdate
} from '../../../../shared/ssis-studio/execution'
import {
  buildLocalPerfSnapshot,
  ssisPerfLimits,
  type SsisPerfSnapshot
} from '../../../../shared/ssis-studio/perf'
import type { SsisLiveDataViewerState } from '../DataViewerPanel'
import {
  buildFinalFallbackPerfSnapshot,
  buildLiveSnapshotFromTracker,
  deriveLiveParentPath,
  indexPackageExecutablesMeta,
  inferLiveKind,
  type LiveNodeMeta,
  type LivePerfRunTracker,
  type MutableLiveSpan
} from './perf-tracker'
import type { SsisPackageExecutionState, SsisStudioSnapshot } from './types'
import { activeWorkspacesFromSnapshot, collectMultiWorkspaceValidIds } from './workspace-collection'

export { indexPackageExecutablesMeta, type LiveNodeMeta, type LivePerfRunTracker }

export interface ExecutionReducerCallbacks {
  readonly isWorkspaceEverOpened: () => boolean
  readonly trackLocalLongRun: (runId: string, packageName: string) => void
  readonly releaseLocalLongRun: (runId: string) => void
}

const isProblem = (entry: SsisExecutionLogEntry) => entry.level === 'error' || entry.level === 'warning'

/**
 * The log within its limit. The newest quarter always stays; before it, each task's and container's first and latest lines
 * outlast the errors and warnings, and those outlast everything else, so the lines of a long loop push out neither the group
 * of a container that is still running nor the reason a task failed. The output lists its groups by their first lines, so
 * keeping those keeps the order they started in.
 */
export function boundedLog(entries: readonly SsisExecutionLogEntry[], limit: number = ssisExecutionLimits.maxLogEntries): readonly SsisExecutionLogEntry[] {
  let excess = entries.length - limit
  if (excess <= 0) return entries
  const older = entries.slice(0, entries.length - Math.ceil(limit / 4)), newest = entries.slice(older.length)
  const ends = new Set<SsisExecutionLogEntry>(), first = new Map<string, SsisExecutionLogEntry>()
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!, source = `${entry.hostOrigin ?? ''}\0${entry.source.toLowerCase()}`
    if (!first.has(source)) ends.add(entry)
    first.set(source, entry)
  }
  for (const entry of first.values()) ends.add(entry)
  const drop = (from: readonly SsisExecutionLogEntry[], stays: (entry: SsisExecutionLogEntry) => boolean) => from.filter(entry => stays(entry) || excess-- <= 0)
  const kept = drop(drop(older, entry => isProblem(entry) || ends.has(entry)), entry => ends.has(entry))
  return [...kept.slice(Math.max(0, excess)), ...newest]
}

function closeOpenSpans(
  openStack: MutableLiveSpan[] | undefined,
  closeAtMs: number,
  syntheticEnd: boolean
): MutableLiveSpan | undefined {
  if (!openStack || openStack.length === 0) return undefined
  let lastClosed: MutableLiveSpan | undefined
  for (const open of openStack) {
    open.status = 'succeeded'
    open.endedAtMs = Math.max(open.startedAtMs, closeAtMs)
    open.durationMs = Math.max(0, open.endedAtMs - open.startedAtMs)
    open.syntheticEnd = syntheticEnd
    lastClosed = open
  }
  openStack.length = 0
  return lastClosed
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.max(a, b)
}

function recordHostClosedEnd(tracker: LivePerfRunTracker, nodeKey: string, endMs: number): void {
  const prev = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
  if (prev === undefined || endMs > prev) tracker.lastHostClosedEndByNodeKey.set(nodeKey, endMs)
}

function recordSyntheticClosedSpan(tracker: LivePerfRunTracker, nodeKey: string, span: MutableLiveSpan): void {
  if (!span.syntheticEnd || span.endedAtMs === null) return
  if (!span.hasHostStart) {
    const prev = tracker.maxRendererClosedEndByNodeKey.get(nodeKey)
    if (prev === undefined || span.endedAtMs > prev) tracker.maxRendererClosedEndByNodeKey.set(nodeKey, span.endedAtMs)
  }
  if (span.endedAtMs <= span.startedAtMs) return
  const existing = tracker.lastSyntheticSpanByNodeKey.get(nodeKey)
  if (existing?.syntheticEnd && existing.hasHostStart && !span.hasHostStart) return
  tracker.lastSyntheticSpanByNodeKey.set(nodeKey, span)
}

function trimSyntheticClosedSpan(
  tracker: LivePerfRunTracker,
  nodeKey: string,
  nextHostStartMs: number
): void {
  const span = tracker.lastSyntheticSpanByNodeKey.get(nodeKey)
  if (!span?.syntheticEnd || span.endedAtMs === null) return
  if (span.endedAtMs > nextHostStartMs && span.startedAtMs <= nextHostStartMs) {
    span.endedAtMs = nextHostStartMs
    span.durationMs = Math.max(0, nextHostStartMs - span.startedAtMs)
    span.syntheticEnd = false
    tracker.lastSyntheticSpanByNodeKey.delete(nodeKey)
    recordHostClosedEnd(tracker, nodeKey, nextHostStartMs)
  }
}

function writeNodeStatusKeys(
  target: Record<string, SsisNodeExecutionStatus>,
  u: { readonly executableId?: string; readonly refId?: string; readonly name?: string; readonly status: SsisNodeExecutionStatus }
): void {
  for (const key of [u.executableId, u.refId, u.name]) {
    if (key) { target[key] = u.status; target[key.toLowerCase()] = u.status }
  }
}

/**
 * Coalesced multi-solution execution telemetry reducer, validating events against the UNION
 * of all open workspaces so running Solution A never loses events when Solution B opens.
 */
export class SsisExecutionEventReducer {
  readonly packageNodeMetaByPackage = new Map<string, ReadonlyMap<string, LiveNodeMeta>>()
  readonly livePerfRunsByPackage = new Map<string, LivePerfRunTracker>()
  readonly tombstonedViewers = new Set<string>()
  readonly tombstonedRunPackages = new Set<string>()

  constructor(private readonly callbacks: ExecutionReducerCallbacks) {}

  rememberViewerTombstone(runId: string, viewerId?: string, packageId?: string): void {
    if (!runId) return
    if (this.tombstonedViewers.size > 2000) this.tombstonedViewers.clear()
    if (this.tombstonedRunPackages.size > 500) this.tombstonedRunPackages.clear()
    if (viewerId) this.tombstonedViewers.add(`${runId}\0${viewerId}`)
    else if (packageId) this.tombstonedRunPackages.add(`${runId}\0${packageId}`)
  }

  isViewerTombstoned(runId: string, viewerId: string, packageId: string): boolean {
    return this.tombstonedViewers.has(`${runId}\0${viewerId}`) || this.tombstonedRunPackages.has(`${runId}\0${packageId}`)
  }

  ensureLivePerfTracker(
    packageId: string,
    runId: string,
    packageName: string,
    startedAtMs: number,
    status: 'starting' | 'paused' | 'running'
  ): LivePerfRunTracker {
    const existing = this.livePerfRunsByPackage.get(packageId)
    if (existing && existing.runId === runId) {
      if (packageName) existing.packageName = packageName
      existing.status = status
      return existing
    }
    const created: LivePerfRunTracker = {
      runId,
      packageId,
      packageName,
      startedAtMs,
      status,
      spans: [],
      activeByNodeKey: new Map(),
      lastClosedSpanByNodeKey: new Map(),
      lastSyntheticSpanByNodeKey: new Map(),
      lastHostClosedEndByNodeKey: new Map(),
      maxRendererClosedEndByNodeKey: new Map(),
      iterCountByNodeKey: new Map(),
      totalSpanCount: 0,
      spansTruncated: false
    }
    this.livePerfRunsByPackage.set(packageId, created)
    return created
  }

  buildLiveSnapshotFromTracker(
    tracker: LivePerfRunTracker,
    pathRowCounts?: Readonly<Record<string, SsisPathRowCountUpdate>>,
    nowMs = Date.now()
  ): SsisPerfSnapshot {
    return buildLiveSnapshotFromTracker(tracker, pathRowCounts, nowMs)
  }

  private resolveLiveNodeMeta(packageId: string, keys: readonly (string | undefined)[]): LiveNodeMeta | undefined {
    const table = this.packageNodeMetaByPackage.get(packageId)
    if (!table) return undefined
    for (const raw of keys) {
      if (!raw) continue
      const trimmed = raw.trim().toLowerCase()
      if (!trimmed) continue
      const direct = table.get(trimmed)
      if (direct) return direct
      const byStripped = table.get(trimmed.replace(/^\\+|\\+$/g, ''))
      if (byStripped) return byStripped
    }
    return undefined
  }

  hydrateActiveExecutions(
    curSnap: SsisStudioSnapshot,
    active: readonly SsisActiveExecutionSnapshot[]
  ): Partial<SsisStudioSnapshot> {
    const nextMap = { ...curSnap.executionsByPackage }
    const nextPerf = { ...curSnap.perfByPackage }
    let perfUpdated = false
    for (const snap of active) {
      const startedAtMs = Date.parse(snap.startedAt) || Date.now()
      nextMap[snap.packageId] = {
        runId: snap.runId,
        packageId: snap.packageId,
        packageName: snap.packageName,
        scope: snap.scope,
        status: snap.status,
        targetBand: snap.targetBand,
        ...(snap.targetKind ? { targetKind: snap.targetKind } : {}),
        startedAtMs,
        ...(snap.ssisHostPid !== undefined ? { ssisHostPid: snap.ssisHostPid } : {}),
        ...(snap.scriptProxyPid !== undefined ? { scriptProxyPid: snap.scriptProxyPid } : {}),
        ...(snap.pauseMessage ? { pauseMessage: snap.pauseMessage } : {}),
        nodeStatuses: {},
        pathRowCounts: {},
        logs: [],
        errorCount: 0,
        warningCount: 0,
        droppedCount: 0
      }
      if (snap.status === 'starting' || snap.status === 'paused' || snap.status === 'running') {
        this.callbacks.trackLocalLongRun(snap.runId, snap.packageName)
        const tracker = this.ensureLivePerfTracker(snap.packageId, snap.runId, snap.packageName, startedAtMs, snap.status)
        nextPerf[snap.packageId] = buildLiveSnapshotFromTracker(tracker)
        perfUpdated = true
      }
    }
    return { executionsByPackage: nextMap, ...(perfUpdated ? { perfByPackage: nextPerf } : {}) }
  }

  reduceExecutionEventBatch(initialSnap: SsisStudioSnapshot, events: readonly SsisExecutionEvent[]): SsisStudioSnapshot {
    const openWorkspaces = activeWorkspacesFromSnapshot(initialSnap)
    const { validPackageIds } = collectMultiWorkspaceValidIds(openWorkspaces)
    let execMap: Record<string, SsisPackageExecutionState> | null = null
    let perfMap: Record<string, SsisPerfSnapshot> | null = null
    let liveViewersMap: Record<string, Readonly<Record<string, SsisLiveDataViewerState>>> | null = null
    const dirtyPerfPackages = new Set<string>()
    // A long loop sends thousands of small log events in one batch: they are collected in one array and cut to the limit
    // once, not once per event.
    const batchLogs = new Map<string, SsisExecutionLogEntry[]>()
    const withinLimit = (state: SsisPackageExecutionState): SsisPackageExecutionState => {
      const logs = boundedLog(state.logs)
      return logs === state.logs ? state : { ...state, logs, trimmedCount: (state.trimmedCount ?? 0) + state.logs.length - logs.length }
    }
    const getExecMap = () => execMap ?? (execMap = { ...initialSnap.executionsByPackage })
    const getPerfMap = () => perfMap ?? (perfMap = { ...initialSnap.perfByPackage })
    const getLiveViewersMap = () => liveViewersMap ?? (liveViewersMap = { ...initialSnap.liveViewersByPackage })

    for (const event of events) {
      const stalePackage = openWorkspaces.length > 0 ? !validPackageIds.has(event.packageId) : this.callbacks.isWorkspaceEverOpened()
      if (stalePackage || this.tombstonedRunPackages.has(`${event.runId}\0${event.packageId}`)) {
        if (event.type === 'completed') this.callbacks.releaseLocalLongRun(event.runId)
        continue
      }
      if (event.type === 'viewerMeta' || event.type === 'viewerBatch' || event.type === 'viewerStatus' || event.type === 'viewerOmitted') {
        this.reduceViewerEvent(event, getLiveViewersMap)
        continue
      }

      const curMap = getExecMap()
      const prev = curMap[event.packageId]
      const base: SsisPackageExecutionState = prev && prev.runId === event.runId ? prev : {
        runId: event.runId,
        packageId: event.packageId,
        packageName: event.type === 'started' ? event.packageName : (prev?.packageName ?? ''),
        scope: event.type === 'started' || event.type === 'paused' ? event.scope : (prev?.scope ?? 'package'),
        status: 'running',
        startedAtMs: Date.now(),
        nodeStatuses: {},
        pathRowCounts: {},
        logs: [],
        errorCount: 0,
        warningCount: 0,
        droppedCount: 0
      }

      let next: SsisPackageExecutionState = base
      switch (event.type) {
        case 'started': {
          this.tombstonedRunPackages.delete(`${event.runId}\0${event.packageId}`)
          this.callbacks.trackLocalLongRun(event.runId, event.packageName)
          const skippedMap: Record<string, SsisNodeExecutionStatus> = { ...base.nodeStatuses }
          for (const id of event.skippedExecutableIds) {
            skippedMap[id] = 'skipped'
            skippedMap[id.toLowerCase()] = 'skipped'
          }
          next = { ...base, packageName: event.packageName, scope: event.scope, targetBand: event.targetBand, ...(event.targetKind ? { targetKind: event.targetKind } : {}), status: 'running', ssisHostPid: event.ssisHostPid, nodeStatuses: skippedMap }
          this.ensureLivePerfTracker(event.packageId, event.runId, event.packageName, next.startedAtMs, 'running')
          dirtyPerfPackages.add(event.packageId)
          break
        }
        case 'paused': {
          this.callbacks.trackLocalLongRun(event.runId, base.packageName)
          next = {
            ...base,
            status: 'paused',
            targetBand: event.targetBand,
            ...(event.targetKind ? { targetKind: event.targetKind } : {}),
            scope: event.scope,
            ssisHostPid: event.ssisHostPid,
            ...(event.scriptProxyPid !== undefined ? { scriptProxyPid: event.scriptProxyPid } : {}),
            pauseMessage: event.message
          }
          this.ensureLivePerfTracker(event.packageId, event.runId, next.packageName, next.startedAtMs, 'paused')
          dirtyPerfPackages.add(event.packageId)
          break
        }
        case 'resumed': {
          next = { ...base, status: 'running', ssisHostPid: event.ssisHostPid, pauseMessage: undefined }
          this.ensureLivePerfTracker(event.packageId, event.runId, next.packageName, next.startedAtMs, 'running')
          dirtyPerfPackages.add(event.packageId)
          break
        }
        case 'scriptProxy':
          next = { ...base, ssisHostPid: event.ssisHostPid, scriptProxyPid: event.scriptProxyPid }
          break
        case 'nodeStatus': {
          next = { ...base, nodeStatuses: this.reduceNodeStatusEvent(event, base) }
          dirtyPerfPackages.add(event.packageId)
          break
        }
        case 'rowCounts': {
          const updated: Record<string, SsisPathRowCountUpdate> = { ...base.pathRowCounts }
          for (const u of event.updates) {
            const keys = [u.pathId, u.pathName, u.sourceName && u.destName ? `${u.sourceName}->${u.destName}` : undefined, !u.pathId && !u.destName ? u.sourceName : undefined].filter((k): k is string => !!k)
            for (const key of keys) { updated[key] = u; updated[key.toLowerCase()] = u }
          }
          next = { ...base, pathRowCounts: updated }
          const tracker = this.livePerfRunsByPackage.get(event.packageId)
          if (tracker && tracker.runId === event.runId) dirtyPerfPackages.add(event.packageId)
          break
        }
        case 'log': {
          let addedErrors = 0
          let addedWarnings = 0
          for (const e of event.entries) {
            if (e.level === 'error') addedErrors++
            else if (e.level === 'warning') addedWarnings++
          }
          let logs = batchLogs.get(event.packageId)
          if (!logs || logs !== base.logs) batchLogs.set(event.packageId, logs = [...base.logs])
          for (const e of event.entries) logs.push(e)
          next = {
            ...base,
            logs,
            errorCount: base.errorCount + addedErrors,
            warningCount: base.warningCount + addedWarnings,
            droppedCount: event.droppedCount !== undefined ? Math.max(base.droppedCount, event.droppedCount) : base.droppedCount
          }
          if (logs.length > ssisExecutionLimits.maxLogEntries * 4) next = withinLimit(next)
          break
        }
        case 'completed': {
          this.callbacks.releaseLocalLongRun(event.runId)
          const tracker = this.livePerfRunsByPackage.get(event.packageId)
          const matchingTracker = tracker && tracker.runId === event.runId ? tracker : undefined
          if (matchingTracker) this.livePerfRunsByPackage.delete(event.packageId)
          dirtyPerfPackages.delete(event.packageId)

          const settledNodes: Record<string, SsisNodeExecutionStatus> = {}
          for (const [k, v] of Object.entries(base.nodeStatuses)) settledNodes[k] = v === 'running' ? event.status : v
          const settledRowCounts: Record<string, SsisPathRowCountUpdate> = {}
          for (const [k, v] of Object.entries(base.pathRowCounts)) settledRowCounts[k] = v.active ? { ...v, active: false } : v
          next = {
            ...base,
            status: event.status,
            finishedAtMs: Date.now(),
            elapsedMs: event.elapsedMs,
            ...(event.ssisHostPid !== undefined ? { ssisHostPid: event.ssisHostPid } : {}),
            ...(event.scriptProxyPid !== undefined ? { scriptProxyPid: event.scriptProxyPid } : {}),
            pauseMessage: undefined,
            nodeStatuses: settledNodes,
            pathRowCounts: settledRowCounts,
            errorCount: Math.max(base.errorCount, event.errorCount),
            warningCount: Math.max(base.warningCount, event.warningCount),
            droppedCount: Math.max(base.droppedCount, event.droppedEvents),
            summary: event.message
          }
          const hasPerf = (event.spans && event.spans.length > 0) || (event.nodeStats && event.nodeStats.length > 0)
          const nextPerfSnapshot = hasPerf
            ? buildLocalPerfSnapshot({
                packageId: event.packageId,
                packageName: base.packageName,
                runId: event.runId,
                status: event.status,
                elapsedMs: event.elapsedMs,
                spans: event.spans ?? [],
                nodeStats: event.nodeStats ?? [],
                spansTruncated: event.spansTruncated === true,
                totalSpanCount: event.totalSpanCount ?? (event.spans?.length ?? 0),
                pathRowCounts: settledRowCounts
              })
            : matchingTracker
              ? buildFinalFallbackPerfSnapshot(matchingTracker, event.status, event.elapsedMs, settledRowCounts)
              : undefined
          if (nextPerfSnapshot) getPerfMap()[event.packageId] = nextPerfSnapshot
          break
        }
      }
      curMap[event.packageId] = next
    }

    for (const packageId of batchLogs.keys()) getExecMap()[packageId] = withinLimit(getExecMap()[packageId]!)

    if (dirtyPerfPackages.size > 0) {
      const nowMs = Date.now()
      for (const packageId of dirtyPerfPackages) {
        const tracker = this.livePerfRunsByPackage.get(packageId)
        const exec = (execMap ?? initialSnap.executionsByPackage)[packageId]
        if (tracker && exec && tracker.runId === exec.runId) {
          getPerfMap()[packageId] = buildLiveSnapshotFromTracker(tracker, exec.pathRowCounts, nowMs)
        }
      }
    }

    if (!execMap && !perfMap && !liveViewersMap) return initialSnap
    return {
      ...initialSnap,
      ...(execMap ? { executionsByPackage: execMap } : {}),
      ...(perfMap ? { perfByPackage: perfMap } : {}),
      ...(liveViewersMap ? { liveViewersByPackage: liveViewersMap } : {})
    }
  }

  private reduceViewerEvent(
    event: Extract<SsisExecutionEvent, { readonly type: 'viewerMeta' | 'viewerBatch' | 'viewerStatus' | 'viewerOmitted' }>,
    getLiveViewersMap: () => Record<string, Readonly<Record<string, SsisLiveDataViewerState>>>
  ): void {
    if (this.isViewerTombstoned(event.runId, event.viewerId, event.packageId)) return
    const liveAll = getLiveViewersMap()
    const pkgViewers = liveAll[event.packageId] ?? {}
    const prevViewer = pkgViewers[event.viewerId]
    if (event.type === 'viewerMeta') {
      liveAll[event.packageId] = {
        ...pkgViewers,
        [event.viewerId]: {
          runId: event.runId,
          viewerId: event.viewerId,
          taskId: event.taskId,
          pathId: event.pathId,
          pathName: event.pathName,
          state: event.paused ? 'paused' : 'streaming',
          iterationIndex: event.iterationIndex,
          columns: event.columns,
          rows: prevViewer && prevViewer.runId === event.runId ? prevViewer.rows : [],
          totalRowsSeen: prevViewer && prevViewer.runId === event.runId ? prevViewer.totalRowsSeen : 0,
          rowsSampled: prevViewer && prevViewer.runId === event.runId ? prevViewer.rowsSampled : 0,
          truncatedCells: prevViewer && prevViewer.runId === event.runId ? prevViewer.truncatedCells : 0,
          optimizedOutCount: event.optimizedOutCount,
          columnsTruncated: event.columnsTruncated,
          rowsCapped: prevViewer && prevViewer.runId === event.runId ? prevViewer.rowsCapped : false,
          bytesCapped: prevViewer && prevViewer.runId === event.runId ? prevViewer.bytesCapped : false,
          omittedRows: prevViewer && prevViewer.runId === event.runId ? prevViewer.omittedRows : 0,
          paused: event.paused,
          endOfRowset: false,
          lastSeq: prevViewer && prevViewer.runId === event.runId ? prevViewer.lastSeq : 0
        }
      }
    } else if (event.type === 'viewerBatch') {
      const existingRows = prevViewer && prevViewer.runId === event.runId ? prevViewer.rows : []
      const remaining = Math.max(0, ssisDataViewerLimits.maxRowsPerViewer - existingRows.length)
      const appended = remaining > 0
        ? (event.rows.length <= remaining ? [...existingRows, ...event.rows] : [...existingRows, ...event.rows.slice(0, remaining)])
        : existingRows
      liveAll[event.packageId] = {
        ...pkgViewers,
        [event.viewerId]: {
          runId: event.runId,
          viewerId: event.viewerId,
          taskId: prevViewer?.taskId ?? '',
          pathId: prevViewer?.pathId ?? event.viewerId,
          pathName: prevViewer?.pathName ?? event.viewerId,
          state: event.paused ? 'paused' : (prevViewer?.state === 'detached' || prevViewer?.state === 'released' ? prevViewer.state : 'streaming'),
          iterationIndex: event.iterationIndex,
          columns: prevViewer?.columns ?? [],
          rows: appended,
          totalRowsSeen: event.totalRowsSeen,
          rowsSampled: event.rowsSampled,
          truncatedCells: event.truncatedCells,
          optimizedOutCount: prevViewer?.optimizedOutCount ?? 0,
          columnsTruncated: prevViewer?.columnsTruncated ?? false,
          rowsCapped: event.rowsCapped || appended.length >= ssisDataViewerLimits.maxRowsPerViewer,
          bytesCapped: event.bytesCapped,
          omittedRows: prevViewer && prevViewer.runId === event.runId ? prevViewer.omittedRows : 0,
          paused: event.paused,
          endOfRowset: event.endOfRowset,
          lastSeq: event.seq
        }
      }
    } else if (event.type === 'viewerOmitted') {
      if (prevViewer && prevViewer.runId === event.runId) {
        liveAll[event.packageId] = { ...pkgViewers, [event.viewerId]: { ...prevViewer, omittedRows: event.omittedRows } }
      }
    } else if (prevViewer && prevViewer.runId === event.runId) {
      liveAll[event.packageId] = {
        ...pkgViewers,
        [event.viewerId]: {
          ...prevViewer,
          state: event.state,
          paused: event.state === 'paused',
          iterationIndex: Math.max(prevViewer.iterationIndex, event.iterationIndex),
          totalRowsSeen: Math.max(prevViewer.totalRowsSeen, event.totalRowsSeen),
          rowsSampled: Math.max(prevViewer.rowsSampled, event.rowsSampled)
        }
      }
    }
  }

  private reduceNodeStatusEvent(
    event: Extract<SsisExecutionEvent, { readonly type: 'nodeStatus' }>,
    base: SsisPackageExecutionState
  ): Readonly<Record<string, SsisNodeExecutionStatus>> {
    const updated: Record<string, SsisNodeExecutionStatus> = { ...base.nodeStatuses }
    const tracker = this.ensureLivePerfTracker(
      event.packageId,
      event.runId,
      base.packageName,
      base.startedAtMs,
      base.status === 'paused' ? 'paused' : 'running'
    )
    const nowRelMs = Math.max(0, Math.round(Date.now() - tracker.startedAtMs))
    for (const u of event.updates) {
      if (u.status === 'pending') {
        writeNodeStatusKeys(updated, u)
        continue
      }
      const meta = this.resolveLiveNodeMeta(event.packageId, [u.executableId, u.refId, u.name])
      const canonicalNodeId = (meta?.nodeId ?? u.executableId ?? u.refId ?? u.name ?? '').trim()
      if (!canonicalNodeId) {
        writeNodeStatusKeys(updated, u)
        continue
      }
      const nodeKey = canonicalNodeId.toLowerCase()
      if (u.status === 'skipped') {
        writeNodeStatusKeys(updated, u)
        const closed = closeOpenSpans(tracker.activeByNodeKey.get(nodeKey), nowRelMs, true)
        if (closed) {
          tracker.lastClosedSpanByNodeKey.set(nodeKey, closed)
          recordSyntheticClosedSpan(tracker, nodeKey, closed)
        }
        continue
      }
      const execName = meta?.executableName ?? (u.name?.trim() || canonicalNodeId)
      const execPath = meta?.executablePath ?? (u.refId?.trim() || null)
      const parentNodeId = meta?.parentNodeId ?? deriveLiveParentPath(execPath)
      const kind = meta?.kind ?? inferLiveKind(execPath, execName)
      const lastClosed = tracker.lastClosedSpanByNodeKey.get(nodeKey)
      const lastHostClosedEnd = tracker.lastHostClosedEndByNodeKey.get(nodeKey)

      if (u.status === 'running') {
        let stack = tracker.activeByNodeKey.get(nodeKey)
        const top = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
        const hasHostStart = u.startedAtMs !== undefined
        const rendererFloor = maxDefined(lastHostClosedEnd, maxDefined(tracker.maxRendererClosedEndByNodeKey.get(nodeKey), lastClosed?.endedAtMs ?? undefined))
        let startedAtMs = hasHostStart
          ? Math.max(0, Math.round(u.startedAtMs!))
          : Math.max(rendererFloor ?? 0, nowRelMs)
        if (top) {
          if (hasHostStart && !top.hasHostStart && startedAtMs <= top.startedAtMs) {
            if (lastHostClosedEnd !== undefined && startedAtMs < lastHostClosedEnd) continue
            trimSyntheticClosedSpan(tracker, nodeKey, startedAtMs)
            const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
            top.startedAtMs = hostFloor !== undefined ? Math.max(hostFloor, startedAtMs) : startedAtMs
            top.hasHostStart = true
            writeNodeStatusKeys(updated, u)
            continue
          }
          if (startedAtMs <= top.startedAtMs) {
            writeNodeStatusKeys(updated, u)
            continue
          }
          // One executable cannot run twice at once inside its package; if status coalescing hid a completion,
          // close the prior open span at the new start before opening the next.
          const closed = closeOpenSpans(stack, startedAtMs, !hasHostStart)
          if (closed) {
            tracker.lastClosedSpanByNodeKey.set(nodeKey, closed)
            if (hasHostStart && closed.endedAtMs !== null) recordHostClosedEnd(tracker, nodeKey, closed.endedAtMs)
            else recordSyntheticClosedSpan(tracker, nodeKey, closed)
          }
        } else if (hasHostStart) {
          if (lastHostClosedEnd !== undefined && startedAtMs < lastHostClosedEnd) continue
          trimSyntheticClosedSpan(tracker, nodeKey, startedAtMs)
        }
        writeNodeStatusKeys(updated, u)
        const iter = (tracker.iterCountByNodeKey.get(nodeKey) ?? 0) + 1
        tracker.iterCountByNodeKey.set(nodeKey, iter)
        const span: MutableLiveSpan = {
          spanId: `${canonicalNodeId}#${iter}`,
          nodeId: canonicalNodeId,
          parentNodeId,
          executableId: meta?.executableId ?? (u.executableId?.trim() || null),
          executableName: execName,
          executablePath: execPath,
          kind,
          status: 'running',
          startedAtMs,
          endedAtMs: null,
          durationMs: null,
          iterationIndex: iter,
          rowsProcessed: null,
          hostOrigin: u.hostOrigin ?? null,
          hasHostStart
        }
        if (!stack) { stack = []; tracker.activeByNodeKey.set(nodeKey, stack) }
        stack.push(span)
        tracker.totalSpanCount += 1
        if (tracker.spans.length < ssisPerfLimits.maxSpans) tracker.spans.push(span)
        else tracker.spansTruncated = true
      } else {
        const stack = tracker.activeByNodeKey.get(nodeKey)
        const top = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
        const rawStart = u.startedAtMs !== undefined ? Math.max(0, Math.round(u.startedAtMs)) : undefined
        const rawEnd = u.endedAtMs !== undefined ? Math.max(0, Math.round(u.endedAtMs)) : undefined
        const rawDurInput = u.durationMs !== undefined ? Math.max(0, Math.round(u.durationMs)) : undefined
        const effectiveEnd = rawEnd ?? (rawStart !== undefined && rawDurInput !== undefined ? rawStart + rawDurInput : undefined)
        if (top) {
          if (
            effectiveEnd !== undefined
            && (
              (top.hasHostStart === true
                && effectiveEnd < top.startedAtMs
                && (rawStart === undefined || rawStart < top.startedAtMs))
              || (lastHostClosedEnd !== undefined
                && effectiveEnd <= lastHostClosedEnd
                && (rawStart !== undefined
                  ? rawStart < lastHostClosedEnd
                  : Math.max(0, effectiveEnd - (rawDurInput ?? 0)) < lastHostClosedEnd))
            )
          ) {
            continue
          }
          writeNodeStatusKeys(updated, u)
          const popped = stack!.pop()!
          popped.status = u.status
          if (rawStart !== undefined) {
            trimSyntheticClosedSpan(tracker, nodeKey, rawStart)
            const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
            popped.startedAtMs = hostFloor !== undefined ? Math.max(hostFloor, rawStart) : rawStart
            popped.hasHostStart = true
          } else if (rawEnd !== undefined && !popped.hasHostStart) {
            const derivedStart = Math.max(0, rawEnd - (rawDurInput ?? 0))
            trimSyntheticClosedSpan(tracker, nodeKey, derivedStart)
            const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
            popped.startedAtMs = hostFloor !== undefined ? Math.max(hostFloor, derivedStart) : derivedStart
            popped.hasHostStart = true
          }
          const endIsHost = rawEnd !== undefined || (rawDurInput !== undefined && popped.hasHostStart === true)
          const end = effectiveEnd !== undefined
            ? Math.max(popped.startedAtMs, effectiveEnd)
            : rawDurInput !== undefined
              ? popped.startedAtMs + rawDurInput
              : Math.max(popped.startedAtMs, nowRelMs)
          popped.endedAtMs = end
          popped.syntheticEnd = !endIsHost
          const wallDur = Math.max(0, end - popped.startedAtMs)
          const rawDur = rawDurInput ?? wallDur
          popped.durationMs = effectiveEnd !== undefined ? Math.min(rawDur, wallDur) : rawDur
          if (u.hostOrigin) popped.hostOrigin = u.hostOrigin
          tracker.lastClosedSpanByNodeKey.set(nodeKey, popped)
          if (endIsHost) recordHostClosedEnd(tracker, nodeKey, end)
          else recordSyntheticClosedSpan(tracker, nodeKey, popped)
        } else {
          // Deduplicate repeated terminal notifications for the same invocation (e.g. OnTaskFailed + OnPostExecute).
          if (
            lastClosed
            && !lastClosed.syntheticEnd
            && rawStart !== undefined
            && rawStart === lastClosed.startedAtMs
            && (rawEnd !== undefined || rawDurInput !== undefined)
          ) {
            writeNodeStatusKeys(updated, u)
            lastClosed.status = u.status
            const prevEnd = lastClosed.endedAtMs ?? lastClosed.startedAtMs
            const end = rawEnd !== undefined
              ? Math.max(prevEnd, rawEnd)
              : Math.max(prevEnd, lastClosed.startedAtMs + rawDurInput!)
            lastClosed.endedAtMs = end
            const wallDur = Math.max(0, end - lastClosed.startedAtMs)
            const rawDur = rawDurInput ?? wallDur
            lastClosed.durationMs = Math.min(Math.max(lastClosed.durationMs ?? 0, rawDur), wallDur)
            if (u.hostOrigin) lastClosed.hostOrigin = u.hostOrigin
            recordHostClosedEnd(tracker, nodeKey, end)
            continue
          }
          // Ignore stale out-of-order terminal updates that ended inside or before the last host-closed span.
          if (
            lastHostClosedEnd !== undefined
            && effectiveEnd !== undefined
            && effectiveEnd <= lastHostClosedEnd
            && (rawStart === undefined || rawStart < lastHostClosedEnd)
          ) {
            continue
          }
          writeNodeStatusKeys(updated, u)
          const iter = (tracker.iterCountByNodeKey.get(nodeKey) ?? 0) + 1
          tracker.iterCountByNodeKey.set(nodeKey, iter)
          const rawDur = rawDurInput !== undefined
            ? rawDurInput
            : (rawStart !== undefined && rawEnd !== undefined ? Math.max(0, rawEnd - rawStart) : 0)
          const hostCandidateStart = rawStart ?? (rawEnd !== undefined ? Math.max(0, rawEnd - rawDur) : undefined)
          if (hostCandidateStart !== undefined) trimSyntheticClosedSpan(tracker, nodeKey, hostCandidateStart)
          const hostFloor = tracker.lastHostClosedEndByNodeKey.get(nodeKey)
          const rendererFloor = maxDefined(hostFloor, maxDefined(tracker.maxRendererClosedEndByNodeKey.get(nodeKey), lastClosed?.endedAtMs ?? undefined))
          let start: number
          let end: number
          let endIsHost: boolean
          let usedHostStart = rawStart !== undefined
          if (rawEnd === undefined && rawDurInput === undefined) {
            usedHostStart = rawStart !== undefined && (hostFloor === undefined || rawStart >= hostFloor)
            const point = usedHostStart ? rawStart! : Math.max(rendererFloor ?? 0, nowRelMs)
            start = point
            end = point
            endIsHost = false
          } else {
            endIsHost = effectiveEnd !== undefined
            const unclampedEnd = effectiveEnd ?? nowRelMs
            const unclampedStart = rawStart !== undefined ? rawStart : Math.max(0, unclampedEnd - rawDur)
            const floor = endIsHost ? hostFloor : rendererFloor
            start = floor !== undefined ? Math.max(floor, unclampedStart) : unclampedStart
            end = Math.max(start, unclampedEnd)
          }
          const dur = Math.min(rawDur, Math.max(0, end - start))
          const span: MutableLiveSpan = {
            spanId: `${canonicalNodeId}#${iter}`,
            nodeId: canonicalNodeId,
            parentNodeId,
            executableId: meta?.executableId ?? (u.executableId?.trim() || null),
            executableName: execName,
            executablePath: execPath,
            kind,
            status: u.status,
            startedAtMs: start,
            endedAtMs: end,
            durationMs: dur,
            iterationIndex: iter,
            rowsProcessed: null,
            hostOrigin: u.hostOrigin ?? null,
            hasHostStart: usedHostStart,
            syntheticEnd: !endIsHost
          }
          tracker.lastClosedSpanByNodeKey.set(nodeKey, span)
          if (endIsHost) recordHostClosedEnd(tracker, nodeKey, end)
          else recordSyntheticClosedSpan(tracker, nodeKey, span)
          tracker.totalSpanCount += 1
          if (tracker.spans.length < ssisPerfLimits.maxSpans) tracker.spans.push(span)
          else tracker.spansTruncated = true
        }
      }
    }
    return updated
  }

  clearAll(): void {
    this.tombstonedViewers.clear()
    this.tombstonedRunPackages.clear()
    this.livePerfRunsByPackage.clear()
    this.packageNodeMetaByPackage.clear()
  }
}
