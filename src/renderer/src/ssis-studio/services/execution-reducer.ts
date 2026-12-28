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

const addBounded = (set: Set<string>, key: string, max: number): void => {
  set.add(key)
  if (set.size > max) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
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
  readonly tombstonedViewerRunPackages = new Set<string>()
  readonly tombstonedRunPackages = new Set<string>()
  readonly stoppingRuns = new Set<string>()

  constructor(private readonly callbacks: ExecutionReducerCallbacks) {}

  rememberViewerTombstone(runId: string, viewerId?: string, packageId?: string): void {
    if (!runId) return
    if (viewerId) addBounded(this.tombstonedViewers, `${runId}\0${viewerId}`, 2000)
    else if (packageId) addBounded(this.tombstonedViewerRunPackages, `${runId}\0${packageId}`, 500)
  }

  rememberRunPackageTombstone(runId: string, packageId: string): void {
    if (!runId || !packageId) return
    addBounded(this.tombstonedRunPackages, `${runId}\0${packageId}`, 500)
  }

  rememberStoppingRun(runId: string): void {
    if (!runId) return
    addBounded(this.stoppingRuns, runId, 500)
  }

  clearViewerPackageTombstone(packageId: string, runId: string): void {
    if (!packageId || !runId) return
    this.tombstonedViewerRunPackages.delete(`${runId}\0${packageId}`)
  }

  isViewerTombstoned(runId: string, viewerId: string, packageId: string): boolean {
    return this.tombstonedViewers.has(`${runId}\0${viewerId}`)
      || this.tombstonedViewerRunPackages.has(`${runId}\0${packageId}`)
      || this.tombstonedRunPackages.has(`${runId}\0${packageId}`)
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
    const peekLiveViewersMap = () => liveViewersMap ?? initialSnap.liveViewersByPackage
    const getLiveViewersMap = () => liveViewersMap ?? (liveViewersMap = { ...initialSnap.liveViewersByPackage })

    for (const event of events) {
      const stalePackage = openWorkspaces.length > 0 ? !validPackageIds.has(event.packageId) : this.callbacks.isWorkspaceEverOpened()
      if (stalePackage || this.tombstonedRunPackages.has(`${event.runId}\0${event.packageId}`)) {
        if (event.type === 'completed') this.callbacks.releaseLocalLongRun(event.runId)
        continue
      }
      if (event.type === 'viewerMeta' || event.type === 'viewerBatch' || event.type === 'viewerStatus' || event.type === 'viewerOmitted') {
        this.reduceViewerEvent(event, peekLiveViewersMap, getLiveViewersMap)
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
    peekLiveViewersMap: () => Readonly<Record<string, Readonly<Record<string, SsisLiveDataViewerState>>>>,
    getLiveViewersMap: () => Record<string, Readonly<Record<string, SsisLiveDataViewerState>>>
  ): void {
    if (this.isViewerTombstoned(event.runId, event.viewerId, event.packageId)) return
    const pkgViewers = peekLiveViewersMap()[event.packageId] ?? {}
    const prevViewer = pkgViewers[event.viewerId]
    if (event.type === 'viewerMeta') {
      getLiveViewersMap()[event.packageId] = {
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
      if (!prevViewer || prevViewer.runId !== event.runId || prevViewer.columns.length === 0) return
      const existingRows = prevViewer.rows
      const remaining = Math.max(0, ssisDataViewerLimits.maxRowsPerViewer - existingRows.length)
      const appended = remaining > 0
        ? (event.rows.length <= remaining ? [...existingRows, ...event.rows] : [...existingRows, ...event.rows.slice(0, remaining)])
        : existingRows
      getLiveViewersMap()[event.packageId] = {
        ...pkgViewers,
        [event.viewerId]: {
          ...prevViewer,
          state: event.paused ? 'paused' : (prevViewer.state === 'detached' || prevViewer.state === 'released' ? prevViewer.state : 'streaming'),
          iterationIndex: event.iterationIndex,
          rows: appended,
          totalRowsSeen: event.totalRowsSeen,
          rowsSampled: event.rowsSampled,
          truncatedCells: event.truncatedCells,
          rowsCapped: event.rowsCapped || appended.length >= ssisDataViewerLimits.maxRowsPerViewer,
          bytesCapped: event.bytesCapped,
          paused: event.paused,
          endOfRowset: event.endOfRowset,
          lastSeq: event.seq
        }
      }
    } else if (event.type === 'viewerOmitted') {
      if (prevViewer && prevViewer.runId === event.runId) {
        getLiveViewersMap()[event.packageId] = { ...pkgViewers, [event.viewerId]: { ...prevViewer, omittedRows: event.omittedRows } }
      }
    } else if (prevViewer && prevViewer.runId === event.runId) {
      getLiveViewersMap()[event.packageId] = {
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
      for (const key of [u.executableId, u.refId, u.name]) {
        if (key) { updated[key] = u.status; updated[key.toLowerCase()] = u.status }
      }
      if (u.status === 'pending' || u.status === 'skipped') continue
      const meta = this.resolveLiveNodeMeta(event.packageId, [u.executableId, u.refId, u.name])
      const canonicalNodeId = (meta?.nodeId ?? u.executableId ?? u.refId ?? u.name ?? '').trim()
      if (!canonicalNodeId) continue
      const nodeKey = canonicalNodeId.toLowerCase()
      const execName = meta?.executableName ?? (u.name?.trim() || canonicalNodeId)
      const execPath = meta?.executablePath ?? (u.refId?.trim() || null)
      const parentNodeId = meta?.parentNodeId ?? deriveLiveParentPath(execPath)
      const kind = meta?.kind ?? inferLiveKind(execPath, execName)

      if (u.status === 'running') {
        let stack = tracker.activeByNodeKey.get(nodeKey)
        const startedAtMs = u.startedAtMs !== undefined ? Math.max(0, Math.round(u.startedAtMs)) : nowRelMs
        const top = stack && stack.length > 0 ? stack[stack.length - 1] : undefined
        if (top && top.startedAtMs === startedAtMs) continue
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
          hostOrigin: u.hostOrigin ?? null
        }
        if (!stack) { stack = []; tracker.activeByNodeKey.set(nodeKey, stack) }
        stack.push(span)
        tracker.totalSpanCount += 1
        if (tracker.spans.length < ssisPerfLimits.maxSpans) tracker.spans.push(span)
        else tracker.spansTruncated = true
      } else {
        const stack = tracker.activeByNodeKey.get(nodeKey)
        const popped = stack && stack.length > 0 ? stack.pop() : undefined
        if (popped) {
          popped.status = u.status
          if (u.startedAtMs !== undefined) popped.startedAtMs = Math.max(0, Math.round(u.startedAtMs))
          const end = u.endedAtMs !== undefined
            ? Math.max(popped.startedAtMs, Math.round(u.endedAtMs))
            : u.durationMs !== undefined
              ? popped.startedAtMs + Math.max(0, Math.round(u.durationMs))
              : Math.max(popped.startedAtMs, nowRelMs)
          popped.endedAtMs = end
          popped.durationMs = u.durationMs !== undefined ? Math.max(0, Math.round(u.durationMs)) : Math.max(0, end - popped.startedAtMs)
          if (u.hostOrigin) popped.hostOrigin = u.hostOrigin
        } else {
          const iter = (tracker.iterCountByNodeKey.get(nodeKey) ?? 0) + 1
          tracker.iterCountByNodeKey.set(nodeKey, iter)
          const dur = u.durationMs !== undefined
            ? Math.max(0, Math.round(u.durationMs))
            : (u.startedAtMs !== undefined && u.endedAtMs !== undefined ? Math.max(0, Math.round(u.endedAtMs - u.startedAtMs)) : 0)
          const end = u.endedAtMs !== undefined ? Math.max(0, Math.round(u.endedAtMs)) : nowRelMs
          const start = u.startedAtMs !== undefined ? Math.max(0, Math.round(u.startedAtMs)) : Math.max(0, end - dur)
          tracker.totalSpanCount += 1
          if (tracker.spans.length < ssisPerfLimits.maxSpans) {
            tracker.spans.push({
              spanId: `${canonicalNodeId}#${iter}`,
              nodeId: canonicalNodeId,
              parentNodeId,
              executableId: meta?.executableId ?? (u.executableId?.trim() || null),
              executableName: execName,
              executablePath: execPath,
              kind,
              status: u.status,
              startedAtMs: start,
              endedAtMs: Math.max(start, end),
              durationMs: dur,
              iterationIndex: iter,
              rowsProcessed: null,
              hostOrigin: u.hostOrigin ?? null
            })
          } else {
            tracker.spansTruncated = true
          }
        }
      }
    }
    return updated
  }

  clearAll(): void {
    this.tombstonedViewers.clear()
    this.tombstonedViewerRunPackages.clear()
    this.tombstonedRunPackages.clear()
    this.stoppingRuns.clear()
    this.livePerfRunsByPackage.clear()
    this.packageNodeMetaByPackage.clear()
  }
}
