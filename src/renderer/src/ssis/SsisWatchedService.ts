// Status bar watcher for SSIS package executions started from Varia: mirrors AgentJobStatusService using the
// `ssis.watched` live source (`whileHidden: 'statusOnly'`). Follows up to 3 active executions per connection until they
// reach a final catalog status, with guarded Stop in Watching and on the run tab.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { liveProbes } from '../../../shared/live/catalog'
import { ssisLimits } from '../../../shared/ssis/catalog'
import { durationText, executionOperationType, executionRunning, statusLabel } from '../../../shared/ssis/execution'
import { operationStoppable } from '../../../shared/ssis/operations'
import type { SsisExecuteResult } from '../../../shared/ssis/schema'
import { onUnexpectedError } from '../core/errors'
import type { ToastInput } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { LiveHandle, LiveService } from '../live/LiveService'
import type { LiveConnection } from '../services/connections'
import { watchIdentity, watchOverflowLimit, type WatchIdentity } from '../services/watch-overflow'
import type { LaunchCapacity } from '../services/launch-capacity'
import type { StartedExecution } from './SsisExecutePackageService'
import { stopNotice, type SsisOperationsService } from './SsisOperationsService'

export const ssisWatchedSource = 'ssis.watched' as const
export const ssisWatchedProbe = 'ssis.watched.runs' as const

export type WatchedSsisPhase = 'running' | 'ended' | 'unknown'

export interface WatchedSsisEntry {
  readonly key: string
  readonly connectionId: string
  readonly targetId?: string
  readonly generation?: number
  readonly server: string
  readonly label: string
  readonly executionId: number
  readonly folder: string
  readonly project: string
  readonly package: string
  readonly phase: WatchedSsisPhase
  readonly status: number
  readonly elapsedSec: number
  readonly errors: number
  readonly warnings: number
  readonly tasksDone: number
  readonly tasksTotal: number
  readonly stopping?: true
  readonly error?: string
}

export interface SsisWatchedSnapshot {
  /** Newest first. */
  readonly runs: readonly WatchedSsisEntry[]
  readonly overflow: readonly (WatchIdentity & Pick<WatchedSsisEntry, 'label' | 'executionId' | 'folder' | 'project' | 'package'>)[]
  readonly overflowTruncated?: boolean
}

export interface SsisWatchedServiceOptions {
  readonly launchCapacity?: LaunchCapacity
  readonly api: Pick<VariaApi, 'executeSsis'>
  readonly live: Pick<LiveService, 'open'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly operations?: Pick<SsisOperationsService, 'reserveStop'>
  readonly notify?: (toast: ToastInput) => void
  readonly newId?: () => string
}

const isActive = (entry: WatchedSsisEntry) => entry.phase === 'running'
export const canStopWatchedSsis = (entry: WatchedSsisEntry) => isActive(entry)
  && operationStoppable(executionOperationType, entry.status) && !!entry.folder && !!entry.project && !!entry.package
  && Number.isSafeInteger(entry.executionId) && entry.executionId > 0
const metricsPerSlot = 6

export function watchedSsisText(entry: WatchedSsisEntry): string {
  const pkg = entry.package.replace(/\.dtsx$/i, '')
  return `SSIS: ${pkg} · ${watchedSsisStatusText(entry)}`
}

export function watchedSsisStatusText(entry: WatchedSsisEntry): string {
  const state = entry.phase === 'unknown' ? 'Status unknown' : statusLabel(entry.status || 2)
  const progress = entry.tasksTotal > 0 && entry.phase === 'running' ? ` (${entry.tasksDone}/${entry.tasksTotal})` : ''
  const elapsed = entry.elapsedSec > 0 ? ` · ${durationText(entry.elapsedSec)}` : ''
  return `${state}${progress}${elapsed}`
}

export class SsisWatchedService extends SnapshotStore<SsisWatchedSnapshot> implements Disposable {
  private readonly newId: () => string
  private readonly overflow?: ReturnType<LaunchCapacity['overflow']>
  private readonly views = new Map<string, { readonly handle: LiveHandle; readonly slots: readonly string[]; readonly generation?: number; readonly stop: () => void }>()
  /** A failed stream retries only on a new binding. An observed disconnect can resume in place. */
  private readonly interruptedKeys = new Map<string, 'stream' | 'connection'>()
  private readonly stopConnections: () => void
  private disposed = false

  constructor(private readonly options: SsisWatchedServiceOptions) {
    super({ runs: [], overflow: [] })
    this.overflow = options.launchCapacity?.overflow({
      size: () => this.getSnapshot().overflow.length,
      keepNewest: limit => {
        const snapshot = this.getSnapshot()
        this.publish({ ...snapshot, overflow: snapshot.overflow.slice(0, limit),
          overflowTruncated: snapshot.runs.length || limit ? true : undefined })
      }
    })
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.stopConnections = options.connections.subscribe(() => {
      try { this.connectionsChanged() } catch (error) { onUnexpectedError(error) }
    })
  }

  /** Registers an execution just started from Varia so the status bar tracks it until completion. */
  watch(started: StartedExecution): void {
    if (this.disposed) return
    const conn = this.options.connections.getSnapshot().find(c => c.id === started.connectionId)
    const targetId = conn?.targetId
    const keep = (entry: Pick<WatchedSsisEntry, 'executionId' | 'connectionId' | 'targetId'>) => !(
      entry.executionId === started.executionId
      && (entry.connectionId === started.connectionId || (!!targetId && entry.targetId === targetId))
    )
    const snapshot = this.getSnapshot()
    const others = snapshot.runs.filter(keep)
    for (const item of snapshot.runs) if (!keep(item)) this.interruptedKeys.delete(item.key)
    const live = this.isLive(started.connectionId)
    const entry: WatchedSsisEntry = {
      key: this.newId(),
      connectionId: started.connectionId,
      generation: conn?.generation,
      ...(targetId ? { targetId } : {}),
      server: started.server,
      label: started.label,
      executionId: started.executionId,
      folder: started.folder,
      project: started.project,
      package: started.package,
      phase: live ? 'running' : 'unknown',
      status: 2,
      elapsedSec: 0,
      errors: 0,
      warnings: 0,
      tasksDone: 0,
      tasksTotal: 0
    }
    if (!live) this.interruptedKeys.set(entry.key, 'connection')
    const ended = others.filter(item => item.connectionId === started.connectionId && !isActive(item))
    const dropped = new Set(ended.slice(ssisLimits.watchedExecutions).map(item => item.key))
    for (const key of dropped) this.interruptedKeys.delete(key)
    this.publishRuns([entry, ...others.filter(item => !dropped.has(item.key))], snapshot.overflow.filter(keep))
    for (const old of snapshot.runs) if (!keep(old) && old.connectionId !== started.connectionId) this.follow(old.connectionId)
    if (live) this.follow(started.connectionId)
  }

  /** A reconnect can also bring several formerly separate watches to one connection. */
  private publishRuns(runs: readonly WatchedSsisEntry[], overflow = this.getSnapshot().overflow): void {
    const counts = new Map<string, number>()
    const displaced: SsisWatchedSnapshot['overflow'][number][] = []
    const kept = runs.filter(entry => {
      if (!isActive(entry)) return true
      const count = (counts.get(entry.connectionId) ?? 0) + 1
      counts.set(entry.connectionId, count)
      if (count <= ssisLimits.watchedExecutions) return true
      this.interruptedKeys.delete(entry.key)
      displaced.push({ ...watchIdentity(entry), label: entry.label, executionId: entry.executionId, folder: entry.folder, project: entry.project, package: entry.package })
      return false
    })
    const limit = Math.min(watchOverflowLimit, this.overflow?.available() ?? watchOverflowLimit)
    const links = [...displaced, ...overflow]
    this.publish({ runs: kept, overflow: links.slice(0, limit), overflowTruncated: this.getSnapshot().overflowTruncated || links.length > limit })
  }

  dismiss(key: string): void {
    if (this.disposed) return
    const snapshot = this.getSnapshot()
    const entry = snapshot.runs.find(item => item.key === key)
    const overflow = entry ? snapshot.overflow : snapshot.overflow.filter(item => item.key !== key)
    if (!entry && overflow.length === snapshot.overflow.length) return
    const runs = entry ? snapshot.runs.filter(item => item.key !== key) : snapshot.runs
    this.interruptedKeys.delete(key)
    this.publish({ runs, overflow, overflowTruncated: runs.length || overflow.length ? snapshot.overflowTruncated : undefined })
    if (entry) this.follow(entry.connectionId)
  }

  async stop(key: string, shown?: WatchIdentity): Promise<void> {
    if (this.disposed) return
    const entry = this.getSnapshot().runs.find(item => item.key === key)
    if (!entry || entry.stopping || !canStopWatchedSsis(entry) || !this.bound(entry)
      || (shown && (shown.key !== key || !this.bound(shown) || shown.connectionId !== entry.connectionId))) return
    const requestId = this.newId()
    const release = this.options.operations?.reserveStop(entry.connectionId, entry.generation, entry.executionId, requestId)
    if (this.options.operations && !release) return
    let result: ApiResult<SsisExecuteResult>
    try {
      this.update(key, { stopping: true, error: undefined })
      if (this.disposed || !this.bound(entry) || !this.getSnapshot().runs.some(item => item.key === key && canStopWatchedSsis(item))) {
        if (!this.disposed) this.update(key, { stopping: undefined })
        return
      }
      result = await this.options.api.executeSsis({
        connectionId: entry.connectionId,
        requestId,
        action: { verb: 'stopOperation', operationId: entry.executionId, expectedExecution: { folder: entry.folder, project: entry.project, package: entry.package } }
      })
    } catch (thrown) {
      result = { ok: false, error: thrown instanceof Error ? thrown.message : String(thrown), code: 'BACKEND_ERROR' }
    } finally {
      release?.()
    }
    if (this.disposed) return
    const current = this.getSnapshot().runs.find(item => item.key === key)
    // Dismissing or displacing a watch removes the row that would have shown this request's outcome.
    if (!current) {
      const notice = stopNotice({ id: entry.executionId, name: entry.package }, result)
      this.options.notify?.({ severity: notice.tone, message: `${entry.label} · #${entry.executionId} · ${notice.text}` })
      return
    }
    let failure = result && !result.ok ? result.error : undefined
    if (!failure && result?.ok && result.value.error && result.value.error.code !== 'ALREADY_FINAL') {
      failure = result.value.error.message
    }
    this.update(key, { stopping: undefined, ...failure ? { error: `Stop failed: ${failure}` } : {} })
    if (!failure && this.bound(current)) this.views.get(current.connectionId)?.handle.refresh()
  }

  private follow(connectionId: string): void {
    if (this.disposed) return
    const slots = this.getSnapshot().runs
      .filter(entry => entry.connectionId === connectionId && isActive(entry) && this.bound(entry))
      .slice(0, ssisLimits.watchedExecutions)
      .map(entry => entry.key)
    const current = this.views.get(connectionId)
    const generation = this.options.connections.getSnapshot().find(item => item.id === connectionId)?.generation
    if (current && current.generation === generation && current.slots.length === slots.length && current.slots.every((key, i) => key === slots[i])) return
    current?.stop()
    this.views.delete(connectionId)
    if (!slots.length || !this.isLive(connectionId)) return
    const ids = slots.map(key => this.getSnapshot().runs.find(entry => entry.key === key)!.executionId)
    let ended = false
    const handle = this.options.live.open({
      connectionId,
      source: ssisWatchedSource,
      args: { watch: ids },
      whileHidden: 'statusOnly',
      probes: [{ probe: ssisWatchedProbe, intervalMs: liveProbes[ssisWatchedProbe].intervalMs.default }]
    }, {
      key: 'ssis-watched:' + connectionId,
      visible: () => true,
      connectionId: () => this.isLive(connectionId) ? connectionId : undefined,
      closed: () => ended,
      subscribe: listener => this.options.connections.subscribe(listener)
    })
    if (handle.getSnapshot().status === 'ended') {
      ended = true
      handle.dispose()
      const runs = this.getSnapshot().runs.map(entry => {
        if (entry.connectionId === connectionId && isActive(entry)) {
          this.interruptedKeys.set(entry.key, 'stream')
          return { ...entry, phase: 'unknown' as const }
        }
        return entry
      })
      this.publish({ ...this.getSnapshot(), runs })
      return
    }
    const ticks = handle.onTick(({ tick }) => {
      if (ended || this.disposed || this.views.get(connectionId)?.handle !== handle) return
      if (tick.errors?.some(error => error.probe === ssisWatchedProbe && error.terminal)) {
        queueMicrotask(() => this.viewEnded(connectionId, handle))
        return
      }
      const sample = tick.samples.find(item => item.probe === ssisWatchedProbe && item.metrics)
      if (!sample?.metrics) return
      let runs = this.getSnapshot().runs
      let changed = false
      let anyEnded = false
      slots.forEach((key, slot) => {
        const entry = runs.find(item => item.key === key)
        if (!entry || !isActive(entry) || entry.connectionId !== connectionId || !this.bound(entry)) return
        const base = slot * metricsPerSlot
        const status = sample.metrics![base] ?? 0
        const elapsedSec = sample.metrics![base + 1] ?? entry.elapsedSec
        const tasksDone = sample.metrics![base + 2] ?? entry.tasksDone
        const tasksTotal = sample.metrics![base + 3] ?? entry.tasksTotal
        const errors = sample.metrics![base + 4] ?? entry.errors
        const warnings = sample.metrics![base + 5] ?? entry.warnings
        const phase: WatchedSsisPhase = status <= 0 ? 'unknown' : executionRunning(status) ? 'running' : 'ended'
        if (phase !== 'running') anyEnded = true
        if (entry.phase === phase && entry.status === status && entry.elapsedSec === elapsedSec
          && entry.errors === errors && entry.warnings === warnings && entry.tasksDone === tasksDone && entry.tasksTotal === tasksTotal) return
        runs = runs.map(item => item.key === key ? { ...item, phase, status, elapsedSec, errors, warnings, tasksDone, tasksTotal } : item)
        changed = true
      })
      if (!changed) return
      this.publish({ ...this.getSnapshot(), runs })
      if (anyEnded) queueMicrotask(() => { if (!this.disposed) this.follow(connectionId) })
    })
    const checkStatus = () => {
      const snapshot = handle.getSnapshot(), probe = snapshot.probes?.[ssisWatchedProbe]
      if (ended || this.disposed || snapshot.status === 'connecting') return
      // Paused probes and dormant handles can resume, including when the hidden status-only slots fill.
      if (snapshot.status === 'ended' || snapshot.status === 'lost' || probe?.state === 'unavailable' || probe?.error?.terminal) {
        queueMicrotask(() => this.viewEnded(connectionId, handle))
      }
    }
    const stopStatus = handle.subscribe(checkStatus)
    this.views.set(connectionId, {
      handle,
      slots,
      generation,
      stop: () => { ended = true; stopStatus(); ticks.dispose(); handle.dispose() }
    })
    checkStatus()
  }

  private viewEnded(connectionId: string, handle: LiveHandle): void {
    const view = this.views.get(connectionId)
    if (this.disposed || view?.handle !== handle) return
    view.stop()
    this.views.delete(connectionId)
    const runs = this.getSnapshot().runs.map(entry => {
      if (entry.connectionId !== connectionId || !view.slots.includes(entry.key) || !isActive(entry)) return entry
      this.interruptedKeys.set(entry.key, 'stream')
      return { ...entry, phase: 'unknown' as const }
    })
    this.publish({ ...this.getSnapshot(), runs })
  }

  private bound(entry: WatchIdentity): boolean {
    return this.options.connections.getSnapshot().some(c => c.id === entry.connectionId && !c.lost && (!c.lifecycle || c.lifecycle.state === 'connected')
      && c.generation === entry.generation && c.targetId === entry.targetId)
  }

  private connectionsChanged(): void {
    const connections = this.options.connections.getSnapshot()
    const liveByTarget = new Map<string, LiveConnection>()
    for (const c of connections) {
      if (c.targetId && !c.lost && (!c.lifecycle || c.lifecycle.state === 'connected')) {
        liveByTarget.set(c.targetId, c)
      }
    }
    const runs = this.getSnapshot().runs
    let changed = false
    const toFollow = new Set<string>()
    const next = runs.map(entry => {
      if (this.bound(entry)) {
        if (entry.phase === 'unknown' && this.interruptedKeys.get(entry.key) === 'connection') {
          this.interruptedKeys.delete(entry.key)
          toFollow.add(entry.connectionId)
          changed = true
          return { ...entry, phase: 'running' as const }
        }
        return entry
      }
      const rebound = entry.targetId ? liveByTarget.get(entry.targetId) : undefined
      if (rebound) {
        const shouldResume = isActive(entry) || (entry.phase === 'unknown' && this.interruptedKeys.has(entry.key))
        if (shouldResume) {
          this.interruptedKeys.delete(entry.key)
          toFollow.add(rebound.id)
        }
        changed = true
        return {
          ...entry,
          connectionId: rebound.id,
          generation: rebound.generation,
          server: rebound.server,
          label: rebound.displayName || rebound.server,
          ...(shouldResume ? { phase: 'running' as const } : {})
        }
      }
      if (this.interruptedKeys.has(entry.key)) this.interruptedKeys.set(entry.key, 'connection')
      if (isActive(entry)) {
        this.interruptedKeys.set(entry.key, 'connection')
        changed = true
        return { ...entry, phase: 'unknown' as const }
      }
      return entry
    })
    const overflow = this.getSnapshot().overflow.map(entry => {
      if (!entry.targetId || this.bound(entry)) return entry
      const restored = liveByTarget.get(entry.targetId)
      if (!restored) return entry
      changed = true
      return { ...entry, connectionId: restored.id, generation: restored.generation, server: restored.server, label: restored.displayName || restored.server }
    })
    if (changed) this.publishRuns(next, overflow)
    for (const connectionId of this.views.keys()) toFollow.add(connectionId)
    for (const connectionId of toFollow) this.follow(connectionId)
  }

  private isLive(connectionId: string): boolean {
    return this.options.connections.getSnapshot().some(c => c.id === connectionId && !c.lost && (!c.lifecycle || c.lifecycle.state === 'connected'))
  }

  private update(key: string, patch: Partial<WatchedSsisEntry>): void {
    const runs = this.getSnapshot().runs.map(entry => {
      if (entry.key !== key) return entry
      const next = { ...entry, ...patch } as WatchedSsisEntry & Record<string, unknown>
      for (const field of Object.keys(patch)) if (next[field] === undefined) delete next[field]
      return next as WatchedSsisEntry
    })
    this.publish({ ...this.getSnapshot(), runs })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.overflow?.dispose()
    this.stopConnections()
    this.interruptedKeys.clear()
    for (const view of this.views.values()) view.stop()
    this.views.clear()
    this.clearListeners()
  }
}
