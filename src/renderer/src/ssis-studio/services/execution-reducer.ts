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
  type SsisPerfSnapshot
} from '../../../../shared/ssis-studio/perf'
import type { SsisLiveDataViewerState } from '../DataViewerPanel'
import { reduceNodeStatusUpdates } from './execution-span-reducer'
import {
  buildFinalFallbackPerfSnapshot,
  buildLiveSnapshotFromTracker,
  indexPackageExecutablesMeta,
  type LiveNodeMeta,
  type LivePerfRunTracker
} from './perf-tracker'
import { isExecutionActive, type SsisPackageExecutionState, type SsisStudioSnapshot } from './types'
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
  if (set.size > max) set.delete(set.values().next().value!)
}

/**
 * Coalesced multi-solution execution telemetry reducer, validating events against the UNION
 * of all open workspaces so running Solution A never loses events when Solution B opens.
 */
export class SsisExecutionEventReducer {
  readonly packageNodeMetaByPackage = new Map<string, ReadonlyMap<string, LiveNodeMeta>>()
  readonly livePerfRunsByPackage = new Map<string, LivePerfRunTracker>()
  readonly tombstonedViewers = new Set<string>()
  /** Runs whose Data Viewers were closed. They take no more viewer rows; their status, log and completion go on. */
  readonly closedViewerRuns = new Set<string>()
  /** Runs that are gone from Varia or that it stopped: none of their events count, except the end of one still shown as going. */
  readonly tombstonedRunPackages = new Set<string>()
  /** When the runs that are launching were asked for, so the Run Bar's clock goes on from there when `started` comes before the reply. */
  private readonly pendingStarts = new Map<string, { readonly token: number; readonly requestedAtMs: number }>()
  private nextPendingStartToken = 1

  constructor(private readonly callbacks: ExecutionReducerCallbacks) {}

  rememberPendingStart(packageId: string, requestedAtMs: number): number {
    const token = this.nextPendingStartToken++
    this.pendingStarts.set(packageId, { token, requestedAtMs })
    return token
  }

  consumePendingStart(packageId: string, token?: number): number | undefined {
    const entry = this.pendingStarts.get(packageId)
    if (!entry) return undefined
    if (token !== undefined && entry.token !== token) return undefined
    this.pendingStarts.delete(packageId)
    return entry.requestedAtMs
  }

  clearPendingStart(packageId: string, token: number): void {
    const entry = this.pendingStarts.get(packageId)
    if (entry && entry.token === token) this.pendingStarts.delete(packageId)
  }

  rememberViewerTombstone(runId: string, viewerId?: string, packageId?: string): void {
    if (!runId) return
    if (viewerId) addBounded(this.tombstonedViewers, `${runId}\0${viewerId}`, 2000)
    else if (packageId) addBounded(this.closedViewerRuns, `${runId}\0${packageId}`, 500)
  }

  rememberRunPackageTombstone(runId: string, packageId: string): void {
    addBounded(this.tombstonedRunPackages, `${runId}\0${packageId}`, 500)
  }

  /** The snapshot with a stopped run ended as canceled, if the package still shows that run as going. */
  cancelStoppedRun(snap: SsisStudioSnapshot, packageId: string, runId: string): SsisStudioSnapshot | undefined {
    const exec = snap.executionsByPackage[packageId]
    if (exec?.runId !== runId || !isExecutionActive(exec)) return undefined
    return this.reduceExecutionEventBatch(snap, [{
      type: 'completed', runId, packageId, status: 'cancelled', elapsedMs: Math.max(0, Date.now() - exec.startedAtMs),
      errorCount: exec.errorCount, warningCount: exec.warningCount, droppedEvents: exec.droppedCount, message: 'Execution canceled.'
    }])
  }

  isViewerTombstoned(runId: string, viewerId: string, packageId: string): boolean {
    return this.tombstonedViewers.has(`${runId}\0${viewerId}`) || this.closedViewerRuns.has(`${runId}\0${packageId}`)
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
      keptSpansByNodeKey: new Map(),
      hiddenRunsByNodeKey: new Map(),
      totalSpanCount: 0,
      spansTruncated: false
    }
    this.livePerfRunsByPackage.set(packageId, created)
    return created
  }

  /** Sets the run's zero to now, as the engine's clock starts here. Once a task has reported, the clock is running. */
  private startEngineClock(tracker: LivePerfRunTracker, nowMs: number): void {
    if (tracker.totalSpanCount === 0) tracker.startedAtMs = nowMs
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
      const shown = (execMap ?? initialSnap.executionsByPackage)[event.packageId]
      const endsShownRun = event.type === 'completed' && shown?.runId === event.runId && isExecutionActive(shown)
      if (stalePackage || (!endsShownRun && this.tombstonedRunPackages.has(`${event.runId}\0${event.packageId}`))) {
        if (event.type === 'completed') this.callbacks.releaseLocalLongRun(event.runId)
        continue
      }
      if (event.type === 'viewerMeta' || event.type === 'viewerBatch' || event.type === 'viewerStatus' || event.type === 'viewerOmitted') {
        this.reduceViewerEvent(event, getLiveViewersMap)
        continue
      }

      const curMap = getExecMap()
      const prev = curMap[event.packageId]
      const requestedAtMs = prev?.runId === event.runId || event.type === 'completed' ? undefined : this.consumePendingStart(event.packageId)
      const base: SsisPackageExecutionState = prev && prev.runId === event.runId ? prev : {
        runId: event.runId,
        packageId: event.packageId,
        packageName: event.type === 'started' ? event.packageName : (prev?.packageName ?? ''),
        scope: event.type === 'started' || event.type === 'paused' ? event.scope : (prev?.scope ?? 'package'),
        status: 'running',
        startedAtMs: Date.now(),
        ...(requestedAtMs !== undefined ? { requestedAtMs } : {}),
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
          next = { ...base, packageName: event.packageName, scope: event.scope, targetBand: event.targetBand, ...(event.targetKind ? { targetKind: event.targetKind } : {}), status: 'running', engineStarted: true, startedAtMs: Date.now(), requestedAtMs: base.requestedAtMs ?? base.startedAtMs, ssisHostPid: event.ssisHostPid, nodeStatuses: skippedMap }
          this.startEngineClock(this.ensureLivePerfTracker(event.packageId, event.runId, event.packageName, next.startedAtMs, 'running'), next.startedAtMs)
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
          // The engine starts only when a pause at start is over.
          this.startEngineClock(this.ensureLivePerfTracker(event.packageId, event.runId, next.packageName, next.startedAtMs, 'running'), Date.now())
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
          // A lost host can only send a terminal summary. Make that error visible even when
          // other output hides the empty-state summary or the log is filtered to Errors.
          if (event.status === 'failed' && (base.errorCount === 0 || event.code === 'HOST_LOST' || event.code === 'HOST_UNAVAILABLE')) {
            const message = event.message || 'Package execution failed.'
            const last = base.logs.at(-1)
            if (last?.level !== 'error' || last.message !== message) {
              const failure: SsisExecutionLogEntry = {
                seq: (last?.seq ?? 0) + 1, timestamp: new Date().toISOString(), level: 'error', source: 'Execution', message
              }
              next = withinLimit({ ...next, logs: [...base.logs, failure], errorCount: Math.max(next.errorCount, base.errorCount + 1) })
            }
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
    const tracker = this.ensureLivePerfTracker(
      event.packageId,
      event.runId,
      base.packageName,
      base.startedAtMs,
      base.status === 'paused' ? 'paused' : 'running'
    )
    return reduceNodeStatusUpdates(
      event.updates,
      base.nodeStatuses,
      tracker,
      keys => this.resolveLiveNodeMeta(event.packageId, keys)
    )
  }

  clearAll(): void {
    this.tombstonedViewers.clear()
    this.closedViewerRuns.clear()
    this.tombstonedRunPackages.clear()
    this.livePerfRunsByPackage.clear()
    this.packageNodeMetaByPackage.clear()
  }
}
