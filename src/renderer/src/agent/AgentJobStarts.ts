// A Start is a request, not an occurrence. Keep its guard independently of any dialog, monitor or status-bar slot.
import type { ApiResult, VariaApi } from '../../../shared/contracts'
import type { ActionExecuteResult, StartJobRequest } from '../../../shared/actions/schema'
import { fleetLimits } from '../../../shared/agent/fleet'
import { stampMinus } from '../../../shared/agent/jobs'
import { displayText } from '../../../shared/explorer/refs'
import type { LiveTick } from '../../../shared/live/schema'
import { SnapshotStore } from '../core/store'
import { LaunchCapacity, type LaunchReview } from '../services/launch-capacity'
import type { NotificationService } from '../core/notifications'
import type { ExternalStore } from '../core/types'
import { isLiveConnection } from '../services/connection-availability'
import type { LiveConnection } from '../services/connections'
import type { DocumentService } from '../services/documents'
import type { TargetService } from '../services/targets'
import type { WorkspaceService } from '../services/workspace'
import { stampOf, type AgentJobStatusService } from './AgentJobStatusService'
import type { FleetJobActivityService } from './FleetJobActivityService'
import type { JobActivityService } from './JobActivityService'

type Connections = ExternalStore<readonly LiveConnection[]>
/** A metrics-only tick, a resort or a table error can leave the previous job list or history readable. */
export function freshStartEvidence(tick: LiveTick, sample: LiveTick['samples'][number]): boolean {
  return !sample.resorted && sample.tables?.some(table => table.table === 0) === true
    && !tick.errors?.some(error => error.probe === sample.probe && (!error.tables || error.tables.includes(0)))
}

type Result = ApiResult<ActionExecuteResult>
/** `announced`: a notification named the job, its server and its outcome, so the caller says nothing more. */
export type SingleStart = Result & { readonly announced?: true }
interface Job {
  readonly connectionId: string
  readonly id: string
  readonly name: string
  readonly lastRun?: string
}

/** A durable target identifies the login across reconnects. A legacy handle is valid only in its own generation. */
export function agentBinding(connections: Connections, connectionId: string) {
  const connection = connections.getSnapshot().find(item => item.id === connectionId)
  if (!isLiveConnection(connection)) return
  const { generation, targetId } = connection
  return {
    connectionId, generation, target: targetId ?? `legacy:${generation}:${connectionId}`,
    server: displayText(connection.displayName || connection.server),
    current: () => connections.getSnapshot().some(item => item.id === connectionId && item.generation === generation
      && item.targetId === targetId && isLiveConnection(item))
  }
}
type Binding = NonNullable<ReturnType<typeof agentBinding>>

interface Receipt {
  target: string
  readonly binding: Binding
  readonly job: Job
  state: 'reserved' | 'sent' | 'watching' | 'displaced' | 'accepted' | 'review'
  readonly epoch: number
  sentAt?: number
  requested?: number
  before: number
  observedStart?: number
  activeBaseline?: boolean
  latest?: number
  watch?: string
  requestId?: string
  /** For a start whose answer was lost: a run that ended since. It may be another request's, so it never releases the receipt. */
  endedSince?: number
}
const reviewable = (receipt: Receipt) => receipt.state === 'accepted' || receipt.state === 'review'
const canComplete = (receipt: Receipt) => receipt.state === 'watching' || receipt.state === 'displaced' || receipt.state === 'accepted'
const withoutEvidenceMs = 5 * 60 * 1000
const jobKey = (target: string, id: string) => `${target}:${id.toLowerCase()}`
export type CompletedJob = (id: string, lastRun: string | number, active?: boolean, started?: number) => void
export interface StartResult {
  readonly state: 'done' | 'failed' | 'alreadyRunning' | 'unconfirmed' | 'skipped'
  readonly message: string
  readonly activity?: { readonly label: string; readonly target?: string; readonly run: () => void }
}
export interface StartBatch {
  readonly send: (index: number, requestId: string) => Promise<StartResult>
  readonly cancel: () => void
}
/** Standalone non-Agent dialogs and maintenance monitors can omit the launcher. They may never bypass it. */
export const noStarts: StartBatch = {
  send: async () => ({ state: 'skipped', message: 'Agent starts are unavailable.' }),
  cancel: () => {}
}

const unconfirmed = 'Start unconfirmed. Check activity before starting this job again.'
const unavailable = 'The connection changed.'
const full = 'Review unresolved starts before requesting more.'
const blocked = 'A start is already pending for this job.'
const reviewRequired = 'Check activity for the previous request before trying again.'
export function startResult(result?: Result): StartResult {
  const unknown = { state: 'unconfirmed', message: unconfirmed } as const
  if (result?.ok !== true && result?.ok !== false) return unknown
  if (result.ok && (!Array.isArray(result.value?.steps) || !Array.isArray(result.value.messages)
    || !Number.isFinite(result.value.elapsedMs) || result.value.error === null)) return unknown
  const error = result?.ok ? result.value.error : result
  if (result.ok && error === undefined) return { state: 'done', message: 'Start requested' }
  if (error?.code === 'JOB_STATE') return { state: 'alreadyRunning', message: 'Already running' }
  if (error?.code === 'AGENT_STOPPED') return { state: 'failed', message: 'Agent unavailable. Check SQL Server Agent on this server.' }
  // Only explicit pre-dispatch refusals establish that a missing action response had no effect.
  if (!error?.code || (result.ok ? ['CONNECTION_LOST', 'BACKEND_ERROR', 'TIMEOUT', 'CANCELLED'].includes(error.code)
    : !['INVALID_REQUEST', 'INVALID_PARAMS', 'NOT_CONNECTED', 'NOT_FOUND', 'NOT_READY', 'BUSY', 'TOO_MANY_REQUESTS',
      'AUTH_UNSUPPORTED', 'AUTH_KERBEROS', 'AUTH_ENTRA', 'AUTH_IDENTITY', 'PERMISSION_DENIED'].includes(error.code))) return unknown
  return { state: 'failed', message: 'message' in error ? error.message : error.error }
}

interface Options {
  readonly connections: Connections
  readonly api: Pick<VariaApi, 'executeObjectAction'>
  readonly status: Pick<AgentJobStatusService, 'watch' | 'subscribe' | 'getSnapshot'> & Partial<Pick<AgentJobStatusService, 'onClock' | 'onDisplaced'>>
  readonly notifications: Pick<NotificationService, 'notify'> & Partial<Pick<NotificationService, 'dismissByKey'>>
  readonly workspace: Pick<WorkspaceService, 'active' | 'switchTo'>
  readonly view: (connectionId: string, job: { readonly id: string; readonly name: string }) => boolean
  readonly capacity?: number
  readonly launchCapacity?: LaunchCapacity
}

/** The monitor needs the launcher at construction, so resolve it only when a start action is followed. */
export function createAgentJobStarts(options: Omit<Options, 'view'>, documents: Pick<DocumentService, 'active'>,
  activity: () => Pick<JobActivityService, 'viewRunActivity'>): AgentJobStarts {
  return new AgentJobStarts({
    ...options,
    view: (connectionId, job) => activity().viewRunActivity(connectionId, job.id, job.name) === documents.active?.id
  })
}

/** What Agent keeps by target outside its documents follows a target merged into another: unanswered starts and Fleet's
 *  chosen servers. The workbench creates Fleet after the starts, so it is read when a merge happens. */
export function followMergedTargets(targets: Pick<TargetService, 'onCoalesced'>, starts: Pick<AgentJobStarts, 'coalesceTarget'>,
  fleet: () => Pick<FleetJobActivityService, 'coalesceScope'>): () => void {
  return targets.onCoalesced((from, to) => {
    starts.coalesceTarget(from, to)
    fleet().coalesceScope(from, to)
  })
}

/** One instance per workbench. No parameters, credentials, draft steps or action replies are retained here. */
export class AgentJobStarts extends SnapshotStore<number> {
  private readonly unresolved = new Set<Receipt>()
  private readonly followed = new Set<Receipt>()
  // A quick restart may see the previous completion again before any activity for the new request.
  private readonly lastCompleted = new Map<string, number>()
  private epoch = 0
  private readonly stopClock?: () => void
  private readonly stopDisplacements?: () => void
  private readonly deadlines = new Map<Receipt, number>()
  private expiry?: ReturnType<typeof setTimeout>
  private readonly receipts = new Set<Receipt>()
  private readonly capacity: LaunchCapacity
  private readonly releaseCapacity: () => void
  private readonly stopStatus: () => void
  private readonly stopConnections: () => void

  constructor(private readonly options: Options) {
    super(0)
    this.capacity = options.launchCapacity ?? new LaunchCapacity(options.capacity)
    this.releaseCapacity = this.capacity.register({ size: () => this.receipts.size, review: () => this.reviewPending() })
    this.stopClock = options.status.onClock?.((connectionId, stamp) => this.serverClock(connectionId, stamp))
    this.stopDisplacements = options.status.onDisplaced?.(key => {
      for (const receipt of this.followed) {
        if (receipt.watch !== key || receipt.state !== 'watching') continue
        this.followed.delete(receipt)
        receipt.state = 'displaced'
        this.awaitEvidence(receipt)
        break
      }
    })
    this.stopStatus = options.status.subscribe(() => this.observe())
    this.stopConnections = options.connections.subscribe(() => {
      for (const receipt of this.receipts) {
        if (reviewable(receipt) || receipt.binding.current()) continue
        if (receipt.state === 'reserved') this.receipts.delete(receipt)
        else this.requireCheck(receipt, canComplete(receipt), receipt.state === 'watching')
      }
    })
  }

  /** Invoked only after main authenticates equivalence. Both sides may already own unresolved requests. */
  coalesceTarget(from: string, to: string): void {
    this.epoch++
    if (from !== to) for (const [key, stamp] of this.lastCompleted) {
      if (!key.startsWith(from + ':')) continue
      const next = to + key.slice(from.length)
      this.lastCompleted.delete(key)
      this.lastCompleted.set(next, Math.max(stamp, this.lastCompleted.get(next) ?? 0))
    }
    for (const receipt of this.receipts) {
      if (receipt.target === from) receipt.target = to
      if (receipt.target === to) receipt.before = Math.max(receipt.before, this.lastCompleted.get(jobKey(to, receipt.job.id)) ?? 0)
    }
    if (this.unresolved.size) this.changed()
  }

  private changed(): void { this.publish(this.getSnapshot() + 1) }

  /** One deadline queue, ordered by the most recent active observation. Expiry never releases a guard. */
  private awaitEvidence(receipt: Receipt): void {
    this.deadlines.delete(receipt)
    this.deadlines.set(receipt, performance.now() + withoutEvidenceMs)
    if (this.expiry === undefined) this.expiry = setTimeout(() => this.expire(), withoutEvidenceMs)
  }

  private expire(): void {
    this.expiry = undefined
    const now = performance.now()
    let changed = false
    for (const [receipt, deadline] of this.deadlines) {
      if (deadline > now) {
        this.expiry = setTimeout(() => this.expire(), Math.ceil(deadline - now))
        break
      }
      this.deadlines.delete(receipt)
      receipt.state = 'accepted'
      this.unresolved.add(receipt)
      changed = true
    }
    if (changed) this.changed()
  }

  private release(receipt: Receipt, completed?: number): void {
    if (completed !== undefined) {
      const key = jobKey(receipt.target, receipt.job.id)
      const stamp = Math.max(completed, this.lastCompleted.get(key) ?? 0)
      this.lastCompleted.delete(key)
      this.lastCompleted.set(key, stamp)
      if (this.lastCompleted.size > fleetLimits.maxGridRows) this.lastCompleted.delete(this.lastCompleted.keys().next().value!)
    }
    this.receipts.delete(receipt)
    this.deadlines.delete(receipt)
    this.followed.delete(receipt)
    this.unresolved.delete(receipt)
    this.changed()
    if (receipt.requestId) {
      this.options.notifications.dismissByKey?.(`agent-start-review:${receipt.requestId}`)
      this.options.notifications.dismissByKey?.(`agent-start:${receipt.requestId}`)
    }
    this.options.notifications.dismissByKey?.(`agent-start-blocked:${jobKey(receipt.target, receipt.job.id)}`)
  }

  private requireCheck(receipt: Receipt, accepted: boolean, keepWatch = false): void {
    this.deadlines.delete(receipt)
    // A disconnected watch can resume under its original key. Keep it reviewable in the meantime.
    if (!keepWatch) this.followed.delete(receipt)
    if (this.unresolved.has(receipt)) return
    receipt.state = accepted ? 'accepted' : 'review'
    this.unresolved.add(receipt)
    this.changed()
  }

  /** A start of this job was sent and no run of it has been seen to end since: a sample that says it is not running may be from before Agent began it. */
  pending(connectionId: string, jobId: string): boolean {
    const receipt = this.receiptOf(connectionId, jobId)
    return !!receipt && receipt.endedSince === undefined
  }
  /** When the last run seen to end after a start of this job began, if there was one. It changes as each such end is seen. */
  lastEnded(connectionId: string, jobId: string): number | undefined {
    const target = agentBinding(this.options.connections, connectionId)?.target
    return target === undefined ? undefined : this.receiptOf(connectionId, jobId)?.endedSince ?? this.lastCompleted.get(jobKey(target, jobId))
  }
  private receiptOf(connectionId: string, jobId: string): Receipt | undefined {
    const target = agentBinding(this.options.connections, connectionId)?.target, id = jobId.toLowerCase()
    return target === undefined ? undefined : [...this.receipts].find(receipt => receipt.target === target && receipt.job.id.toLowerCase() === id)
  }

  get unresolvedCount(): number { return this.unresolved.size }

  /** Acknowledgments apply only to the exact set displayed. Replacements and in-flight requests stay protected. */
  reviewGroups() {
    const groups = new Map<string, Receipt[]>()
    for (const receipt of this.unresolved) {
      const list = groups.get(receipt.target) ?? []
      list.push(receipt)
      groups.set(receipt.target, list)
    }
    return [...groups].map(([target, receipts]) => {
      const acknowledge = (receipt: Receipt) => {
        if (this.unresolved.has(receipt) && receipt.target === target) this.release(receipt)
      }
      const login = this.connectionOf(receipts[0])?.login
      return {
        target, server: [receipts[0].binding.server, login, target.slice(-8)].filter(Boolean).join(' · '),
        items: receipts.map(receipt => ({
          id: receipt.requestId!, name: receipt.job.name, jobId: receipt.job.id,
          status: receipt.state !== 'accepted' ? 'Start unconfirmed' : receipt.requested === undefined
            ? 'Start accepted. Choose View activity, then Open Job to read the server time.' : 'Start accepted, outcome unknown',
          view: () => this.view(receipt), acknowledge: () => acknowledge(receipt)
        })),
        acknowledge: () => receipts.forEach(acknowledge)
      }
    })
  }

  /** Date every accepted request on this target, including jobs displaced before the first watch sample. */
  serverClock(connectionId: string, stamp: number): void {
    const current = agentBinding(this.options.connections, connectionId)
    if (!current || !Number.isSafeInteger(stamp) || stamp <= 0) return
    const now = performance.now()
    let updated = false
    for (const receipt of this.receipts) {
      if (receipt.target !== current.target || receipt.sentAt === undefined || receipt.requested !== undefined
        || !canComplete(receipt) && receipt.state !== 'review') continue
      receipt.requested = stampMinus(stamp, Math.ceil((now - receipt.sentAt) / 1000) + 1)
      if (receipt.latest) this.completed(receipt, receipt.latest)
      if (this.unresolved.has(receipt)) updated = true
    }
    if (updated) this.changed()
  }

  /** Capture identities before reading a live table. A late page cannot release a newer request for the same job. */
  completions(connectionId: string): CompletedJob | undefined {
    if (!this.receipts.size) return
    const binding = agentBinding(this.options.connections, connectionId)
    if (!binding) return
    const jobs = new Map<string, Receipt>()
    for (const receipt of this.receipts) if (receipt.target === binding.target && (canComplete(receipt) || receipt.state === 'review'))
      jobs.set(receipt.job.id.toLowerCase(), receipt)
    if (!jobs.size) return
    return (id, lastRun, active, started) => {
      const receipt = jobs.get(id.toLowerCase())
      if (!receipt || receipt.target !== binding.target || !this.receipts.has(receipt) || !binding.current()) return
      const stamp = typeof lastRun === 'number' ? lastRun : stampOf(lastRun)
      if (receipt.state === 'review') {
        // Without a run known from before, only the request's own time tells a new run from an old one.
        if (active || !Number.isSafeInteger(stamp) || stamp <= receipt.before || stamp === receipt.endedSince
          || (receipt.requested === undefined ? receipt.before <= 0 : stamp < receipt.requested)) return
        receipt.endedSince = stamp
        this.changed()
        return
      }
      // Last Run while active can still be the previous run, even within the request's clock rounding interval.
      if (active) {
        if (receipt.state === 'displaced') this.awaitEvidence(receipt)
        // Even the first active sample can be Completing, with this request's own timestamp in Last Run.
        if (!receipt.activeBaseline && Number.isSafeInteger(stamp)) {
          if (stamp > receipt.before && stamp !== receipt.observedStart && (receipt.requested === undefined || stamp < receipt.requested)) receipt.before = stamp
          receipt.activeBaseline = true
        }
        if (started) receipt.observedStart ??= started
      } else this.completed(receipt, stamp)
    }
  }

  private completed(receipt: Receipt, stamp: number): void {
    if (!Number.isSafeInteger(stamp) || stamp <= receipt.before || (receipt.observedStart !== undefined && stamp < receipt.observedStart)) return
    if (receipt.requested === undefined) receipt.latest = Math.max(receipt.latest ?? 0, stamp)
    else if (stamp >= receipt.requested) this.release(receipt, stamp)
  }

  private observe(): void {
    if (!this.followed.size) return
    const { jobs } = this.options.status.getSnapshot()
    const byKey = new Map(jobs.map(entry => [entry.key, entry]))
    for (const receipt of this.followed) {
      const entry = byKey.get(receipt.watch!)
      if (!entry || entry.id !== receipt.job.id.toLowerCase()) {
        this.requireCheck(receipt, true)
        continue
      }
      const bound = entry.targetId
        ? entry.targetId === receipt.target && this.options.connections.getSnapshot().some(item => item.id === entry.connectionId
          && item.targetId === receipt.target && item.generation === entry.generation && isLiveConnection(item))
        : receipt.binding.connectionId === entry.connectionId && receipt.binding.current()
      if (!bound || entry.phase.phase === 'unknown') {
        this.requireCheck(receipt, true, !!entry.interrupted)
        continue
      }
      if (entry.job.before !== receipt.observedStart) receipt.before = Math.max(receipt.before, entry.job.before)
      receipt.observedStart ??= entry.job.observedStart
      if (entry.phase.phase === 'ended') {
        if (entry.job.seenRunning && entry.job.observedStart === entry.phase.lastRun && entry.phase.lastRun > receipt.before)
          this.release(receipt, entry.phase.lastRun)
        else {
          receipt.requested ??= entry.job.requested
          this.completed(receipt, entry.phase.lastRun)
          if (this.receipts.has(receipt)) this.requireCheck(receipt, true)
        }
      }
    }
  }

  private connectionOf(receipt: Receipt) {
    return this.options.connections.getSnapshot().find(item => isLiveConnection(item)
      && (item.targetId === receipt.target || (!item.targetId && item.id === receipt.binding.connectionId && receipt.binding.current())))
  }

  private view(receipt: Receipt): void {
    const { connections, notifications } = this.options
    const current = this.connectionOf(receipt)
    if (!current) {
      notifications.notify({ severity: 'warning', message: `Reconnect to ${receipt.binding.server} with the original login to check activity.` })
      return
    }
    const { workspace } = this.options
    const binding = agentBinding(connections, current.id)
    try {
      const shown = workspace.switchTo('sql') && binding?.current()
        && this.options.view(current.id, { id: receipt.job.id, name: receipt.job.name })
      if (!shown || workspace.active !== 'sql' || !binding?.current()) throw new Error('Could not show job activity in the SQL workspace.')
    } catch {
      notifications.notify({ severity: 'warning', message: 'Could not show job activity in the SQL workspace. Check the connection and try again.' })
      return
    }
    if (!this.receipts.has(receipt) || !reviewable(receipt)) return
    notifications.notify({
      severity: 'warning', priority: 'high', key: `agent-start-review:${receipt.requestId}`,
      message: `Check activity for ${receipt.job.name} on ${current.displayName || current.server}. The earlier request may have run. Acknowledging allows another start, without sending one.`,
      actions: [{ label: 'I checked activity', run: () => {
        if (reviewable(receipt) && workspace.active === 'sql' && binding.current() && receipt.target === binding.target) this.release(receipt)
      } }]
    })
  }

  private reviewPending(): LaunchReview | undefined {
    const pending = [...this.receipts]
    const receipt = pending.find(item => reviewable(item) && this.connectionOf(item))
      ?? pending.find(item => this.connectionOf(item)) ?? pending[0]
    if (!receipt) return
    const connection = this.connectionOf(receipt)
    return {
      target: `${displayText(receipt.job.name)} on ${connection ? displayText(connection.displayName || connection.server) : receipt.binding.server}`,
      blocked: !connection ? 'offline' : reviewable(receipt) ? undefined : 'pending',
      run: () => {
        if (this.receipts.has(receipt)) this.view(receipt)
        else this.options.notifications.notify({ severity: 'info', message: 'This start was already resolved.' })
      }
    }
  }

  private result(receipt: Receipt, outcome: StartResult): StartResult {
    if (outcome.state === 'failed') return outcome
    const label = outcome.state === 'alreadyRunning' ? 'View current run' : reviewable(receipt) ? 'Check activity' : 'View activity'
    return { ...outcome, activity: { label, run: () => this.view(receipt) } }
  }

  /** Reserve all new identities synchronously or refuse the whole selection. No pending receipt can be evicted. */
  private reserve(jobs: readonly Job[]): (Receipt | StartResult)[] {
    const reservations: (Receipt | StartResult)[] = []
    const fresh: Receipt[] = []
    const byJob = new Map<string, Receipt>()
    for (const item of this.receipts) byJob.set(jobKey(item.target, item.job.id), item)
    for (const job of jobs) {
      const binding = agentBinding(this.options.connections, job.connectionId)
      if (!binding) { reservations.push({ state: 'skipped', message: unavailable }); continue }
      const key = jobKey(binding.target, job.id)
      const prior = byJob.get(key)
      if (prior) {
        reservations.push(this.result(prior, { state: 'skipped', message: reviewable(prior) ? reviewRequired : blocked }))
        continue
      }
      const before = Math.max(stampOf(job.lastRun ?? ''), this.lastCompleted.get(key) ?? 0)
      const receipt: Receipt = { binding, job, target: binding.target, state: 'reserved', epoch: this.epoch, before }
      byJob.set(key, receipt)
      reservations.push(receipt)
      fresh.push(receipt)
    }
    if (this.capacity.reserve(fresh.length, () => {
      for (const item of fresh) this.receipts.add(item)
    })) return reservations
    const review = this.capacity.review()
    const target = review?.target
    return jobs.map(() => ({ state: 'skipped', message: target ? `${full} Check ${target}.` : full,
      ...review ? { activity: { label: 'Review starts', target, run: review.run } } : {} }))
  }

  /** A single request uses the exact step and job ID the caller reviewed. Acknowledgment never replays it. */
  async start(request: StartJobRequest, lastRun?: string): Promise<SingleStart> {
    const id = request.agentIdentity?.jobId, name = request.target.name
    if (!id || !name) return { ok: false, error: 'Refresh the job before starting it.' }
    const connection = this.options.connections.getSnapshot().find(item => item.id === request.connectionId)
    const server = connection?.displayName || connection?.server
    const [reservation] = this.reserve([{ connectionId: request.connectionId, id, name, lastRun }])
    const target = agentBinding(this.options.connections, request.connectionId)?.target
    const { result, outcome } = await this.dispatch(reservation, request.requestId, request)
    const message = outcome.state === 'skipped' ? `Start not sent. ${outcome.message}` : outcome.message
    const stale = 'binding' in reservation && outcome.state === 'unconfirmed' && !this.receipts.has(reservation)
    const announced = !!outcome.activity && !stale
    if (announced) this.options.notifications.notify({
      severity: outcome.state === 'done' ? 'info' : 'warning', autoHide: outcome.state === 'done',
      message: `${name}${server ? ` on ${server}` : ''} — ${message}`, actions: [outcome.activity!],
      key: outcome.state === 'skipped' && target ? `agent-start-blocked:${jobKey(target, id)}` : `agent-start:${request.requestId}`
    })
    return { ...outcome.state === 'skipped' ? { ok: false as const, error: message } : result, ...announced ? { announced } : {} }
  }

  batch(jobs: readonly Job[]): StartBatch {
    const reservations = this.reserve(jobs)
    return {
      send: async (index, requestId) => (await this.dispatch(reservations[index], requestId)).outcome,
      cancel: () => {
        for (const item of reservations) if (item.state === 'reserved') this.receipts.delete(item)
      }
    }
  }

  private async dispatch(item: Receipt | StartResult, requestId: string, request?: StartJobRequest): Promise<{ result: Result; outcome: StartResult }> {
    if (!('binding' in item)) return { result: { ok: false, error: item.message }, outcome: item }
    if (!this.receipts.has(item) || item.state !== 'reserved' || !item.binding.current())
      return { result: { ok: false, error: unavailable }, outcome: { state: 'skipped', message: unavailable } }
    // Authenticated coalescing while an earlier job was in flight can introduce a new conflict.
    if (item.epoch !== this.epoch) for (const other of this.receipts) {
      if (other === item || other.target !== item.target || other.job.id.toLowerCase() !== item.job.id.toLowerCase()) continue
      this.receipts.delete(item)
      const message = reviewable(other) ? reviewRequired : blocked
      return { result: { ok: false, error: message }, outcome: this.result(other, { state: 'skipped', message }) }
    }
    const { connectionId, id, name } = item.job
    item.state = 'sent'
    item.requestId = requestId
    const sentAt = performance.now()
    let result: Result
    try {
      result = await this.options.api.executeObjectAction(request ?? {
        action: 'startJob', connectionId, requestId, target: { kind: 'agentJob', name }, agentIdentity: { jobId: id }
      })
    } catch { result = { ok: false, error: unconfirmed } }
    // Lost binding, acknowledgment or a replacement Start must never let a late answer watch a different request.
    const outcome = this.receipts.has(item) && item.binding.current() && item.state === 'sent' ? startResult(result) : startResult()
    if (outcome.state === 'done') {
      try { item.watch = this.options.status.watch(connectionId, { id, name, lastRun: item.before ? String(item.before) : '' }, sentAt) }
      catch { item.watch = undefined }
      if (item.state === 'sent' && item.binding.current()) {
        item.sentAt = sentAt
        if (item.watch) { item.state = 'watching'; this.followed.add(item); this.observe() }
        else this.requireCheck(item, true)
      }
    } else if (outcome.state === 'unconfirmed') {
      item.sentAt = sentAt
      if (this.receipts.has(item)) this.requireCheck(item, false)
      result = { ok: false, error: unconfirmed }
    } else { this.receipts.delete(item); this.changed() }
    return { result, outcome: this.result(item, outcome) }
  }

  dispose(): void {
    this.releaseCapacity()
    this.stopConnections()
    this.stopStatus()
    this.stopClock?.()
    this.stopDisplacements?.()
    if (this.expiry !== undefined) clearTimeout(this.expiry)
    this.deadlines.clear()
    this.receipts.clear()
    this.lastCompleted.clear()
    this.followed.clear()
    this.unresolved.clear()
    this.clearListeners()
  }
}
