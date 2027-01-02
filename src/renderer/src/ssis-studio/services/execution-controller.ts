import {
  ssisDataViewerLimits,
  type SsisDataViewerAttachSpec,
  type SsisDataViewerControlInput,
  type SsisDataViewerControlResult,
  type SsisDataViewerExportInput,
  type SsisDataViewerExportResult,
  type SsisResumeExecutionResult,
  type SsisStartExecutionInput,
  type SsisStartExecutionResult
} from '../../../../shared/ssis-studio/execution'
import {
  buildSsisDbPerfSnapshot,
  type SsisPerfListRunsInput,
  type SsisPerfListRunsView,
  type SsisPerfLoadRunInput,
  type SsisPerfSnapshot
} from '../../../../shared/ssis-studio/perf'
import type {
  SsisExecutionSelectTargetInput,
  SsisExecutionTargetsSnapshot,
  SsisPortabilityReport,
  SsisTierBMigrationApplyInput,
  SsisTierBMigrationApplyResult,
  SsisTierBMigrationPreview,
  SsisTierBMigrationPreviewInput
} from '../../../../shared/ssis-studio/portability'
import type { Disposable } from '../../core/types'
import type { LongRunService } from '../../services/long-runs'
import type { SsisExecutionEventReducer } from './execution-reducer'
import { SsisPackageRunGuard, type PendingLaunch } from './package-run-guard'
import { requireSavedScripts } from './script-saves'
import { promptLimits } from '../../../../shared/actions/prompts'
import { isExecutionActive, unwrap, type SsisPackageExecutionState, type SsisServiceHost } from './types'
import { activeWorkspacesFromSnapshot, projectByIdInWorkspaces } from './workspace-collection'

export interface ExecutionScopeFilter {
  readonly projectId?: string
  readonly projectIds?: ReadonlySet<string>
  readonly packageIds?: ReadonlySet<string>
}

/**
 * Coordinates local & remote SSIS executions, LongRun handles, Data Viewers, Performance History,
 * Execution Targets, and Portability analysis across all open solutions.
 */
export class SsisExecutionController {
  private targetRequest = 0
  private longRunsService: Pick<LongRunService, 'begin'> | undefined
  readonly packageRuns: SsisPackageRunGuard
  private readonly activeLocalLongRuns = new Map<string, Disposable>()
  readonly portabilityGenByPackage = new Map<string, number>()
  /** How often each package's viewers were closed, so that a start can tell whether they were while it had no run id yet. */
  private readonly viewerClosings = new Map<string, number>()

  constructor(
    private readonly host: SsisServiceHost,
    private readonly reducer: SsisExecutionEventReducer
  ) {
    this.packageRuns = new SsisPackageRunGuard(host, reducer, packageId => this.packageDisplayName(packageId))
  }

  useLongRuns(longRuns: Pick<LongRunService, 'begin'>): Disposable {
    this.longRunsService = longRuns
    return {
      dispose: () => {
        if (this.longRunsService === longRuns) this.longRunsService = undefined
        this.releaseAllLocalLongRuns()
      }
    }
  }

  trackLocalLongRun(runId: string, packageName: string): void {
    if (!this.longRunsService || this.activeLocalLongRuns.has(runId)) return
    const handle = this.longRunsService.begin({
      kind: 'ssis.localRun',
      connectionId: '',
      server: packageName || 'SSIS Package',
      scope: 'local'
    })
    this.activeLocalLongRuns.set(runId, handle)
  }

  releaseLocalLongRun(runId: string): void {
    const handle = this.activeLocalLongRuns.get(runId)
    if (!handle) return
    this.activeLocalLongRuns.delete(runId)
    handle.dispose()
  }

  releaseAllLocalLongRuns(): void {
    for (const handle of this.activeLocalLongRuns.values()) handle.dispose()
    this.activeLocalLongRuns.clear()
  }

  private resolveTargetPackages(scope?: ExecutionScopeFilter): ReadonlySet<string> | null {
    if (!scope) return null
    const target = new Set<string>()
    let filtered = false
    if (scope.packageIds) {
      filtered = true
      for (const id of scope.packageIds) target.add(id)
    }
    const workspaces = activeWorkspacesFromSnapshot(this.host.getSnapshot())
    if (scope.projectId) {
      filtered = true
      const proj = projectByIdInWorkspaces(workspaces, scope.projectId)
      if (proj) for (const pkg of proj.packages) target.add(pkg.id)
      for (const ws of workspaces) {
        if (ws.kind === 'standalone' && (ws.solutionId === scope.projectId || ws.standalonePackage?.id === scope.projectId)) {
          if (ws.standalonePackage) target.add(ws.standalonePackage.id)
        }
      }
    }
    if (scope.projectIds) {
      filtered = true
      for (const pid of scope.projectIds) {
        const proj = projectByIdInWorkspaces(workspaces, pid)
        if (proj) for (const pkg of proj.packages) target.add(pkg.id)
        for (const ws of workspaces) {
          if (ws.kind === 'standalone' && (ws.solutionId === pid || ws.standalonePackage?.id === pid)) {
            if (ws.standalonePackage) target.add(ws.standalonePackage.id)
          }
        }
      }
    }
    return filtered ? target : null
  }

  activeExecutionEntries(scope?: ExecutionScopeFilter): [string, SsisPackageExecutionState][] {
    const snap = this.host.getSnapshot()
    const targetPackages = this.resolveTargetPackages(scope)
    return Object.entries(snap.executionsByPackage).filter(([pkgId, exec]) => (
      (!targetPackages || targetPackages.has(pkgId))
      && isExecutionActive(exec)
    ))
  }

  packageDisplayName(packageId: string): string {
    const snap = this.host.getSnapshot()
    const open = snap.openPackages.find(p => p.id === packageId)
    if (open) return open.name
    for (const ws of activeWorkspacesFromSnapshot(snap)) {
      if (ws.standalonePackage?.id === packageId) return ws.standalonePackage.name
      for (const proj of ws.projects) {
        const found = proj.packages.find(p => p.id === packageId)
        if (found) return found.name
      }
    }
    return packageId
  }

  async confirmActiveExecutions(scope?: ExecutionScopeFilter): Promise<boolean> {
    const target = this.resolveTargetPackages(scope)
    const active = new Set(this.activeExecutionEntries(scope).map(([id]) => id))
    for (const id of this.packageRuns.pendingStarts()) {
      if (!target || target.has(id)) active.add(id)
    }
    if (active.size === 0) return true
    if (!this.host.api.confirmAction) return true
    const names: string[] = []
    for (const pkgId of active) {
      const label = this.packageDisplayName(pkgId).slice(0, promptLimits.tabName).replace(/[\uD800-\uDBFF]$/, '')
      if (label && !names.includes(label)) names.push(label)
      if (names.length >= 5) break
    }
    const result = await this.host.api.confirmAction({ prompt: 'ssisStopRuns', facts: { count: active.size, names } })
    return !this.host.isDisposed() && result.ok && result.value === 'stop'
  }

  async stopActiveExecutions(scope?: ExecutionScopeFilter): Promise<void> {
    this.packageRuns.cancelStarts(this.resolveTargetPackages(scope), true)
    const toStop = this.activeExecutionEntries(scope)
    if (toStop.length === 0) return
    const stopCalls: Promise<unknown>[] = []
    for (const [pkgId, exec] of toStop) {
      this.reducer.rememberRunPackageTombstone(exec.runId, pkgId)
      this.detachActiveDataViewers(pkgId)
      this.scrubDataViewers(pkgId)
      this.releaseLocalLongRun(exec.runId)
      if (this.host.api.ssisStudio?.stopExecution) {
        stopCalls.push(this.packageRuns.stopLocalExecution(exec.runId).then(result => {
          // Main no longer finds a run that has ended by itself.
          if (result.stopped || !result.found) this.packageRuns.settleStoppedRun(pkgId, exec.runId)
        }))
      }
    }
    if (stopCalls.length > 0) await Promise.allSettled(stopCalls)
  }

  async restartFailedHost(): Promise<void> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.restartFailedHost) throw new Error('The Windows SSIS host cannot be restarted in this session.')
    const state = unwrap(await ssis.restartFailedHost())
    if (!state.supported || state.status === 'failed') throw new Error('Could not restart the Windows SSIS host.')
  }

  startLocalExecution(input: SsisStartExecutionInput, packageName: string, requestedAtMs = Date.now()): Promise<SsisStartExecutionResult> {
    return this.packageRuns.start(input.packageId, state => this.launch(input, packageName, requestedAtMs, state))
  }

  private async launch(input: SsisStartExecutionInput, packageName: string, requestedAtMs: number, state: PendingLaunch): Promise<SsisStartExecutionResult> {
    const ssis = this.host.api.ssisStudio
    const previous = this.host.getSnapshot().executionsByPackage[input.packageId]
    const clearPrevious = () => {
      if (!previous || isExecutionActive(previous) || this.host.isDisposed() || state.cancelled) return
      const snapshot = this.host.getSnapshot()
      // A run may have started or even finished while the reply was in flight.
      if (snapshot.executionsByPackage[input.packageId]?.runId !== previous.runId) return
      const executionsByPackage = { ...snapshot.executionsByPackage }
      const perfByPackage = { ...snapshot.perfByPackage }
      delete executionsByPackage[input.packageId]
      if (perfByPackage[input.packageId]?.source !== 'ssisdb') delete perfByPackage[input.packageId]
      this.host.patch({ executionsByPackage, perfByPackage })
    }
    if (!ssis?.startExecution) {
      clearPrevious()
      return {
        supported: false,
        reason: 'host-unavailable',
        message: 'Local SSIS execution bridge is unavailable in this session.'
      }
    }
    const attached = input.dataViewers ?? this.host.getSnapshot().attachedViewersByPackage[input.packageId]
    const effectiveInput: SsisStartExecutionInput = attached && attached.length > 0
      ? { ...input, dataViewers: attached }
      : input
    const prevLive = this.host.getSnapshot().liveViewersByPackage
    if (prevLive[input.packageId]) {
      const nextLive = { ...prevLive }
      delete nextLive[input.packageId]
      this.host.patch({ liveViewersByPackage: nextLive })
    }
    const closings = this.viewerClosings.get(input.packageId)
    const pendingToken = this.reducer.rememberPendingStart(input.packageId, requestedAtMs)
    try {
      this.host.setBuildDiagnostics(input.packageId)
      if (this.host.getSnapshot().dirtyDocuments?.some(doc => doc.id.startsWith('ssis-script:'))) {
        await requireSavedScripts(this.host, input.packageId)
        if (state.cancelled || this.host.isDisposed()) return { supported: false, reason: 'host-unavailable', message: 'Package startup was canceled.' }
      }
      const reply = await ssis.startExecution(effectiveInput)
      if (state.cancelled) {
        if (reply.ok && reply.value.supported) {
          const { runId } = reply.value
          this.reducer.rememberRunPackageTombstone(runId, input.packageId)
          if (state.handledRunId !== runId) {
            const stop = await this.packageRuns.stopLocalExecution(runId).catch(() => undefined)
            if (stop && (stop.stopped || !stop.found)) this.packageRuns.settleStoppedRun(input.packageId, runId)
          }
        }
        return { supported: false, reason: 'host-unavailable', message: 'Package startup was canceled.' }
      }
      if (!reply.ok && reply.details?.scriptDiagnostics) this.host.setBuildDiagnostics(input.packageId, reply.details.scriptDiagnostics)
      const result = unwrap(reply)
      if (this.host.isDisposed()) return result
      if (result.supported) {
        const curSnap = this.host.getSnapshot()
        const existing = curSnap.executionsByPackage[input.packageId]
        const alreadyTerminal = !!existing
          && existing.runId === result.runId
          && (existing.status === 'succeeded' || existing.status === 'failed' || existing.status === 'cancelled')
        if (!alreadyTerminal) this.trackLocalLongRun(result.runId, result.packageName || packageName)
        if (!existing || existing.runId !== result.runId) {
          // Until `started` says when the engine's clock begins.
          const startedAtMs = Date.now()
          const effectiveName = result.packageName || packageName
          const tracker = this.reducer.ensureLivePerfTracker(input.packageId, result.runId, effectiveName, startedAtMs, 'starting')
          const livePerfSnapshot = this.reducer.buildLiveSnapshotFromTracker(tracker, undefined, startedAtMs)
          this.host.patch({
            executionsByPackage: {
              ...curSnap.executionsByPackage,
              [input.packageId]: {
                runId: result.runId,
                packageId: input.packageId,
                packageName: effectiveName,
                scope: result.scope,
                status: 'starting',
                targetBand: result.targetBand,
                startedAtMs,
                requestedAtMs,
                nodeStatuses: {},
                pathRowCounts: {},
                logs: [],
                errorCount: 0,
                warningCount: 0,
                droppedCount: 0
              }
            },
            perfByPackage: { ...curSnap.perfByPackage, [input.packageId]: livePerfSnapshot }
          })
        }
        // Closed while the run was starting: neither side knew yet which run to close them for.
        if (this.viewerClosings.get(input.packageId) !== closings) {
          this.detachActiveDataViewers(input.packageId)
          this.scrubDataViewers(input.packageId)
        }
      } else {
        clearPrevious()
      }
      return result
    } catch (error) {
      clearPrevious()
      throw error
    } finally {
      this.reducer.clearPendingStart(input.packageId, pendingToken)
    }
  }

  async resumeLocalExecution(runId: string): Promise<SsisResumeExecutionResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.resumeExecution) return { runId, resumed: false, found: false }
    return unwrap(await ssis.resumeExecution({ runId }))
  }

  toggleAttachedDataViewer(packageId: string, spec: SsisDataViewerAttachSpec): boolean {
    const cur = this.host.getSnapshot().attachedViewersByPackage[packageId] ?? []
    const existing = cur.find(item => item.pathId === spec.pathId && item.taskId === spec.taskId)
    let next: readonly SsisDataViewerAttachSpec[]
    let attached: boolean
    if (existing) {
      next = cur.filter(item => !(item.pathId === spec.pathId && item.taskId === spec.taskId))
      attached = false
    } else {
      if (cur.length >= ssisDataViewerLimits.maxViewersPerRun) {
        this.host.patch({ error: `At most ${ssisDataViewerLimits.maxViewersPerRun} Data Viewers may be attached per package run.` })
        return false
      }
      next = [...cur, spec]
      attached = true
    }
    this.host.patch({
      attachedViewersByPackage: { ...this.host.getSnapshot().attachedViewersByPackage, [packageId]: next }
    })
    return attached
  }

  detachAttachedDataViewer(packageId: string, pathId: string): void {
    const cur = this.host.getSnapshot().attachedViewersByPackage[packageId]
    if (!cur) return
    this.host.patch({
      attachedViewersByPackage: {
        ...this.host.getSnapshot().attachedViewersByPackage,
        [packageId]: cur.filter(item => item.pathId !== pathId)
      }
    })
  }

  async controlDataViewer(input: SsisDataViewerControlInput): Promise<SsisDataViewerControlResult> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.controlDataViewer) {
      return { runId: input.runId, viewerId: input.viewerId, action: input.action, applied: false, found: false, state: 'unsupported' }
    }
    return unwrap(await ssis.controlDataViewer(input))
  }

  /**
   * Detaches every viewer of the package's active run. One without rows yet, or whose path has finished a pass of a loop, can
   * already be paused in the runner, and would hold the run at its next buffer with nothing left to resume it.
   */
  detachActiveDataViewers(packageId: string): void {
    const snap = this.host.getSnapshot()
    const exec = snap.executionsByPackage[packageId]
    if (exec?.status !== 'starting' && exec?.status !== 'paused' && exec?.status !== 'running') return
    if (!exec.runId || this.dataViewersClosed(packageId)) return
    const live = snap.liveViewersByPackage[packageId] ?? {}
    for (const viewerId of new Set([...(snap.attachedViewersByPackage[packageId] ?? []).map(spec => spec.viewerId), ...Object.keys(live)])) {
      const state = live[viewerId]?.state
      if (state === 'detached' || state === 'released') continue
      void this.controlDataViewer({ runId: exec.runId, viewerId, action: 'detach' }).catch(() => {})
    }
  }

  scrubDataViewers(packageId: string, viewerId?: string): void {
    const snap = this.host.getSnapshot()
    const cur = snap.liveViewersByPackage
    const pkgMap = cur[packageId]
    const activeRunId = snap.executionsByPackage[packageId]?.runId
    if (viewerId) {
      const existing = pkgMap?.[viewerId]
      if (existing?.runId) this.reducer.rememberViewerTombstone(existing.runId, viewerId)
      if (activeRunId) this.reducer.rememberViewerTombstone(activeRunId, viewerId)
    } else {
      this.viewerClosings.set(packageId, (this.viewerClosings.get(packageId) ?? 0) + 1)
      if (pkgMap) {
        for (const viewer of Object.values(pkgMap)) {
          if (viewer.runId) this.reducer.rememberViewerTombstone(viewer.runId, viewer.viewerId)
        }
      }
      if (activeRunId) this.reducer.rememberViewerTombstone(activeRunId, undefined, packageId)
    }
    if (pkgMap) {
      const nextAll = { ...cur }
      if (viewerId) {
        const nextPkg = { ...pkgMap }
        delete nextPkg[viewerId]
        nextAll[packageId] = nextPkg
      } else {
        delete nextAll[packageId]
      }
      this.host.patch({ liveViewersByPackage: nextAll })
    }
    if (this.host.api.ssisStudio?.scrubDataViewers) {
      void this.host.api.ssisStudio.scrubDataViewers({ packageId, ...(viewerId ? { viewerId } : {}) }).catch(() => {})
    }
  }

  /** Whether the Data Viewers of the package's latest run were closed: they show no more rows until the next run. */
  dataViewersClosed(packageId: string): boolean {
    const runId = this.host.getSnapshot().executionsByPackage[packageId]?.runId
    return !!runId && this.reducer.closedViewerRuns.has(`${runId}\0${packageId}`)
  }

  async exportDataViewer(input: SsisDataViewerExportInput): Promise<SsisDataViewerExportResult | null> {
    const ssis = this.host.api.ssisStudio
    if (!ssis?.exportDataViewer) throw new Error('Data Viewer export is unavailable in this session.')
    return unwrap(await ssis.exportDataViewer(input))
  }

  async listPerfRuns(input: SsisPerfListRunsInput): Promise<SsisPerfListRunsView> {
    const fn = this.host.api.ssisStudio?.listPerfRuns
    if (!fn) throw new Error('SSISDB Performance History bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async loadPerfRun(input: SsisPerfLoadRunInput, meta?: { readonly serverLabel?: string }): Promise<SsisPerfSnapshot> {
    const fn = this.host.api.ssisStudio?.loadPerfRun
    if (!fn) throw new Error('SSISDB Performance History bridge is unavailable.')
    const loaded = unwrap(await fn(input))
    if (!loaded.catalogAvailable) throw new Error(loaded.error || 'Could not load SSISDB execution telemetry.')
    const snapshot = buildSsisDbPerfSnapshot(input.packageId, loaded, {
      connectionId: input.connectionId,
      ...(meta?.serverLabel ? { serverLabel: meta.serverLabel } : {})
    })
    if (!this.host.isDisposed()) {
      const cur = this.host.getSnapshot()
      this.host.patch({
        perfByPackage: { ...cur.perfByPackage, [input.packageId]: snapshot },
        heatMapEnabledByPackage: { ...cur.heatMapEnabledByPackage, [input.packageId]: true }
      })
    }
    return snapshot
  }

  setHeatMapEnabled(packageId: string, enabled: boolean): void {
    const cur = this.host.getSnapshot()
    if (cur.heatMapEnabledByPackage[packageId] === enabled) return
    this.host.patch({ heatMapEnabledByPackage: { ...cur.heatMapEnabledByPackage, [packageId]: enabled } })
  }

  setPerfSnapshot(packageId: string, snapshot: SsisPerfSnapshot | null, enableHeatMap?: boolean): void {
    const cur = this.host.getSnapshot()
    const nextPerf = { ...cur.perfByPackage }
    const nextHeat = { ...cur.heatMapEnabledByPackage }
    if (snapshot) {
      nextPerf[packageId] = snapshot
      if (enableHeatMap !== undefined) nextHeat[packageId] = enableHeatMap
    } else {
      this.reducer.livePerfRunsByPackage.delete(packageId)
      delete nextPerf[packageId]
      nextHeat[packageId] = false
    }
    this.host.patch({ perfByPackage: nextPerf, heatMapEnabledByPackage: nextHeat })
  }

  applyExecutionTargets(snapshot: SsisExecutionTargetsSnapshot): void {
    const prev = this.host.getSnapshot().executionTargets
    const prevResolved = prev?.resolvedTargetId ?? prev?.selectedTargetId
    const nextResolved = snapshot.resolvedTargetId ?? snapshot.selectedTargetId
    this.host.patch({ executionTargets: snapshot })
    if (prevResolved && nextResolved && prevResolved !== nextResolved) {
      for (const pkg of this.host.getSnapshot().openPackages) {
        if (this.host.getSnapshot().portabilityByPackage[pkg.id]) {
          void this.analyzePortability(pkg.id, nextResolved)
        }
      }
    }
  }

  async refreshExecutionTargets(forceRefresh = false): Promise<SsisExecutionTargetsSnapshot | null> {
    const fn = this.host.api.ssisStudio?.listExecutionTargets
    if (!fn || this.host.isDisposed()) return null
    const request = this.targetRequest
    try {
      const res = await fn({ forceRefresh })
      if (this.host.isDisposed() || !res.ok || request !== this.targetRequest) return null
      this.applyExecutionTargets(res.value)
      return res.value
    } catch {
      return null
    }
  }

  async selectExecutionTarget(input: SsisExecutionSelectTargetInput): Promise<SsisExecutionTargetsSnapshot | null> {
    const fn = this.host.api.ssisStudio?.selectExecutionTarget
    if (!fn || this.host.isDisposed()) return null
    const request = ++this.targetRequest
    const result = await fn(input)
    if (this.host.isDisposed() || request !== this.targetRequest) return null
    const snapshot = unwrap(result)
    this.applyExecutionTargets(snapshot)
    return snapshot
  }

  async analyzePortability(packageId: string, targetId?: string): Promise<SsisPortabilityReport | null> {
    const fn = this.host.api.ssisStudio?.analyzePortability
    if (!fn || this.host.isDisposed()) return null
    const gen = (this.portabilityGenByPackage.get(packageId) ?? 0) + 1
    this.portabilityGenByPackage.set(packageId, gen)
    const cur = this.host.getSnapshot()
    const effectiveTargetId = targetId ?? cur.executionTargets?.resolvedTargetId ?? cur.executionTargets?.selectedTargetId
    const prev = cur.portabilityByPackage[packageId]
    const prevMatchesTarget = !effectiveTargetId || prev?.report?.resolvedTargetId === effectiveTargetId
    this.host.patch({
      portabilityByPackage: {
        ...cur.portabilityByPackage,
        [packageId]: {
          packageId,
          ...(effectiveTargetId ? { targetId: effectiveTargetId } : {}),
          report: prevMatchesTarget ? (prev?.report ?? null) : null,
          loading: true
        }
      }
    })
    try {
      const res = await fn({ packageId, ...(targetId ? { targetId } : {}) })
      if (this.host.isDisposed() || this.portabilityGenByPackage.get(packageId) !== gen) return null
      if (!res.ok) {
        const latest = this.host.getSnapshot()
        const latestEntry = latest.portabilityByPackage[packageId]
        const keepPrev = !effectiveTargetId || latestEntry?.report?.resolvedTargetId === effectiveTargetId
        this.host.patch({
          portabilityByPackage: {
            ...latest.portabilityByPackage,
            [packageId]: {
              packageId,
              ...(effectiveTargetId ? { targetId: effectiveTargetId } : {}),
              report: keepPrev ? (latestEntry?.report ?? null) : null,
              loading: false,
              error: res.error
            }
          }
        })
        return null
      }
      const latest = this.host.getSnapshot()
      const resolvedId = res.value.resolvedTargetId ?? effectiveTargetId
      this.host.patch({
        portabilityByPackage: {
          ...latest.portabilityByPackage,
          [packageId]: {
            packageId,
            ...(resolvedId ? { targetId: resolvedId } : {}),
            report: res.value,
            loading: false
          }
        }
      })
      return res.value
    } catch (error) {
      if (this.host.isDisposed() || this.portabilityGenByPackage.get(packageId) !== gen) return null
      const latest = this.host.getSnapshot()
      const latestEntry = latest.portabilityByPackage[packageId]
      const keepPrev = !effectiveTargetId || latestEntry?.report?.resolvedTargetId === effectiveTargetId
      this.host.patch({
        portabilityByPackage: {
          ...latest.portabilityByPackage,
          [packageId]: {
            packageId,
            ...(effectiveTargetId ? { targetId: effectiveTargetId } : {}),
            report: keepPrev ? (latestEntry?.report ?? null) : null,
            loading: false,
            error: error instanceof Error ? error.message : 'Could not analyze package portability.'
          }
        }
      })
      return null
    }
  }

  async previewTierBMigration(input: SsisTierBMigrationPreviewInput): Promise<SsisTierBMigrationPreview> {
    const fn = this.host.api.ssisStudio?.previewTierBMigration
    if (!fn) throw new Error('Tier A -> Tier B migration preview bridge is unavailable.')
    return unwrap(await fn(input))
  }

  async applyTierBMigration(input: SsisTierBMigrationApplyInput): Promise<SsisTierBMigrationApplyResult> {
    const fn = this.host.api.ssisStudio?.applyTierBMigration
    if (!fn) throw new Error('Tier A -> Tier B migration apply bridge is unavailable.')
    return unwrap(await fn(input))
  }
}
