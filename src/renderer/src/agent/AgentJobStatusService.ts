// The status bar's running SQL Server Agent jobs (AG-3, docs/sql-server-agent.md): a job this window started is followed
// until it ends, through the agent.jobs source's watched and service probes. LiveService can pause and resume a hidden
// view when its status-only slots fill. Each connection has one view whose args name its followed jobs
// by slot; a change of the followed jobs opens a new view, so a sample's slots always mean the jobs that view was opened with.
// The backend schedules every read; nothing here polls.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { ActionExecuteResult } from '../../../shared/actions/schema'
import { agentLimits } from '../../../shared/agent/catalog'
import {
  agentAvailability, agentJobsSource, agentServiceProbe, agentWatchedProbe, stampMinus, watchedPhase, watchedServerNow, watchedSlot,
  type AgentAvailability, type AgentServiceSample, type WatchedJob, type WatchedPhase
} from '../../../shared/agent/jobs'
import { liveProbes } from '../../../shared/live/catalog'
import { onUnexpectedError } from '../core/errors'
import type { ToastInput } from '../core/notifications'
import { SnapshotStore } from '../core/store'
import type { Disposable, ExternalStore } from '../core/types'
import type { LiveHandle, LiveService } from '../live/LiveService'
import type { LiveConnection } from '../services/connections'
import { watchIdentity, watchOverflowLimit, type WatchIdentity } from '../services/watch-overflow'
import type { LaunchCapacity } from '../services/launch-capacity'

/** A job the status bar follows or shows the end of. */
export interface WatchedEntry {
  readonly key: string
  readonly connectionId: string
  readonly generation?: number
  readonly targetId?: string
  readonly server: string
  readonly id: string
  readonly name: string
  readonly job: WatchedJob
  readonly phase: WatchedPhase
  /** Stop Job targets the current job. Never expose it on inferred progress or a different occurrence. */
  readonly firstStart?: number
  readonly stopReady?: boolean
  /** A connection interruption resumes in place. A refused stream needs a new binding. */
  readonly interrupted?: 'connection' | 'stream'
  /** When the Start was sent (performance.now(), a monotonic clock): with a sample's server clock, the Start's time in server time. */
  readonly watchedAt: number
  /** A Stop Job is on its way for it. */
  readonly stopping?: true
  readonly error?: string
}
export interface AgentJobStatusSnapshot {
  /** Newest first. */
  readonly jobs: readonly WatchedEntry[]
  readonly overflow: readonly (WatchIdentity & Pick<WatchedEntry, 'id' | 'name'>)[]
  readonly overflowTruncated?: boolean
  /** Agent's state on each connection a view follows jobs on (the service probe's last sample). */
  readonly agent: Readonly<Record<string, AgentAvailability>>
}

export interface AgentJobStatusServiceOptions {
  readonly launchCapacity?: LaunchCapacity
  readonly notify?: (toast: ToastInput) => void
  readonly api: Pick<VariaApi, 'executeObjectAction'>
  readonly live: Pick<LiveService, 'open'>
  readonly connections: ExternalStore<readonly LiveConnection[]>
  readonly newId?: () => string
  readonly now?: () => number
}

/** A grid's yyyy-MM-dd HH:mm:ss (server time) as yyyymmddhhmmss; 0 for '' (never ran). */
export function stampOf(text: string): number {
  const digits = text.replace(/\D/g, '').slice(0, 14)
  return digits.length === 14 ? Number(digits) : 0
}
const active = (entry: WatchedEntry) => entry.phase.phase === 'starting' || entry.phase.phase === 'running'

export class AgentJobStatusService extends SnapshotStore<AgentJobStatusSnapshot> implements Disposable {
  private readonly newId: () => string
  private readonly overflow?: ReturnType<LaunchCapacity['overflow']>
  private readonly now: () => number
  /** Each connection's view and the job keys its slots name, in order. */
  private readonly views = new Map<string, { readonly handle: LiveHandle; readonly generation?: number; readonly slots: readonly string[]; readonly waiting: boolean; readonly stop: () => void }>()
  private readonly services = new Map<string, AgentServiceSample>()
  /** Agent's last read state per connection, kept across views (services is cleared when a view reopens). */
  private readonly lastKnown = new Map<string, AgentAvailability>()
  private readonly stopConnections: () => void
  private readonly clocks = new Set<(connectionId: string, stamp: number) => void>()
  private readonly displacements = new Set<(key: string) => void>()
  private disposed = false

  constructor(private readonly options: AgentJobStatusServiceOptions) {
    super({ jobs: [], agent: {}, overflow: [] })
    this.overflow = options.launchCapacity?.overflow({
      size: () => this.getSnapshot().overflow.length,
      keepNewest: limit => {
        const snapshot = this.getSnapshot()
        this.publish({ ...snapshot, overflow: snapshot.overflow.slice(0, limit),
          overflowTruncated: snapshot.jobs.length || limit ? true : undefined })
      }
    })
    this.newId = options.newId ?? (() => crypto.randomUUID())
    // Monotonic: a client clock step between the Start and the first sample must not move the Start's server time.
    this.now = options.now ?? (() => performance.now())
    // Reattachment requires the same authenticated connection target.
    this.stopConnections = options.connections.subscribe(() => { try { this.connectionsChanged() } catch (failure) { onUnexpectedError(failure) } })
  }

  /** The server clock in a watched sample also dates starts that lost their slot before the first tick. */
  onClock(listener: (connectionId: string, stamp: number) => void): () => void {
    this.clocks.add(listener)
    return () => { this.clocks.delete(listener) }
  }

  /** An accepted job giving up its slot is distinct from a dismissed or failed watch. */
  onDisplaced(listener: (key: string) => void): () => void {
    this.displacements.add(listener)
    return () => { this.displacements.delete(listener) }
  }

  /** A job Job Activity Monitor started: followed from its last run before the start (a run counts only above it). */
  watch(connectionId: string, job: { readonly id: string; readonly name: string; readonly lastRun: string }, sentAt?: number): string | undefined {
    if (this.disposed) return
    const connection = this.options.connections.getSnapshot().find(item => item.id === connectionId)
    if (!connection) return
    const id = job.id.toLowerCase()
    const keep = (entry: WatchIdentity & { readonly id: string }) => entry.id !== id || (connection.targetId
      ? entry.targetId !== connection.targetId : entry.connectionId !== connectionId || entry.generation !== connection.generation)
    const snapshot = this.getSnapshot()
    const others = snapshot.jobs.filter(keep)
    const entry: WatchedEntry = {
      key: this.newId(), connectionId, generation: connection.generation, targetId: connection.targetId, server: connection.displayName || connection.server, id, name: job.name,
      job: { before: stampOf(job.lastRun), idleSamples: 0, seenRunning: false }, phase: { phase: 'starting' }, watchedAt: sentAt ?? this.now()
    }
    // Keep completions separately from the identities that lost a watch slot.
    const ended = others.filter(item => item.connectionId === connectionId && !active(item))
    // Lost while the Start was answered: nothing can follow it, so its outcome is unknown from the start.
    const live = this.isLive(connectionId)
    const dropped = new Set(ended.slice(agentLimits.watchedJobs).map(item => item.key))
    this.publishJobs([live ? entry : { ...entry, interrupted: 'connection', phase: { phase: 'unknown', reason: 'gone' } },
      ...others.filter(item => !dropped.has(item.key))], snapshot.overflow.filter(keep))
    for (const old of snapshot.jobs) if (!keep(old) && old.connectionId !== connectionId) this.follow(old.connectionId)
    if (live) this.follow(connectionId)
    return entry.key
  }

  /** Reconnect can merge previously independent sets of slots. Keep the newest watches and link the rest. */
  private publishJobs(jobs: readonly WatchedEntry[], overflow: AgentJobStatusSnapshot['overflow']): void {
    const counts = new Map<string, number>()
    const displaced: AgentJobStatusSnapshot['overflow'][number][] = []
    const kept = jobs.filter(item => {
      if (!active(item)) return true
      const count = (counts.get(item.connectionId) ?? 0) + 1
      counts.set(item.connectionId, count)
      if (count <= agentLimits.watchedJobs) return true
      displaced.push({ ...watchIdentity(item), id: item.id, name: item.name })
      return false
    })
    const snapshot = this.getSnapshot()
    const limit = Math.min(watchOverflowLimit, this.overflow?.available() ?? watchOverflowLimit)
    const links = [...displaced, ...overflow]
    for (const item of displaced) for (const listener of this.displacements) listener(item.key)
    this.publish({ ...snapshot, jobs: kept, overflow: links.slice(0, limit), overflowTruncated: snapshot.overflowTruncated || links.length > limit })
  }

  /** Dismiss: the item goes; a job still running keeps running, unfollowed. */
  dismiss(key: string): void {
    if (this.disposed) return
    const snapshot = this.getSnapshot()
    const entry = snapshot.jobs.find(item => item.key === key)
    const overflow = entry ? snapshot.overflow : snapshot.overflow.filter(item => item.key !== key)
    if (!entry && overflow.length === snapshot.overflow.length) return
    const jobs = entry ? snapshot.jobs.filter(item => item.key !== key) : snapshot.jobs
    this.publish({ ...snapshot, jobs, overflow, overflowTruncated: jobs.length || overflow.length ? snapshot.overflowTruncated : undefined })
    if (entry) this.follow(entry.connectionId)
  }

  /** Stop Job (AG-2's verb) on a followed job; its end shows when the next sample reads it. */
  async stop(key: string, shown?: WatchedEntry): Promise<void> {
    const entry = this.getSnapshot().jobs.find(item => item.key === key)
    if (this.disposed || !entry?.stopReady || entry.stopping || !this.bound(entry)
      || (shown && (shown.key !== key || !this.bound(shown) || shown.connectionId !== entry.connectionId
        || !shown.stopReady || shown.firstStart !== entry.firstStart))) return
    this.update(key, { stopping: true, error: undefined })
    if (this.disposed || !this.bound(entry) || !this.getSnapshot().jobs.some(item => item.key === key && item.stopReady && item.firstStart === entry.firstStart)) {
      if (!this.disposed) this.update(key, { stopping: undefined })
      return
    }
    let result: ApiResult<ActionExecuteResult> | undefined, failure: string | undefined
    try {
      result = await this.options.api.executeObjectAction({ action: 'stopJob', connectionId: entry.connectionId, requestId: this.newId(), target: { kind: 'agentJob', name: entry.name }, agentIdentity: { jobId: entry.id } })
    } catch (thrown) { failure = thrown instanceof Error ? thrown.message : String(thrown) }
    if (this.disposed) return
    if (!failure && result && !result.ok) failure = result.error
    if (!failure && result?.ok && result.value.error) failure = result.value.error.message
    const current = this.getSnapshot().jobs.find(item => item.key === key)
    // A reconnect can preserve the watch key. Report the old request against the server that received it.
    if (!current || !this.bound(entry) || current.connectionId !== entry.connectionId || current.generation !== entry.generation) {
      if (current) this.update(key, { stopping: undefined })
      if (failure) this.options.notify?.({ severity: 'error', message: `${entry.server} · ${entry.name} · Stop Job failed: ${failure}` })
      return
    }
    this.update(key, { stopping: undefined, ...failure ? { error: `Stop Job failed: ${failure}` } : {} })
    if (!failure) this.views.get(entry.connectionId)?.handle.refresh()
  }

  /** A job here ended because Agent stopped or its XPs went off, and still shows. */
  private agentEnded(connectionId: string): boolean {
    return this.getSnapshot().jobs.some(entry => entry.connectionId === connectionId && entry.phase.phase === 'unknown' && (entry.phase.reason === 'agentStopped' || entry.phase.reason === 'xpsOff'))
  }

  /**
   * The connection's view: the watched and service probes for its followed jobs; or, with none followed while a job Agent's
   * stop ended still shows, the service probe alone until Agent reads usable again, so "Agent stopped" never outlives it.
   */
  private follow(connectionId: string): void {
    if (this.disposed) return
    const slots = this.getSnapshot().jobs.filter(entry => entry.connectionId === connectionId && active(entry) && this.bound(entry)).slice(0, agentLimits.watchedJobs).map(entry => entry.key)
    const last = this.lastKnown.get(connectionId)
    const waiting = !slots.length && this.isLive(connectionId) && this.agentEnded(connectionId) && (last === 'stopped' || last === 'xpsOff')
    if (!this.isLive(connectionId)) this.lastKnown.delete(connectionId)
    const current = this.views.get(connectionId)
    const generation = this.options.connections.getSnapshot().find(item => item.id === connectionId)?.generation
    if (current && current.generation === generation && current.waiting === waiting && current.slots.length === slots.length && current.slots.every((key, at) => key === slots[at])) return
    current?.stop()
    this.views.delete(connectionId)
    // A new view reads Agent's state afresh: a sample from an earlier one may be long out of date.
    this.services.delete(connectionId)
    this.publishAgent()
    if (!slots.length && !waiting) return
    const ids = slots.map(key => this.getSnapshot().jobs.find(entry => entry.key === key)!.id)
    let ended = false
    const owner = {
      key: 'agent-status:' + connectionId,
      visible: () => true,
      connectionId: () => this.isLive(connectionId) ? connectionId : undefined,
      closed: () => ended,
      subscribe: (listener: () => void) => this.options.connections.subscribe(listener)
    }
    const serviceProbe = { probe: agentServiceProbe, intervalMs: liveProbes[agentServiceProbe].intervalMs.default }
    const handle = this.options.live.open(waiting
      ? { connectionId, source: agentJobsSource, args: {}, whileHidden: 'statusOnly', probes: [serviceProbe] }
      : { connectionId, source: agentJobsSource, args: { watch: ids }, whileHidden: 'statusOnly', probes: [{ probe: agentWatchedProbe, intervalMs: liveProbes[agentWatchedProbe].intervalMs.default }, serviceProbe] }, owner)
    const suspendStop = () => {
      const { jobs } = this.getSnapshot()
      if (jobs.some(item => item.stopReady && slots.includes(item.key))) {
        this.publish({ ...this.getSnapshot(), jobs: jobs.map(item => slots.includes(item.key) ? { ...item, stopReady: false } : item) })
      }
    }
    const ticks = handle.onTick(({ tick }) => {
      if (ended || this.disposed || this.views.get(connectionId)?.handle !== handle) return
      const service = tick.samples.find(sample => sample.probe === agentServiceProbe && sample.status)
      if (service?.status) {
        const value = (id: string) => { const entry = service.status!.find(item => item.id === id); return typeof entry?.value === 'number' ? entry.value : undefined }
        this.services.set(connectionId, { agentXps: value('agentXps'), serviceState: value('serviceState'), startupType: value('startupType') })
        this.lastKnown.set(connectionId, agentAvailability(this.services.get(connectionId)))
        this.publishAgent()
      }
      // Agent usable again: the service-only view has done its work.
      if (waiting) { if (agentAvailability(this.services.get(connectionId)) === 'running') queueMicrotask(() => this.follow(connectionId)); return }
      const watched = tick.samples.find(sample => sample.probe === agentWatchedProbe)
      const watchError = tick.errors?.find(item => item.probe === agentWatchedProbe)
      if (watchError && !watchError.terminal) suspendStop()
      const error = watchError?.terminal ? watchError : undefined
      if (!watched && !service && !error) return
      const availability = agentAvailability(this.services.get(connectionId))
      // Until the service probe has read Agent's state, a watched sample alone decides (Agent is usable when it reads).
      const effective = error?.terminal ? 'unknown' : availability === 'pending' ? 'running' : availability
      if (!watched && !error && effective === 'running') return
      let jobs = this.getSnapshot().jobs, changed = false
      const serverNow = watched ? watchedServerNow(watched.metrics) : undefined
      slots.forEach((key, slot) => {
        const entry = jobs.find(item => item.key === key)
        if (!entry || !active(entry) || entry.connectionId !== connectionId || !this.bound(entry)) return
        // The first clock dates the Start in server time: now less the time since the hand-over, and a second for rounding.
        const job = entry.job.requested === undefined && serverNow !== undefined
          ? { ...entry.job, requested: stampMinus(serverNow, Math.ceil((this.now() - entry.watchedAt) / 1000) + 1) } : entry.job
        const sample = watched?.metrics ? watchedSlot(watched.metrics, slot) : undefined
        // A failed job read can still produce a partial metrics vector for the other watched jobs.
        if (!sample && watchError && !watchError.terminal && effective === 'running') return
        const next = watchedPhase(job, sample, effective)
        if (!watched && !error && next.phase.phase !== 'unknown') return
        const started = next.phase.phase === 'running' && next.job.idleSamples === 0 ? sample?.started : undefined
        const firstStart = entry.firstStart ?? started
        const stopReady = !watchError && sample?.status !== 7 && !!started && Number.isSafeInteger(started) && started === firstStart
          && started > next.job.before && started >= (next.job.requested ?? 0)
          // A completion since this request can precede the very first live sample. That active
          // occurrence could be a later scheduled run. The baseline only advances, so Stop stays off.
          && (next.job.requested === undefined || next.job.before < next.job.requested)
        if (entry.firstStart === firstStart && !!entry.stopReady === stopReady
          && JSON.stringify(next.phase) === JSON.stringify(entry.phase) && JSON.stringify(next.job) === JSON.stringify(entry.job)) return
        jobs = jobs.map(item => item.key === key ? {
          ...item, phase: next.phase, job: next.job, firstStart, stopReady, ...error ? { interrupted: 'stream' as const } : {}
        } : item)
        changed = true
      })
      // Update the baseline from any active sample before comparing earlier list reads with this clock.
      if (changed) this.publish({ ...this.getSnapshot(), jobs })
      if (serverNow !== undefined) for (const listener of this.clocks) listener(connectionId, serverNow)
      if (!changed) return
      // A job that ended frees its slot.
      if (slots.some(key => { const entry = jobs.find(item => item.key === key); return !entry || !active(entry) })) queueMicrotask(() => this.follow(connectionId))
    })
    // A view that ends on its own (refused, BUSY at the server's view limit) samples no more: its jobs' outcomes are unknown.
    const checkStatus = () => {
      const snapshot = handle.getSnapshot(), watched = snapshot.probes[agentWatchedProbe]
      // LiveService builds its first snapshot before the stream exists. All probes say paused until the next
      // frame publishes the connecting stream, even when Agent is healthy and ticks are already arriving.
      if (ended || this.disposed) return
      if (snapshot.status === 'paused' || snapshot.status === 'dormant' || watched?.state === 'paused') suspendStop()
      if (snapshot.status === 'connecting') return
      const stopped = snapshot.status === 'ended' || snapshot.status === 'lost'
      // A hidden window or a view waiting for a slot resumes automatically, including a dormant handle.
      const noWatch = !waiting && (watched?.state === 'unavailable' || watched?.error?.terminal)
      if (!stopped && !noWatch) return
      suspendStop()
      queueMicrotask(() => this.viewEnded(connectionId, handle))
    }
    const stopStatus = handle.subscribe(checkStatus)
    this.views.set(connectionId, { handle, generation, slots, waiting, stop: () => { ended = true; stopStatus(); ticks.dispose(); handle.dispose() } })
    checkStatus()
  }

  private viewEnded(connectionId: string, handle: LiveHandle): void {
    const view = this.views.get(connectionId)
    if (this.disposed || view?.handle !== handle) return
    view.stop()
    this.views.delete(connectionId)
    if (view.waiting) { this.services.delete(connectionId); this.publishAgent(); return }
    const ended = new Set(view.slots)
    this.publish({ ...this.getSnapshot(), jobs: this.getSnapshot().jobs.map(entry => ended.has(entry.key) && active(entry) ? { ...entry, stopReady: false, interrupted: 'stream', phase: { phase: 'unknown', reason: 'gone' } } : entry) })
    this.follow(connectionId)
  }

  private bound(entry: WatchIdentity): boolean {
    return this.options.connections.getSnapshot().some(item => item.id === entry.connectionId && item.generation === entry.generation
      && item.targetId === entry.targetId && !item.lost && (!item.lifecycle || item.lifecycle.state === 'connected'))
  }

  private connectionsChanged(): void {
    const snapshot = this.getSnapshot()
    const targets = new Map(this.options.connections.getSnapshot().filter(item => item.targetId && this.isLive(item.id)).map(item => [item.targetId, item]))
    const toFollow = new Set(this.views.keys())
    let changed = false
    const restore = <T extends WatchIdentity>(entry: T): T => {
      const connection = entry.targetId && !this.bound(entry) && targets.get(entry.targetId)
      if (!connection) return entry
      changed = true
      return { ...entry, connectionId: connection.id, generation: connection.generation, server: connection.displayName || connection.server }
    }
    const jobs = snapshot.jobs.map((old): WatchedEntry => {
      const entry = restore(old)
      if (!this.bound(entry)) {
        if (!active(entry) && entry.interrupted !== 'stream') return entry
        changed = true
        return { ...entry, stopReady: false, interrupted: 'connection', phase: { phase: 'unknown', reason: 'gone' } }
      }
      if ((entry !== old && (active(entry) || entry.interrupted)) || entry.interrupted === 'connection') {
        changed = true
        toFollow.add(entry.connectionId)
        // Wait for a fresh observation before making a running job's Stop available after reconnect.
        return { ...entry, stopReady: false, interrupted: undefined, phase: { phase: 'starting' } }
      }
      return entry
    })
    const overflow = snapshot.overflow.map(restore)
    if (changed) this.publishJobs(jobs, overflow)
    for (const connectionId of toFollow) this.follow(connectionId)
  }

  private isLive(connectionId: string): boolean {
    return this.options.connections.getSnapshot().some(connection => connection.id === connectionId && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected'))
  }
  private update(key: string, patch: Partial<WatchedEntry>): void {
    const jobs = this.getSnapshot().jobs.map(item => {
      if (item.key !== key) return item
      const next = { ...item, ...patch } as WatchedEntry & Record<string, unknown>
      for (const name of Object.keys(patch)) if (next[name] === undefined) delete next[name]
      return next
    })
    this.publish({ ...this.getSnapshot(), jobs })
  }
  private publishAgent(): void {
    const agent = Object.fromEntries([...this.services].map(([connectionId, sample]) => [connectionId, agentAvailability(sample)]))
    this.publish({ ...this.getSnapshot(), agent })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.overflow?.dispose()
    for (const view of this.views.values()) view.stop()
    this.views.clear()
    this.stopConnections()
    this.clocks.clear()
    this.displacements.clear()
    this.clearListeners()
  }
}
