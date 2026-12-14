// Status bar watcher for SSIS package executions started from Varia: mirrors AgentJobStatusService using the
// `ssis.watched` live source (`whileHidden: 'statusOnly'`). Follows up to 3 active executions per connection until they
// reach a final catalog status, supporting one-click Stop, Dismiss, and opening the live Run Page.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import { liveProbes } from '../../../shared/live/catalog'
import { ssisLimits } from '../../../shared/ssis/catalog'
import { durationText, executionRunning, statusLabel } from '../../../shared/ssis/execution'
import type { SsisExecuteResult } from '../../../shared/ssis/schema'
import { onUnexpectedError } from '../core/errors'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { LiveHandle, LiveService } from '../live/LiveService'
import type { LiveConnection } from '../services/connections'
import type { StartedExecution } from './SsisExecutePackageService'

export const ssisWatchedSource = 'ssis.watched' as const
export const ssisWatchedProbe = 'ssis.watched.runs' as const

export type WatchedSsisPhase = 'running' | 'ended' | 'unknown'

export interface WatchedSsisEntry {
  readonly key: string
  readonly connectionId: string
  readonly targetId?: string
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
}

export interface SsisWatchedServiceOptions {
  readonly api: Pick<VariaApi, 'executeSsis'>
  readonly live: Pick<LiveService, 'open'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly newId?: () => string
}

const isActive = (entry: WatchedSsisEntry) => entry.phase === 'running'
const metricsPerSlot = 6

export function watchedSsisText(entry: WatchedSsisEntry): string {
  const pkg = entry.package.replace(/\.dtsx$/i, '')
  const state = entry.phase === 'unknown' ? 'Status unknown' : statusLabel(entry.status || 2)
  const progress = entry.tasksTotal > 0 && entry.phase === 'running' ? ` (${entry.tasksDone}/${entry.tasksTotal})` : ''
  const elapsed = entry.elapsedSec > 0 ? ` · ${durationText(entry.elapsedSec)}` : ''
  return `SSIS: ${pkg} · ${state}${progress}${elapsed}`
}

export class SsisWatchedService extends SnapshotStore<SsisWatchedSnapshot> implements Disposable {
  private readonly newId: () => string
  private readonly views = new Map<string, { readonly handle: LiveHandle; readonly slots: readonly string[]; readonly stop: () => void }>()
  private readonly interruptedKeys = new Set<string>()
  private readonly stopConnections: () => void
  private disposed = false

  constructor(private readonly options: SsisWatchedServiceOptions) {
    super({ runs: [] })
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
    const others = this.getSnapshot().runs.filter(entry => !(
      entry.executionId === started.executionId
      && (entry.connectionId === started.connectionId || (!!targetId && entry.targetId === targetId))
    ))
    const live = this.isLive(started.connectionId)
    const entry: WatchedSsisEntry = {
      key: this.newId(),
      connectionId: started.connectionId,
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
    if (!live) this.interruptedKeys.add(entry.key)
    const active = others.filter(item => item.connectionId === started.connectionId && isActive(item))
    const ended = others.filter(item => item.connectionId === started.connectionId && !isActive(item))
    const dropped = new Set([...active.slice(ssisLimits.watchedExecutions - 1), ...ended.slice(ssisLimits.watchedExecutions)].map(item => item.key))
    for (const key of dropped) this.interruptedKeys.delete(key)
    this.publish({ runs: [entry, ...others.filter(item => !dropped.has(item.key))] })
    if (live) this.follow(started.connectionId)
  }

  dismiss(key: string): void {
    if (this.disposed) return
    const entry = this.getSnapshot().runs.find(item => item.key === key)
    if (!entry) return
    this.interruptedKeys.delete(key)
    this.publish({ runs: this.getSnapshot().runs.filter(item => item.key !== key) })
    this.follow(entry.connectionId)
  }

  async stop(key: string): Promise<void> {
    if (this.disposed) return
    const entry = this.getSnapshot().runs.find(item => item.key === key)
    if (!entry || entry.stopping || !isActive(entry)) return
    this.update(key, { stopping: true, error: undefined })
    let result: ApiResult<SsisExecuteResult> | undefined
    let failure: string | undefined
    try {
      result = await this.options.api.executeSsis({
        connectionId: entry.connectionId,
        requestId: this.newId(),
        action: { verb: 'stopOperation', operationId: entry.executionId, expectedExecution: { folder: entry.folder, project: entry.project, package: entry.package } }
      })
    } catch (thrown) {
      failure = thrown instanceof Error ? thrown.message : String(thrown)
    }
    if (this.disposed) return
    if (!failure && result && !result.ok) failure = result.error
    if (!failure && result?.ok && result.value.error && result.value.error.code !== 'ALREADY_FINAL') {
      failure = result.value.error.message
    }
    this.update(key, { stopping: undefined, ...failure ? { error: `Stop failed: ${failure}` } : {} })
    const currentConnectionId = this.getSnapshot().runs.find(item => item.key === key)?.connectionId ?? entry.connectionId
    if (!failure) this.views.get(currentConnectionId)?.handle.refresh()
  }

  private follow(connectionId: string): void {
    if (this.disposed) return
    const slots = this.getSnapshot().runs
      .filter(entry => entry.connectionId === connectionId && isActive(entry))
      .slice(0, ssisLimits.watchedExecutions)
      .map(entry => entry.key)
    const current = this.views.get(connectionId)
    if (current && current.slots.length === slots.length && current.slots.every((key, i) => key === slots[i])) return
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
          this.interruptedKeys.add(entry.key)
          return { ...entry, phase: 'unknown' as const }
        }
        return entry
      })
      this.publish({ runs })
      return
    }
    const ticks = handle.onTick(({ tick }) => {
      const sample = tick.samples.find(item => item.probe === ssisWatchedProbe && item.metrics)
      if (!sample?.metrics) return
      let runs = this.getSnapshot().runs
      let changed = false
      let anyEnded = false
      slots.forEach((key, slot) => {
        const entry = runs.find(item => item.key === key)
        if (!entry || !isActive(entry)) return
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
      this.publish({ runs })
      if (anyEnded) queueMicrotask(() => { if (!this.disposed) this.follow(connectionId) })
    })
    const stopStatus = handle.subscribe(() => {
      if (ended || this.disposed || handle.getSnapshot().status !== 'ended') return
      queueMicrotask(() => {
        if (this.disposed || this.views.get(connectionId)?.handle !== handle) return
        this.views.get(connectionId)?.stop()
        this.views.delete(connectionId)
        const runs = this.getSnapshot().runs.map(entry => {
          if (entry.connectionId === connectionId && isActive(entry)) {
            this.interruptedKeys.add(entry.key)
            return { ...entry, phase: 'unknown' as const }
          }
          return entry
        })
        this.publish({ runs })
      })
    })
    this.views.set(connectionId, {
      handle,
      slots,
      stop: () => { ended = true; stopStatus(); ticks.dispose(); handle.dispose() }
    })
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
      if (this.isLive(entry.connectionId)) {
        if (entry.phase === 'unknown' && this.interruptedKeys.has(entry.key)) {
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
          server: rebound.server,
          label: rebound.displayName || rebound.server,
          ...(shouldResume ? { phase: 'running' as const } : {})
        }
      }
      if (isActive(entry)) {
        this.interruptedKeys.add(entry.key)
        changed = true
        return { ...entry, phase: 'unknown' as const }
      }
      return entry
    })
    if (changed) this.publish({ runs: next })
    for (const connectionId of [...this.views.keys()]) {
      if (!this.isLive(connectionId)) this.follow(connectionId)
    }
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
    this.publish({ runs })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopConnections()
    this.interruptedKeys.clear()
    for (const view of this.views.values()) view.stop()
    this.views.clear()
    this.clearListeners()
  }
}
